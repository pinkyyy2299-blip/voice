-- ============================================================================
-- Khmer AI Voice Studio Pro — Commercial Hardening & Quota Observability Migration
-- Safe to run on staging first, then production (idempotent, non-destructive).
-- Does NOT drop or reset any existing user, payment, vault, or license records.
-- ============================================================================

begin;

-- 1. Enforce size bounds on user-writable text/jsonb columns (anti-bloat / DoS defense)
do $$
begin
  alter table public.usage_logs drop constraint if exists chk_usage_logs_detail_size;
  alter table public.usage_logs
    add constraint chk_usage_logs_detail_size
    check (detail is null or octet_length(detail) <= 1024) not valid;
exception
  when others then null;
end $$;

do $$
begin
  alter table public.user_api_vault drop constraint if exists chk_user_api_vault_settings_size;
  alter table public.user_api_vault
    add constraint chk_user_api_vault_settings_size
    check (settings is null or octet_length(settings::text) <= 65536) not valid;
exception
  when others then null;
end $$;

-- 2. Lock down search_path on normalize_account_email & revoke PUBLIC/anon EXECUTE on auth RPCs
alter function public.normalize_account_email(text) set search_path = pg_catalog, public;

revoke all on function public.is_admin_user() from public, anon;
grant execute on function public.is_admin_user() to authenticated, service_role;

revoke all on function public.register_session_token(text) from public, anon;
grant execute on function public.register_session_token(text) to authenticated, service_role;

revoke all on function public.redeem_license_key(text) from public, anon;
grant execute on function public.redeem_license_key(text) to authenticated, service_role;

revoke all on function public.create_payment_order(text) from public, anon;
grant execute on function public.create_payment_order(text) to authenticated, service_role;

revoke all on function public.admin_approve_order(uuid) from public, anon;
grant execute on function public.admin_approve_order(uuid) to authenticated, service_role;

-- 3. Anti-Brute-Force Rate Limiting for License Key Redemption (max 5 failed tries / 15 min)
create table if not exists public.license_redeem_attempts (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  attempted_at timestamptz not null default now()
);

create index if not exists idx_license_redeem_attempts_user_time
  on public.license_redeem_attempts (user_id, attempted_at desc);

alter table public.license_redeem_attempts enable row level security;
revoke all on public.license_redeem_attempts from public, anon, authenticated;

create or replace function public.redeem_license_key(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '\s+', '', 'g'));
  v_key record;
  v_profile record;
  v_failed_recent bigint := 0;
  v_base_time timestamptz;
  v_next_expiry timestamptz;
  v_next_plan text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'Vui lòng đăng nhập trước khi kích hoạt mã.');
  end if;

  perform pg_advisory_xact_lock(hashtext('redeem_lic:' || v_uid::text));

  delete from public.license_redeem_attempts
  where user_id = v_uid
    and attempted_at < now() - interval '15 minutes';

  select count(*) into v_failed_recent
  from public.license_redeem_attempts
  where user_id = v_uid
    and attempted_at >= now() - interval '15 minutes';

  if v_failed_recent >= 5 then
    return jsonb_build_object(
      'ok', false,
      'code', 'TOO_MANY_ATTEMPTS',
      'error', 'Bạn đã nhập sai mã kích hoạt quá 5 lần trong 15 phút. Vui lòng thử lại sau ít phút.'
    );
  end if;

  select * into v_profile from public.profiles where id = v_uid for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy hồ sơ tài khoản.');
  end if;
  if v_profile.status = 'locked' then
    return jsonb_build_object('ok', false, 'error', 'Tài khoản đang bị tạm khóa.');
  end if;

  select * into v_key from public.license_keys where code = v_code for update;
  if not found then
    insert into public.license_redeem_attempts (user_id, attempted_at) values (v_uid, now());
    return jsonb_build_object('ok', false, 'error', 'Mã kích hoạt không tồn tại. Vui lòng kiểm tra lại.');
  end if;
  if v_key.is_used then
    insert into public.license_redeem_attempts (user_id, attempted_at) values (v_uid, now());
    return jsonb_build_object('ok', false, 'error', 'Mã kích hoạt này đã được sử dụng trước đó.');
  end if;

  if v_key.duration_days >= 36500
    or (v_profile.plan in ('pro', 'agency') and v_profile.expires_at is null)
    or (v_profile.expires_at is not null and v_profile.expires_at > now() + interval '50 years') then
    v_next_expiry := now() + interval '36500 days';
  else
    v_base_time := greatest(coalesce(v_profile.expires_at, now()), now());
    v_next_expiry := v_base_time + make_interval(days => v_key.duration_days);
  end if;

  v_next_plan := case
    when v_key.plan = 'agency' then 'agency'
    when v_profile.plan = 'agency' and (v_profile.expires_at is null or v_profile.expires_at > now()) then 'agency'
    else v_key.plan
  end;

  update public.license_keys
  set is_used = true,
      used_by_user_id = v_uid,
      used_by_email = v_profile.email,
      used_at = now()
  where id = v_key.id;

  update public.profiles
  set plan = v_next_plan,
      expires_at = v_next_expiry,
      updated_at = now()
  where id = v_uid;

  delete from public.license_redeem_attempts where user_id = v_uid;

  return jsonb_build_object(
    'ok', true,
    'plan', v_next_plan,
    'duration_days', v_key.duration_days,
    'expires_at', v_next_expiry
  );
end;
$$;

revoke all on function public.redeem_license_key(text) from public, anon;
grant execute on function public.redeem_license_key(text) to authenticated, service_role;

-- 4. Serialize concurrent VietQR order creation per user (prevents duplicate pending orders / 5-order cap race)
create or replace function public.create_payment_order(p_plan_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_profile record;
  v_plan record;
  v_settings record;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_code text;
  v_attempts integer := 0;
  v_recent_orders integer := 0;
  v_order public.payment_orders%rowtype;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'success', false, 'error', 'Vui lòng đăng nhập để tạo đơn thanh toán.', 'message', 'Vui lòng đăng nhập để tạo đơn thanh toán.');
  end if;

  perform pg_advisory_xact_lock(hashtext('pay_order:' || v_uid::text));

  select * into v_profile from public.profiles where id = v_uid;
  if not found then
    return jsonb_build_object('ok', false, 'success', false, 'error', 'Không tìm thấy hồ sơ tài khoản.', 'message', 'Không tìm thấy hồ sơ tài khoản.');
  end if;
  if v_profile.status = 'locked' then
    return jsonb_build_object('ok', false, 'success', false, 'error', 'Tài khoản đang bị tạm khóa.', 'message', 'Tài khoản đang bị tạm khóa.');
  end if;

  select * into v_settings from public.payment_settings where id = 'default';
  if not found or not v_settings.is_enabled or length(trim(coalesce(v_settings.account_number, ''))) = 0 then
    return jsonb_build_object('ok', false, 'success', false, 'error', 'Admin chưa cấu hình thông tin ngân hàng VietQR.', 'message', 'Admin chưa cấu hình thông tin ngân hàng VietQR.');
  end if;

  select * into v_plan from public.pricing_plans where id = p_plan_id and is_active = true;
  if not found then
    return jsonb_build_object('ok', false, 'success', false, 'error', 'Gói cước không tồn tại hoặc đang tạm ngưng.', 'message', 'Gói cước không tồn tại hoặc đang tạm ngưng.');
  end if;

  update public.payment_orders
  set status = 'expired'
  where user_id = v_uid
    and status = 'pending'
    and expires_at <= now();

  select * into v_order
  from public.payment_orders
  where user_id = v_uid
    and plan_id = v_plan.id
    and amount_vnd = v_plan.price_vnd
    and duration_days = v_plan.duration_days
    and status = 'pending'
    and expires_at > now()
  order by created_at desc
  limit 1;

  if found then
    return jsonb_build_object(
      'ok', true,
      'success', true,
      'reused', true,
      'order', to_jsonb(v_order)
    );
  end if;

  select count(*) into v_recent_orders
  from public.payment_orders
  where user_id = v_uid
    and created_at > now() - interval '15 minutes';

  if v_recent_orders >= 5 then
    return jsonb_build_object(
      'ok', false,
      'success', false,
      'code', 'TOO_MANY_ORDERS',
      'error', 'Bạn đã tạo quá 5 đơn thanh toán trong 15 phút. Vui lòng chờ vài phút rồi thử lại.',
      'message', 'Bạn đã tạo quá 5 đơn thanh toán trong 15 phút. Vui lòng chờ vài phút rồi thử lại.'
    );
  end if;

  loop
    v_attempts := v_attempts + 1;
    v_code := 'KVS';
    for i in 1..7 loop
      v_code := v_code || substr(v_alphabet, 1 + floor(random() * length(v_alphabet))::int, 1);
    end loop;

    exit when not exists (select 1 from public.payment_orders where order_code = v_code);
    if v_attempts >= 20 then
      return jsonb_build_object('ok', false, 'success', false, 'error', 'Không thể tạo mã đơn duy nhất. Vui lòng thử lại.', 'message', 'Không thể tạo mã đơn duy nhất. Vui lòng thử lại.');
    end if;
  end loop;

  insert into public.payment_orders (
    order_code, user_id, user_email, plan_id, plan_name, plan, duration_days, amount_vnd, status, expires_at
  )
  values (
    v_code,
    v_uid,
    v_profile.email,
    v_plan.id,
    v_plan.name,
    v_plan.plan,
    v_plan.duration_days,
    v_plan.price_vnd,
    'pending',
    now() + interval '15 minutes'
  )
  returning * into v_order;

  return jsonb_build_object(
    'ok', true,
    'success', true,
    'order', to_jsonb(v_order)
  );
end;
$$;

revoke all on function public.create_payment_order(text) from public, anon;
grant execute on function public.create_payment_order(text) to authenticated, service_role;

-- 5. Immutable Admin Audit Trail (financial & account governance)
create table if not exists public.admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  admin_id uuid not null references public.profiles(id) on delete cascade,
  admin_email text not null,
  action text not null,
  target_type text not null default 'profile',
  target_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint chk_admin_audit_metadata_size check (octet_length(metadata::text) <= 16384)
);

create index if not exists idx_admin_audit_logs_created_at
  on public.admin_audit_logs (created_at desc);
create index if not exists idx_admin_audit_logs_admin_created
  on public.admin_audit_logs (admin_id, created_at desc);

alter table public.admin_audit_logs enable row level security;

drop policy if exists "Admins read admin audit logs" on public.admin_audit_logs;
create policy "Admins read admin audit logs"
  on public.admin_audit_logs for select
  using (public.is_admin_user());

create or replace function public.record_admin_audit_log(
  p_action text,
  p_target_type text default 'profile',
  p_target_id text default null,
  p_metadata jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_safe_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
begin
  if v_uid is null or not public.is_admin_user() then
    return jsonb_build_object('ok', false, 'error', 'Truy cập bị từ chối.');
  end if;

  if p_action is null or length(trim(p_action)) not between 1 and 80 then
    return jsonb_build_object('ok', false, 'error', 'Tên hành động không hợp lệ.');
  end if;

  if octet_length(v_safe_meta::text) > 16384 then
    v_safe_meta := jsonb_build_object('truncated', true);
  end if;

  select email into v_email from public.profiles where id = v_uid;

  insert into public.admin_audit_logs (
    admin_id, admin_email, action, target_type, target_id, metadata
  )
  values (
    v_uid,
    coalesce(v_email, ''),
    left(trim(p_action), 80),
    left(coalesce(nullif(trim(p_target_type), ''), 'profile'), 40),
    left(nullif(trim(coalesce(p_target_id, '')), ''), 120),
    v_safe_meta
  );

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.record_admin_audit_log(text, text, text, jsonb) from public, anon;
grant execute on function public.record_admin_audit_log(text, text, text, jsonb) to authenticated, service_role;

-- 6. Read-only Azure F0 Free-Tier Budget Status RPC (service_role ONLY, zero Azure calls)
create or replace function public.free_ai_quota_status(p_user_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_month timestamptz := date_trunc('month', v_now at time zone 'UTC') at time zone 'UTC';
  v_day timestamptz := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  v_tr_month bigint := 0;
  v_tr_day bigint := 0;
  v_tr_rpm bigint := 0;
  v_sp_month bigint := 0;
  v_sp_day bigint := 0;
  v_sp_rpm bigint := 0;
begin
  if to_regclass('public.free_ai_usage_events') is null then
    return jsonb_build_object('configured', false);
  end if;

  select coalesce(sum(units), 0) into v_tr_month
  from public.free_ai_usage_events
  where provider = 'azure_translate' and reserved_at >= v_month;

  select coalesce(sum(units), 0) into v_tr_day
  from public.free_ai_usage_events
  where provider = 'azure_translate' and user_id = coalesce(p_user_id, '') and reserved_at >= v_day;

  select count(*) into v_tr_rpm
  from public.free_ai_usage_events
  where provider = 'azure_translate' and reserved_at > v_now - interval '60 seconds';

  select coalesce(sum(units), 0) into v_sp_month
  from public.free_ai_usage_events
  where provider = 'azure_speech' and reserved_at >= v_month;

  select coalesce(sum(units), 0) into v_sp_day
  from public.free_ai_usage_events
  where provider = 'azure_speech' and user_id = coalesce(p_user_id, '') and reserved_at >= v_day;

  select count(*) into v_sp_rpm
  from public.free_ai_usage_events
  where provider = 'azure_speech' and reserved_at > v_now - interval '60 seconds';

  return jsonb_build_object(
    'configured', true,
    'azureTranslate', jsonb_build_object(
      'monthlyUsed', v_tr_month,
      'monthlyLimit', 1900000,
      'monthlyRemaining', greatest(0, 1900000 - v_tr_month),
      'userDailyUsed', v_tr_day,
      'userDailyLimit', 20000,
      'userDailyRemaining', greatest(0, 20000 - v_tr_day),
      'rpmUsed', v_tr_rpm,
      'rpmLimit', 15
    ),
    'azureSpeech', jsonb_build_object(
      'monthlyUsed', v_sp_month,
      'monthlyLimit', 475000,
      'monthlyRemaining', greatest(0, 475000 - v_sp_month),
      'userDailyUsed', v_sp_day,
      'userDailyLimit', 5000,
      'userDailyRemaining', greatest(0, 5000 - v_sp_day),
      'rpmUsed', v_sp_rpm,
      'rpmLimit', 18
    )
  );
end;
$$;

revoke all on function public.free_ai_quota_status(text) from public, anon, authenticated;
grant execute on function public.free_ai_quota_status(text) to service_role;

-- 7. Paginated Admin Profile Query (bypasses 1,000-row PostgREST cap & hides raw active_session_token)
create or replace function public.admin_list_profiles_paginated(
  p_search text default null,
  p_plan text default null,
  p_status text default null,
  p_limit integer default 100,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_limit integer := greatest(1, least(250, coalesce(p_limit, 100)));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_search text := nullif(trim(coalesce(p_search, '')), '');
  v_plan text := nullif(lower(trim(coalesce(p_plan, ''))), '');
  v_status text := nullif(lower(trim(coalesce(p_status, ''))), '');
  v_total bigint := 0;
  v_rows jsonb := '[]'::jsonb;
begin
  if not public.is_admin_user() then
    return jsonb_build_object('ok', false, 'error', 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.');
  end if;

  select count(*) into v_total
  from public.profiles p
  where (v_search is null or p.email ilike '%' || v_search || '%' or p.full_name ilike '%' || v_search || '%')
    and (v_plan is null or p.plan = v_plan)
    and (v_status is null or p.status = v_status);

  select coalesce(jsonb_agg(row_obj), '[]'::jsonb) into v_rows
  from (
    select jsonb_build_object(
      'id', p.id,
      'email', p.email,
      'full_name', p.full_name,
      'role', p.role,
      'plan', p.plan,
      'expires_at', p.expires_at,
      'status', p.status,
      'has_active_session', (p.active_session_token is not null and length(trim(p.active_session_token)) > 0),
      'last_active_at', p.last_active_at,
      'created_at', p.created_at
    ) as row_obj
    from public.profiles p
    where (v_search is null or p.email ilike '%' || v_search || '%' or p.full_name ilike '%' || v_search || '%')
      and (v_plan is null or p.plan = v_plan)
      and (v_status is null or p.status = v_status)
    order by p.created_at desc
    limit v_limit offset v_offset
  ) sub;

  return jsonb_build_object(
    'ok', true,
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset,
    'profiles', v_rows
  );
end;
$$;

revoke all on function public.admin_list_profiles_paginated(text, text, text, integer, integer) from public, anon;
grant execute on function public.admin_list_profiles_paginated(text, text, text, integer, integer) to authenticated, service_role;

commit;
