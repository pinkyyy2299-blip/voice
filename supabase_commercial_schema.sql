-- ============================================================================
-- Khmer AI Voice Studio Pro — Commercial Model A + Automated VietQR Checkout
-- Run this script in Supabase SQL Editor when deploying to production.
-- Safe to re-run (idempotent DDL, RLS policies, seed data & RPCs).
-- ============================================================================

-- 1. User Profiles Table (with Plan, Expiration, Lock Status & Single Active Session)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  full_name text not null default '',
  role text not null default 'user' check (role in ('user', 'admin')),
  plan text not null default 'free' check (plan in ('free', 'pro', 'agency')),
  expires_at timestamptz default (now() + interval '3 days'),
  status text not null default 'active' check (status in ('active', 'locked')),
  active_session_token text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles add column if not exists last_active_at timestamptz;
alter table public.profiles add column if not exists zero_config_trial_used integer not null default 0;
alter table public.profiles add column if not exists zero_config_followup_calls integer not null default 0;
alter table public.profiles add column if not exists zero_config_active_job_id text;
alter table public.profiles add column if not exists zero_config_active_job_expires_at timestamptz;
alter table public.profiles add column if not exists zero_config_daily_date date;
alter table public.profiles add column if not exists zero_config_daily_videos integer not null default 0;
alter table public.profiles add column if not exists zero_config_daily_followups integer not null default 0;
alter table public.profiles add column if not exists normalized_email text;

create index if not exists idx_profiles_normalized_email
  on public.profiles (normalized_email);

-- Pure canonical email normalizer (anti-abuse for Gmail dot/+tag aliases)
create or replace function public.normalize_account_email(p_email text)
returns text
language plpgsql
immutable
as $$
declare
  v_clean text := lower(trim(coalesce(p_email, '')));
  v_at_pos integer;
  v_local text;
  v_domain text;
  v_plus_pos integer;
begin
  if v_clean = '' then
    return '';
  end if;

  v_at_pos := position('@' in v_clean);
  if v_at_pos <= 1 then
    return v_clean;
  end if;

  v_local := substring(v_clean from 1 for v_at_pos - 1);
  v_domain := substring(v_clean from v_at_pos + 1);

  if v_domain in ('gmail.com', 'googlemail.com') then
    v_plus_pos := position('+' in v_local);
    if v_plus_pos > 0 then
      v_local := substring(v_local from 1 for v_plus_pos - 1);
    end if;
    v_local := replace(v_local, '.', '');
    return v_local || '@gmail.com';
  end if;

  return v_clean;
end;
$$;

-- Idempotent backfill for existing profiles missing normalized_email
update public.profiles
set normalized_email = public.normalize_account_email(email)
where normalized_email is null;

-- Pure helper: detects disposable/temporary email domains and reserved test domains
create or replace function public.is_disposable_email(p_email text)
returns boolean
language plpgsql
immutable
set search_path = public, pg_catalog
as $$
declare
  v_clean text;
  v_at_pos integer;
  v_domain text;
  v_blocked text;
  v_domains text[] := array[
    'sharklasers.com',
    'mailinator.com',
    'mohmal.com',
    'getnada.com',
    'nada.email',
    'maildrop.cc',
    'dispostable.com',
    'throwawaymail.com',
    'fakeinbox.com',
    'mailnesia.com',
    'mintemail.com',
    'mytemp.email',
    'emailondeck.com',
    'dropmail.me',
    'moakt.com',
    'moakt.cc',
    'moakt.ws',
    'mailcatch.com',
    'mail-temp.com',
    'tempr.email',
    'discard.email',
    'burnermail.io',
    '33mail.com',
    'anonaddy.com',
    'simplelogin.co',
    'inboxbear.com',
    'crazymailing.com',
    'tmail.ws',
    'internxt.com',
    'linshi-email.com',
    'bccto.me',
    'chacuo.net',
    'mail.tm',
    'mail.gw',
    'guerrillamailblock.com',
    'pokemail.net',
    'spam4.me',
    'grr.la',
    'harakirimail.com',
    'jetable.org',
    'mailexpire.com',
    'mailmoat.com',
    'meltmail.com',
    'mt2015.com',
    'nobulk.com',
    'nowmymail.com',
    'owlpic.com',
    'putthisinyourspamdatabase.com',
    'quickinbox.com',
    'rcpt.at',
    'recode.me',
    'rmqkr.net',
    'safe-mail.net',
    'selfdestructingmail.com',
    'sendspamhere.com',
    'skeefmail.com',
    'slopsbox.com',
    'spambox.us',
    'spamcero.com',
    'spamex.com',
    'spamfree24.org',
    'spamgourmet.com',
    'spamherelots.com',
    'spamhole.com',
    'spaml.com',
    'spammotel.com',
    'spamtroll.net',
    'tempinbox.com',
    'temporaryemail.net',
    'temporaryinbox.com',
    'thankyou2010.com',
    'thisisnotmyrealemail.com',
    'trash2009.com',
    'wegwerfmail.de',
    'wh4f.org',
    'zippymail.info',
    'emailfake.com',
    'generator.email',
    'inboxkitten.com',
    'luxusmail.org',
    'mailsac.com',
    'example.com',
    'example.org',
    'test.com',
    'localhost'
  ];
begin
  v_clean := lower(trim(coalesce(p_email, '')));
  v_at_pos := position('@' in v_clean);
  if v_at_pos <= 1 or v_at_pos = length(v_clean) then
    return false;
  end if;

  v_domain := substring(v_clean from v_at_pos + 1);
  if v_domain = '' then
    return false;
  end if;

  -- Block reserved internal/invalid TLDs (*.local, *.invalid)
  if right(v_domain, 6) = '.local' or right(v_domain, 8) = '.invalid' then
    return true;
  end if;

  -- Block wildcard disposable families across TLDs and subdomains (e.g. yopmail.*, 10minutemail.*)
  if v_domain ~ '^(?:[a-z0-9-]+\.)*(yopmail|10minutemail|tempmail|temp-mail|guerrillamail|trashmail|tmpmail)\.[a-z0-9.-]+$' then
    return true;
  end if;

  foreach v_blocked in array v_domains loop
    if v_domain = v_blocked or right(v_domain, length(v_blocked) + 1) = '.' || v_blocked then
      return true;
    end if;
  end loop;

  return false;
end;
$$;

-- Auto-create profile row with 3-day Free Trial on new auth signup (blocks repeated Gmail alias & disposable-email trials)
create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text;
  v_email text;
  v_norm_email text;
  v_duplicate_trial boolean := false;
begin
  v_email := lower(trim(coalesce(new.email, '')));
  v_norm_email := public.normalize_account_email(v_email);
  v_name := coalesce(
    nullif(trim(new.raw_user_meta_data->>'full_name'), ''),
    split_part(coalesce(new.email, 'user'), '@', 1)
  );

  if v_email <> '' and public.is_disposable_email(v_email) then
    -- Deny 3-day free trial and 3 free 0-Config videos even if attacker calls Supabase Auth REST directly
    v_duplicate_trial := true;
  elsif v_norm_email <> '' then
    select exists (
      select 1
      from public.profiles
      where normalized_email = v_norm_email
        and id <> new.id
    ) into v_duplicate_trial;
  end if;

  insert into public.profiles (
    id,
    email,
    normalized_email,
    full_name,
    role,
    plan,
    expires_at,
    status,
    zero_config_trial_used
  )
  values (
    new.id,
    v_email,
    nullif(v_norm_email, ''),
    v_name,
    'user',
    'free',
    case when v_duplicate_trial then now() else now() + interval '3 days' end,
    'active',
    case when v_duplicate_trial then 3 else 0 end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_auth_user();

-- 2. Encrypted BYOK API Key Vault (AES-GCM ciphertext only)
create table if not exists public.user_api_vault (
  user_id uuid primary key references auth.users(id) on delete cascade,
  encrypted_keys text not null,
  key_count integer not null default 0,
  settings jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_api_vault
  add column if not exists key_count integer not null default 0;

do $$
begin
  alter table public.user_api_vault drop constraint if exists chk_user_api_vault_size;
  alter table public.user_api_vault
    add constraint chk_user_api_vault_size
    check (octet_length(encrypted_keys) <= 262144);
exception
  when others then null;
end $$;

-- 3. License Keys Table (supports up to 36,500 days for Lifetime Keys)
create table if not exists public.license_keys (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  plan text not null check (plan in ('pro', 'agency')),
  duration_days integer not null check (duration_days > 0 and duration_days <= 36500),
  note text not null default '',
  is_used boolean not null default false,
  used_by_user_id uuid references public.profiles(id) on delete set null,
  used_by_email text,
  used_at timestamptz,
  created_by text,
  created_at timestamptz not null default now()
);

-- Upgrade existing constraint cleanly if table was already created with 3650 cap
do $$
begin
  alter table public.license_keys drop constraint if exists license_keys_duration_days_check;
  alter table public.license_keys
    add constraint license_keys_duration_days_check
    check (duration_days > 0 and duration_days <= 36500);
exception
  when others then null;
end $$;

-- 4. System Announcements Banner Table
create table if not exists public.system_announcements (
  id text primary key default 'global_banner',
  message text not null default '',
  tone text not null default 'info' check (tone in ('info', 'warning', 'success')),
  is_active boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into public.system_announcements (id, message, tone, is_active)
values ('global_banner', '', 'info', false)
on conflict (id) do nothing;

-- 5. Usage Activity Logs Table
create table if not exists public.usage_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  user_email text not null,
  action text not null check (action in ('analyze_video', 'translate_script', 'generate_tts', 'export_video')),
  video_duration_sec double precision,
  detail text,
  created_at timestamptz not null default now()
);

create index if not exists idx_usage_logs_created_at on public.usage_logs (created_at desc);
create index if not exists idx_usage_logs_user_created on public.usage_logs (user_id, created_at desc);
create index if not exists idx_usage_logs_user_action on public.usage_logs (user_id, action);

-- 6. VietQR Payment Settings Table (Singleton 'default' row)
create table if not exists public.payment_settings (
  id text primary key default 'default',
  bank_code text not null default 'MB' check (bank_code in ('MB', 'VCB', 'ACB', 'TCB', 'TPB', 'BIDV', 'ICB', 'VPB', 'VIB', 'OCB')),
  account_number text not null default '',
  account_name text not null default '',
  is_enabled boolean not null default true,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into public.payment_settings (id, bank_code, account_number, account_name, is_enabled)
values ('default', 'MB', '', '', true)
on conflict (id) do nothing;

-- 7. Official 5-Plan Pricing Table
create table if not exists public.pricing_plans (
  id text primary key,
  name text not null,
  plan text not null default 'pro' check (plan in ('free', 'pro', 'agency')),
  duration_days integer not null check (duration_days > 0 and duration_days <= 36500),
  price_vnd integer not null check (price_vnd >= 1000),
  badge text not null default '',
  description text not null default '',
  is_active boolean not null default true,
  sort_order integer not null default 0,
  updated_at timestamptz not null default now()
);

-- Seed / synchronize official 5 plans (including Lifetime Key)
insert into public.pricing_plans (id, name, plan, duration_days, price_vnd, badge, description, is_active, sort_order)
values
  ('pro_30', 'Pro 1 Tháng', 'pro', 30, 69000, '', 'Mở khóa toàn bộ tính năng, không giới hạn thời lượng video, xuất MP4 & đồng bộ API Key', true, 1),
  ('pro_90', 'Pro 3 Tháng', 'pro', 90, 179000, 'Tiết kiệm 13%', 'Tối ưu cho người sản xuất nội dung đều đặn mỗi tuần, đầy đủ xuất MP4 & đồng bộ API Key', true, 2),
  ('pro_180', 'Pro 6 Tháng', 'pro', 180, 299000, 'Bán chạy · -28%', 'Lựa chọn được ưa chuộng nhất: 6 tháng ổn định, không giới hạn video & tự động lưu thư mục', true, 3),
  ('pro_365', 'Pro 1 Năm', 'pro', 365, 499000, 'Tiết kiệm 40%', 'Chi phí tối ưu cho cả năm làm việc liên tục, mở khóa trọn bộ công cụ lồng tiếng & ghép MP4', true, 4),
  ('pro_lifetime', 'Key Vĩnh Viễn', 'pro', 36500, 1499000, 'Mua 1 lần', 'Thanh toán 1 lần duy nhất, sử dụng trọn đời không cần gia hạn — mở khóa toàn bộ tính năng Pro', true, 5)
on conflict (id) do nothing;

-- (Tùy chọn chạy thủ công trên SQL Editor nếu muốn đồng bộ lại bảng giá Phương án A 69k/179k/299k/499k/1.499k
--  cho các database đã khởi tạo từ phiên bản cũ mà không ghi đè giá tùy chỉnh của Admin khi chạy tự động):
-- update public.pricing_plans set price_vnd = 69000,   badge = '',                  updated_at = now() where id = 'pro_30';
-- update public.pricing_plans set price_vnd = 179000,  badge = 'Tiết kiệm 13%',     updated_at = now() where id = 'pro_90';
-- update public.pricing_plans set price_vnd = 299000,  badge = 'Bán chạy · -28%',   updated_at = now() where id = 'pro_180';
-- update public.pricing_plans set price_vnd = 499000,  badge = 'Tiết kiệm 40%',     updated_at = now() where id = 'pro_365';
-- update public.pricing_plans set price_vnd = 1499000, badge = 'Mua 1 lần',         updated_at = now() where id = 'pro_lifetime';

-- 8. VietQR Payment Orders Table
create table if not exists public.payment_orders (
  id uuid primary key default gen_random_uuid(),
  order_code text not null unique,
  user_id uuid not null references public.profiles(id) on delete cascade,
  user_email text not null,
  plan_id text not null references public.pricing_plans(id),
  plan_name text not null,
  plan text not null default 'pro' check (plan in ('free', 'pro', 'agency')),
  duration_days integer not null check (duration_days > 0 and duration_days <= 36500),
  amount_vnd integer not null check (amount_vnd >= 1000),
  status text not null default 'pending' check (status in ('pending', 'paid', 'expired')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  paid_at timestamptz,
  approved_by text,
  gateway_tx_id text
);

alter table public.payment_orders add column if not exists gateway_tx_id text;

create index if not exists idx_payment_orders_user_created on public.payment_orders (user_id, created_at desc);
create index if not exists idx_payment_orders_created_at on public.payment_orders (created_at desc);
create index if not exists idx_payment_orders_code on public.payment_orders (order_code);
create index if not exists idx_payment_orders_upper_code on public.payment_orders (upper(order_code));
create unique index if not exists idx_payment_orders_gateway_tx_id_unique
  on public.payment_orders (gateway_tx_id)
  where gateway_tx_id is not null;

-- 9. Distributed AI Vocal Removal Usage Table (Anti-abuse Rate Limit & Top Consumer Analytics)
create table if not exists public.vocal_removal_usage (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  audio_duration_sec double precision,
  created_at timestamptz not null default now()
);

alter table public.vocal_removal_usage
  add column if not exists audio_duration_sec double precision;

create index if not exists idx_vocal_removal_usage_user_created
  on public.vocal_removal_usage (user_id, created_at desc);
create index if not exists idx_vocal_removal_usage_created_at
  on public.vocal_removal_usage (created_at desc);

-- 10. Admin Settings Table (Cross-device synced Admin config such as Replicate budget; Admin RLS ONLY)
create table if not exists public.admin_settings (
  id text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into public.admin_settings (id, value)
values (
  'trial_key_pool',
  '{ "enabled": true, "source": "admin_vault", "adminUserId": null, "encryptedSystemKeys": null, "maxVideosPerDay": 10, "maxFollowupCallsPerDay": 250, "maxVideoDurationSec": 0, "maxDemucsPerDay": 3 }'::jsonb
)
on conflict (id) do nothing;

-- 11. System Key Long-Term Cooldowns Table (Cross-container RPD / limit:0 / invalid sync for Vercel; SHA-256 hash only)
create table if not exists public.system_key_cooldowns (
  key_hash text not null,
  model_scope text not null,
  cooldown_until timestamptz not null,
  reason text not null default 'rpd_429',
  updated_at timestamptz not null default now(),
  primary key (key_hash, model_scope)
);

create index if not exists idx_system_key_cooldowns_until
  on public.system_key_cooldowns (cooldown_until desc);

-- Enable Supabase Realtime on payment_orders for instant auto-unlock upon webhook/admin approval
do $$
begin
  alter publication supabase_realtime add table public.payment_orders;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;

-- ============================================================================
-- Helper Function: Check if caller is an active Admin
-- ============================================================================
create or replace function public.is_admin_user()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin' and status = 'active'
  );
$$;

-- ============================================================================
-- Row Level Security (RLS) Policies
-- ============================================================================
alter table public.profiles enable row level security;
alter table public.user_api_vault enable row level security;
alter table public.license_keys enable row level security;
alter table public.system_announcements enable row level security;
alter table public.usage_logs enable row level security;
alter table public.payment_settings enable row level security;
alter table public.pricing_plans enable row level security;
alter table public.payment_orders enable row level security;
alter table public.vocal_removal_usage enable row level security;
alter table public.admin_settings enable row level security;
alter table public.system_key_cooldowns enable row level security;

-- profiles: users read own row; admins read & update all rows
drop policy if exists "Users read own profile" on public.profiles;
create policy "Users read own profile"
  on public.profiles for select
  using (auth.uid() = id or public.is_admin_user());

drop policy if exists "Admins update profiles" on public.profiles;
create policy "Admins update profiles"
  on public.profiles for update
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- user_api_vault: strictly private per-user
drop policy if exists "Users manage own API vault" on public.user_api_vault;
create policy "Users manage own API vault"
  on public.user_api_vault for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- license_keys: admins manage directly; normal users redeem strictly via RPC
drop policy if exists "Admins manage license keys" on public.license_keys;
create policy "Admins manage license keys"
  on public.license_keys for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- system_announcements: all authenticated users can read; admins can edit
drop policy if exists "Authenticated read announcements" on public.system_announcements;
create policy "Authenticated read announcements"
  on public.system_announcements for select
  using (auth.role() = 'authenticated');

drop policy if exists "Admins manage announcements" on public.system_announcements;
create policy "Admins manage announcements"
  on public.system_announcements for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- usage_logs: users insert own logs (user_email must match authenticated user's profile email); admins read all logs
drop policy if exists "Users insert own usage logs" on public.usage_logs;
create policy "Users insert own usage logs"
  on public.usage_logs for insert
  with check (
    auth.uid() = user_id
    and exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and lower(p.email) = lower(user_email)
    )
  );

drop policy if exists "Admins read usage logs" on public.usage_logs;
create policy "Admins read usage logs"
  on public.usage_logs for select
  using (public.is_admin_user());

-- payment_settings: authenticated users read bank info to build QR; admins manage
drop policy if exists "Authenticated read payment settings" on public.payment_settings;
create policy "Authenticated read payment settings"
  on public.payment_settings for select
  using (auth.role() = 'authenticated');

drop policy if exists "Admins manage payment settings" on public.payment_settings;
create policy "Admins manage payment settings"
  on public.payment_settings for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- pricing_plans: authenticated users read plans; admins manage
drop policy if exists "Authenticated read pricing plans" on public.pricing_plans;
create policy "Authenticated read pricing plans"
  on public.pricing_plans for select
  using (auth.role() = 'authenticated');

drop policy if exists "Admins manage pricing plans" on public.pricing_plans;
create policy "Admins manage pricing plans"
  on public.pricing_plans for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- payment_orders: users read ONLY their own orders; admins read all; mutations strictly via RPC/webhook
drop policy if exists "Users read own payment orders" on public.payment_orders;
create policy "Users read own payment orders"
  on public.payment_orders for select
  using (auth.uid() = user_id or public.is_admin_user());

-- vocal_removal_usage: service_role (bypasses RLS) & active Admins ONLY
drop policy if exists "Admins manage vocal removal usage" on public.vocal_removal_usage;
create policy "Admins manage vocal removal usage"
  on public.vocal_removal_usage for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- admin_settings: strictly active Admins ONLY (read & write)
drop policy if exists "Admins manage admin settings" on public.admin_settings;
create policy "Admins manage admin settings"
  on public.admin_settings for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- system_key_cooldowns: strictly active Admins & service_role ONLY
drop policy if exists "Admins manage system key cooldowns" on public.system_key_cooldowns;
create policy "Admins manage system key cooldowns"
  on public.system_key_cooldowns for all
  using (public.is_admin_user())
  with check (public.is_admin_user());

-- ============================================================================
-- RPC 1: Register Single Active Session Token
-- ============================================================================
create or replace function public.register_session_token(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_status text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'Chưa đăng nhập.');
  end if;
  if p_token is null or length(trim(p_token)) < 8 then
    return jsonb_build_object('ok', false, 'error', 'Mã phiên không hợp lệ.');
  end if;

  select status into v_status from public.profiles where id = v_uid;
  if v_status = 'locked' then
    return jsonb_build_object('ok', false, 'error', 'Tài khoản đã bị khóa.');
  end if;

  update public.profiles
  set active_session_token = trim(p_token),
      last_active_at = now(),
      updated_at = now()
  where id = v_uid;

  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================================
-- RPC 2: Atomic License Key Redemption (supports Lifetime 36,500 days)
-- ============================================================================
create or replace function public.redeem_license_key(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '\s+', '', 'g'));
  v_key record;
  v_profile record;
  v_base_time timestamptz;
  v_next_expiry timestamptz;
  v_next_plan text;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'error', 'Vui lòng đăng nhập trước khi kích hoạt mã.');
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
    return jsonb_build_object('ok', false, 'error', 'Mã kích hoạt không tồn tại. Vui lòng kiểm tra lại.');
  end if;
  if v_key.is_used then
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

  return jsonb_build_object(
    'ok', true,
    'plan', v_next_plan,
    'duration_days', v_key.duration_days,
    'expires_at', v_next_expiry
  );
end;
$$;

-- ============================================================================
-- RPC 3: Create VietQR Payment Order (Authoritative server-side pricing)
-- ============================================================================
create or replace function public.create_payment_order(p_plan_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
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

  -- Mark stale overdue pending orders for this user as expired cleanly
  update public.payment_orders
  set status = 'expired'
  where user_id = v_uid
    and status = 'pending'
    and expires_at <= now();

  -- Reuse existing unexpired pending order only if plan, price, and duration still match current pricing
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

  -- Anti-spam: limit to max 5 newly created payment orders per user within 15 minutes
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

-- ============================================================================
-- RPC 4: Admin Manual Approval of VietQR Payment Order (Atomic + Idempotent)
-- ============================================================================
create or replace function public.admin_approve_order(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_admin_email text;
  v_order public.payment_orders%rowtype;
  v_profile public.profiles%rowtype;
  v_base_time timestamptz;
  v_next_expiry timestamptz;
  v_next_plan text;
begin
  if not public.is_admin_user() then
    return jsonb_build_object('ok', false, 'error', 'Truy cập bị từ chối: yêu cầu quyền Quản trị viên.');
  end if;

  select email into v_admin_email from public.profiles where id = auth.uid();

  select * into v_order from public.payment_orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy đơn thanh toán.');
  end if;

  if v_order.status = 'paid' then
    return jsonb_build_object('ok', false, 'error', 'Đơn hàng này đã được duyệt và thanh toán trước đó.');
  end if;

  select * into v_profile from public.profiles where id = v_order.user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy tài khoản khách hàng.');
  end if;

  if v_order.duration_days >= 36500
    or (v_profile.plan in ('pro', 'agency') and v_profile.expires_at is null)
    or (v_profile.expires_at is not null and v_profile.expires_at > now() + interval '50 years') then
    v_next_expiry := now() + interval '36500 days';
  else
    v_base_time := greatest(coalesce(v_profile.expires_at, now()), now());
    v_next_expiry := v_base_time + make_interval(days => v_order.duration_days);
  end if;

  v_next_plan := case
    when v_order.plan = 'agency' then 'agency'
    when v_profile.plan = 'agency' and (v_profile.expires_at is null or v_profile.expires_at > now()) then 'agency'
    else v_order.plan
  end;

  update public.payment_orders
  set status = 'paid',
      paid_at = now(),
      approved_by = v_admin_email
  where id = v_order.id
  returning * into v_order;

  update public.profiles
  set plan = v_next_plan,
      expires_at = v_next_expiry,
      updated_at = now()
  where id = v_profile.id
  returning * into v_profile;

  return jsonb_build_object(
    'ok', true,
    'order', to_jsonb(v_order),
    'profile', to_jsonb(v_profile)
  );
end;
$$;

-- ============================================================================
-- RPC 5: Automated VietQR Webhook Payment Confirmation (Atomic + Idempotent, service_role ONLY)
-- Supports both 3-arg legacy calls and 4-arg calls with p_gateway_tx_id deduplication.
-- Confirms orders within 24 hours of created_at (even if status transitioned to expired after 15m).
-- ============================================================================
drop function if exists public.system_confirm_payment_order(text, integer, text);

create or replace function public.system_confirm_payment_order(
  p_order_code text,
  p_paid_amount integer,
  p_provider text default 'vietqr_webhook',
  p_gateway_tx_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_clean_code text := upper(trim(coalesce(p_order_code, '')));
  v_provider text := coalesce(nullif(trim(coalesce(p_provider, '')), ''), 'vietqr_webhook');
  v_gateway_tx_id text := nullif(trim(coalesce(p_gateway_tx_id, '')), '');
  v_existing_tx_order public.payment_orders%rowtype;
  v_order public.payment_orders%rowtype;
  v_profile public.profiles%rowtype;
  v_base_time timestamptz;
  v_next_expiry timestamptz;
  v_next_plan text;
begin
  if length(v_clean_code) = 0 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_ORDER_CODE', 'error', 'Thiếu mã đơn thanh toán.');
  end if;

  if coalesce(p_paid_amount, 0) <= 0 then
    return jsonb_build_object('ok', false, 'code', 'INVALID_AMOUNT', 'error', 'Số tiền thanh toán không hợp lệ.');
  end if;

  -- Deduplicate by bank/gateway transaction ID when provided
  if v_gateway_tx_id is not null then
    select * into v_existing_tx_order
    from public.payment_orders
    where gateway_tx_id = v_gateway_tx_id
    for update;

    if found then
      if upper(v_existing_tx_order.order_code) = v_clean_code then
        return jsonb_build_object(
          'ok', true,
          'already_paid', true,
          'order', to_jsonb(v_existing_tx_order)
        );
      end if;
      return jsonb_build_object(
        'ok', false,
        'code', 'DUPLICATE_GATEWAY_TX',
        'error', 'Mã giao dịch ngân hàng này đã được xử lý cho một đơn thanh toán khác.'
      );
    end if;
  end if;

  select * into v_order
  from public.payment_orders
  where upper(order_code) = v_clean_code
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'ORDER_NOT_FOUND', 'error', 'Không tìm thấy đơn thanh toán khớp mã đơn.');
  end if;

  if v_order.status = 'paid' then
    return jsonb_build_object(
      'ok', true,
      'already_paid', true,
      'order', to_jsonb(v_order)
    );
  end if;

  -- Allow confirming pending or recently-expired orders within 24 hours from creation
  if v_order.status not in ('pending', 'expired') then
    return jsonb_build_object(
      'ok', false,
      'code', 'ORDER_NOT_CONFIRMABLE',
      'error', 'Đơn thanh toán không còn ở trạng thái hợp lệ để xác nhận.',
      'status', v_order.status
    );
  end if;

  if v_order.created_at < now() - interval '24 hours' then
    return jsonb_build_object(
      'ok', false,
      'code', 'ORDER_WINDOW_EXPIRED',
      'error', 'Đơn thanh toán đã quá hạn xác nhận 24 giờ kể từ lúc tạo.',
      'status', v_order.status
    );
  end if;

  if p_paid_amount < v_order.amount_vnd then
    return jsonb_build_object(
      'ok', false,
      'code', 'INSUFFICIENT_AMOUNT',
      'error', 'Số tiền chuyển khoản thấp hơn giá trị đơn hàng.',
      'expected_amount', v_order.amount_vnd,
      'paid_amount', p_paid_amount
    );
  end if;

  select * into v_profile from public.profiles where id = v_order.user_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'PROFILE_NOT_FOUND', 'error', 'Không tìm thấy tài khoản khách hàng.');
  end if;

  if v_order.duration_days >= 36500
    or (v_profile.plan in ('pro', 'agency') and v_profile.expires_at is null)
    or (v_profile.expires_at is not null and v_profile.expires_at > now() + interval '50 years') then
    v_next_expiry := now() + interval '36500 days';
  else
    v_base_time := greatest(coalesce(v_profile.expires_at, now()), now());
    v_next_expiry := v_base_time + make_interval(days => v_order.duration_days);
  end if;

  v_next_plan := case
    when v_order.plan = 'agency' then 'agency'
    when v_profile.plan = 'agency' and (v_profile.expires_at is null or v_profile.expires_at > now()) then 'agency'
    else v_order.plan
  end;

  update public.payment_orders
  set status = 'paid',
      paid_at = now(),
      approved_by = v_provider,
      gateway_tx_id = coalesce(gateway_tx_id, v_gateway_tx_id),
      user_email = coalesce(nullif(trim(coalesce(user_email, '')), ''), v_profile.email)
  where id = v_order.id
  returning * into v_order;

  update public.profiles
  set plan = v_next_plan,
      expires_at = v_next_expiry,
      updated_at = now()
  where id = v_profile.id
  returning * into v_profile;

  return jsonb_build_object(
    'ok', true,
    'already_paid', false,
    'order', to_jsonb(v_order),
    'profile', to_jsonb(v_profile)
  );
end;
$$;

-- ============================================================================
-- RPC 6: Distributed Replicate Vocal Removal Rate Limiter (service_role ONLY)
-- - admin: unlimited
-- - free (3-day trial): max 3 / calendar day (Asia/Ho_Chi_Minh, configurable via trial_key_pool), 9 / 30d
-- - pro: max 6 / 10m, 15 / 24h, 180 / 30d
-- - agency: max 10 / 10m, 40 / 24h, 600 / 30d
-- ============================================================================
drop function if exists public.check_and_record_vocal_removal(uuid, text, text);

create or replace function public.check_and_record_vocal_removal(
  p_user_id uuid,
  p_role text default 'user',
  p_plan text default 'free',
  p_audio_duration_sec double precision default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text := lower(trim(coalesce(p_role, 'user')));
  v_plan text := lower(trim(coalesce(p_plan, 'free')));
  v_safe_duration double precision := case
    when p_audio_duration_sec is not null and p_audio_duration_sec > 0 and p_audio_duration_sec <= 7200
      then p_audio_duration_sec
    else null
  end;
  v_limit_10m integer;
  v_limit_24h integer;
  v_limit_30d integer;
  v_free_daily_cfg integer := 3;
  v_cfg_raw text;
  v_vn_day_start timestamptz;
  v_vn_next_day timestamptz;
  v_count_10m integer := 0;
  v_oldest_10m timestamptz;
  v_count_24h integer := 0;
  v_oldest_24h timestamptz;
  v_count_30d integer := 0;
  v_oldest_30d timestamptz;
  v_retry_sec integer := 60;
  v_usage_id uuid;
begin
  if p_user_id is null then
    return jsonb_build_object(
      'allowed', false,
      'retry_after_sec', 60,
      'reason', 'Thiếu định danh tài khoản hợp lệ.'
    );
  end if;

  -- Active Admin accounts are exempt from rate limits (still record usage for analytics)
  if v_role = 'admin' then
    insert into public.vocal_removal_usage (user_id, audio_duration_sec)
    values (p_user_id, v_safe_duration)
    returning id into v_usage_id;
    return jsonb_build_object('allowed', true, 'usage_id', v_usage_id);
  end if;

  -- Serialize concurrent checks per user to prevent burst bypass across serverless instances
  perform pg_advisory_xact_lock(hashtext('vocal_rl:' || p_user_id::text));

  -- Automatically prune old usage history (> 30 days) for this user to keep the table compact
  delete from public.vocal_removal_usage
  where user_id = p_user_id
    and created_at < now() - interval '30 days';

  -- Probabilistic light cleanup of stale usage_logs (> 90 days)
  if random() < 0.05 then
    delete from public.usage_logs
    where created_at < now() - interval '90 days';
  end if;

  if v_plan = 'agency' then
    v_limit_10m := 10;
    v_limit_24h := 40;
    v_limit_30d := 600;
  elsif v_plan = 'pro' then
    v_limit_10m := 6;
    v_limit_24h := 15;
    v_limit_30d := 180;
  else
    select value->>'maxDemucsPerDay'
    into v_cfg_raw
    from public.admin_settings
    where id = 'trial_key_pool'
    limit 1;

    if v_cfg_raw is not null and v_cfg_raw ~ '^[0-9]+$' then
      v_free_daily_cfg := greatest(0, least(50, v_cfg_raw::integer));
    else
      v_free_daily_cfg := 3;
    end if;

    v_limit_10m := greatest(3, v_free_daily_cfg);
    v_limit_24h := v_free_daily_cfg;
    v_limit_30d := greatest(9, v_free_daily_cfg * 3);
  end if;

  -- For free (3-day trial): enforce calendar-day quota in Asia/Ho_Chi_Minh timezone (reset 00:00 VN)
  if v_plan = 'free' then
    v_vn_day_start := date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') at time zone 'Asia/Ho_Chi_Minh';
    v_vn_next_day := (date_trunc('day', now() at time zone 'Asia/Ho_Chi_Minh') + interval '1 day') at time zone 'Asia/Ho_Chi_Minh';

    if v_limit_24h <= 0 then
      return jsonb_build_object(
        'allowed', false,
        'retry_after_sec', 3600,
        'reason', 'AI Demucs tạm thời chưa bật cho gói Dùng thử. Hệ thống sẽ dùng chế độ Nhanh trình duyệt.'
      );
    end if;

    select count(*)
    into v_count_24h
    from public.vocal_removal_usage
    where user_id = p_user_id
      and created_at >= v_vn_day_start;

    if v_count_24h >= v_limit_24h then
      v_retry_sec := greatest(
        60,
        ceil(extract(epoch from (v_vn_next_day - now())))::int
      );
      return jsonb_build_object(
        'allowed', false,
        'retry_after_sec', v_retry_sec,
        'reason', format(
          'Bạn đã dùng hết %s lượt tách giọng AI Demucs hôm nay (reset 00:00 giờ Việt Nam). Hệ thống sẽ tự chuyển sang chế độ Nhanh trình duyệt mượt mà.',
          v_limit_24h
        )
      );
    end if;
  else
    select count(*), min(created_at)
    into v_count_10m, v_oldest_10m
    from public.vocal_removal_usage
    where user_id = p_user_id
      and created_at > now() - interval '10 minutes';

    if v_count_10m >= v_limit_10m then
      v_retry_sec := greatest(
        1,
        ceil(extract(epoch from (coalesce(v_oldest_10m, now()) + interval '10 minutes' - now())))::int
      );
      return jsonb_build_object(
        'allowed', false,
        'retry_after_sec', v_retry_sec,
        'reason', format(
          'Bạn đã vượt giới hạn %s lượt tách giọng AI trong 10 phút. Vui lòng thử lại sau.',
          v_limit_10m
        )
      );
    end if;

    select count(*), min(created_at)
    into v_count_24h, v_oldest_24h
    from public.vocal_removal_usage
    where user_id = p_user_id
      and created_at > now() - interval '24 hours';

    if v_count_24h >= v_limit_24h then
      v_retry_sec := greatest(
        1,
        ceil(extract(epoch from (coalesce(v_oldest_24h, now()) + interval '24 hours' - now())))::int
      );
      return jsonb_build_object(
        'allowed', false,
        'retry_after_sec', v_retry_sec,
        'reason', format(
          'Bạn đã đạt hạn mức %s lượt tách giọng AI trong 24 giờ cho gói %s. Vui lòng thử lại sau.',
          v_limit_24h,
          upper(v_plan)
        )
      );
    end if;
  end if;

  select count(*), min(created_at)
  into v_count_30d, v_oldest_30d
  from public.vocal_removal_usage
  where user_id = p_user_id
    and created_at > now() - interval '30 days';

  if v_count_30d >= v_limit_30d then
    v_retry_sec := greatest(
      1,
      ceil(extract(epoch from (coalesce(v_oldest_30d, now()) + interval '30 days' - now())))::int
    );
    return jsonb_build_object(
      'allowed', false,
      'retry_after_sec', v_retry_sec,
      'reason', format(
        'Bạn đã đạt hạn mức %s lượt tách giọng AI trong 30 ngày cho gói %s. Vui lòng chọn chế độ Nhanh trình duyệt hoặc nâng cấp gói.',
        v_limit_30d,
        case when v_plan = 'free' then 'Dùng thử' else upper(v_plan) end
      )
    );
  end if;

  insert into public.vocal_removal_usage (user_id, audio_duration_sec)
  values (p_user_id, v_safe_duration)
  returning id into v_usage_id;

  return jsonb_build_object('allowed', true, 'usage_id', v_usage_id);
end;
$$;

-- ============================================================================
-- RPC 7: Backend 0-Config Daily Trial Limiter (service_role ONLY)
-- Resets automatically at 00:00 Vietnam time (Asia/Ho_Chi_Minh).
-- Enforces default max 10 videos/day and max 250 follow-up calls/day on server System/Admin Pool.
-- Never stored in client localStorage; serialized per user via advisory lock.
-- ============================================================================
drop function if exists public.consume_zero_config_trial(uuid, text, integer, boolean, integer);

create or replace function public.consume_zero_config_trial(
  p_user_id uuid,
  p_job_id text default null,
  p_max_runs integer default 10,
  p_consume_slot boolean default true,
  p_grace_minutes integer default 30,
  p_max_followups integer default 250
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_profile public.profiles%rowtype;
  v_clean_job text := nullif(left(trim(coalesce(p_job_id, '')), 120), '');
  v_max integer := greatest(1, least(500, coalesce(p_max_runs, 10)));
  v_grace integer := greatest(5, least(120, coalesce(p_grace_minutes, 30)));
  v_max_followups integer := greatest(1, least(5000, coalesce(p_max_followups, 250)));
  v_today_vn date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_used integer := 0;
  v_followups integer := 0;
  v_has_active_job boolean := false;
begin
  if p_user_id is null then
    return jsonb_build_object(
      'allowed', false,
      'code', 'UNAUTHORIZED',
      'trial_used', 0,
      'trial_limit', v_max,
      'daily_used', 0,
      'daily_limit', v_max,
      'daily_date', v_today_vn::text,
      'error', 'Thiếu định danh tài khoản hợp lệ.'
    );
  end if;

  perform pg_advisory_xact_lock(hashtext('zero_cfg:' || p_user_id::text));

  select * into v_profile
  from public.profiles
  where id = p_user_id
  for update;

  if not found then
    return jsonb_build_object(
      'allowed', false,
      'code', 'FORBIDDEN',
      'trial_used', 0,
      'trial_limit', v_max,
      'daily_used', 0,
      'daily_limit', v_max,
      'daily_date', v_today_vn::text,
      'error', 'Không tìm thấy hồ sơ tài khoản.'
    );
  end if;

  -- Daily calendar reset at 00:00 Vietnam time (Asia/Ho_Chi_Minh)
  if v_profile.zero_config_daily_date is distinct from v_today_vn then
    v_used := 0;
    v_followups := 0;
  else
    v_used := greatest(0, coalesce(v_profile.zero_config_daily_videos, 0));
    v_followups := greatest(0, coalesce(v_profile.zero_config_daily_followups, 0));
  end if;

  v_has_active_job := (
    v_profile.zero_config_active_job_expires_at is not null
    and v_profile.zero_config_active_job_expires_at > now()
  );

  -- Follow-up steps (TTS / auto-cast / speaker detection) do not consume a new video slot,
  -- but are strictly capped by zero_config_daily_followups <= p_max_followups (default 250/day).
  if not coalesce(p_consume_slot, true) then
    if v_followups >= v_max_followups then
      return jsonb_build_object(
        'allowed', false,
        'code', 'ZERO_CONFIG_TRIAL_EXHAUSTED',
        'trial_used', v_used,
        'trial_limit', v_max,
        'trial_remaining', 0,
        'daily_used', v_used,
        'daily_limit', v_max,
        'daily_date', v_today_vn::text,
        'error', format('Bạn đã dùng hết hạn mức gọi phụ (%s lượt/ngày) hôm nay. Hãy thêm Gemini API Key cá nhân miễn phí hoặc quay lại sau 00:00 giờ Việt Nam.', v_max_followups)
      );
    end if;

    if v_used < v_max or v_has_active_job then
      v_followups := v_followups + 1;
      update public.profiles
      set zero_config_daily_date = v_today_vn,
          zero_config_daily_videos = v_used,
          zero_config_daily_followups = v_followups,
          zero_config_trial_used = v_used,
          zero_config_followup_calls = v_followups,
          updated_at = now()
      where id = p_user_id;

      return jsonb_build_object(
        'allowed', true,
        'trial_used', v_used,
        'trial_limit', v_max,
        'trial_remaining', greatest(0, v_max - v_used),
        'daily_used', v_used,
        'daily_limit', v_max,
        'daily_date', v_today_vn::text,
        'reused_job', v_has_active_job
      );
    end if;

    return jsonb_build_object(
      'allowed', false,
      'code', 'ZERO_CONFIG_TRIAL_EXHAUSTED',
      'trial_used', v_used,
      'trial_limit', v_max,
      'trial_remaining', 0,
      'daily_used', v_used,
      'daily_limit', v_max,
      'daily_date', v_today_vn::text,
      'error', format('Bạn đã dùng hết %s/%s video dùng thử hôm nay (reset 00:00 giờ Việt Nam). Hãy thêm Gemini API Key cá nhân miễn phí để xử lý không giới hạn!', v_used, v_max)
    );
  end if;

  -- Same job ID within active window -> idempotent reuse (do not double-charge retries or multi-stage runs)
  if v_clean_job is not null
     and v_has_active_job
     and v_profile.zero_config_active_job_id = v_clean_job
     and v_profile.zero_config_daily_date = v_today_vn then
    return jsonb_build_object(
      'allowed', true,
      'trial_used', v_used,
      'trial_limit', v_max,
      'trial_remaining', greatest(0, v_max - v_used),
      'daily_used', v_used,
      'daily_limit', v_max,
      'daily_date', v_today_vn::text,
      'reused_job', true
    );
  end if;

  -- New video/script creation slot check
  if v_used >= v_max then
    return jsonb_build_object(
      'allowed', false,
      'code', 'ZERO_CONFIG_TRIAL_EXHAUSTED',
      'trial_used', v_used,
      'trial_limit', v_max,
      'trial_remaining', 0,
      'daily_used', v_used,
      'daily_limit', v_max,
      'daily_date', v_today_vn::text,
      'error', format('Bạn đã dùng hết %s/%s video dùng thử hôm nay (reset 00:00 giờ Việt Nam). Hãy thêm Gemini API Key cá nhân miễn phí để xử lý không giới hạn!', v_used, v_max)
    );
  end if;

  v_used := v_used + 1;

  update public.profiles
  set zero_config_daily_date = v_today_vn,
      zero_config_daily_videos = v_used,
      zero_config_daily_followups = v_followups,
      zero_config_trial_used = v_used,
      zero_config_followup_calls = v_followups,
      zero_config_active_job_id = coalesce(v_clean_job, 'job_' || extract(epoch from now())::bigint::text),
      zero_config_active_job_expires_at = now() + make_interval(mins => v_grace),
      updated_at = now()
  where id = p_user_id;

  return jsonb_build_object(
    'allowed', true,
    'trial_used', v_used,
    'trial_limit', v_max,
    'trial_remaining', greatest(0, v_max - v_used),
    'daily_used', v_used,
    'daily_limit', v_max,
    'daily_date', v_today_vn::text,
    'reused_job', false
  );
end;
$$;

-- ============================================================================
-- RPC 8: Admin User Usage & Demucs Cost Summary (service_role ONLY)
-- Aggregates all-time usage_logs & vocal_removal_usage metrics per user in one query.
-- ============================================================================
create or replace function public.admin_get_user_usage_summary(target_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total_exports bigint := 0;
  v_analyze_video_count bigint := 0;
  v_translate_script_count bigint := 0;
  v_generate_tts_count bigint := 0;
  v_total_actions bigint := 0;
  v_total_video_duration_sec numeric := 0;
  v_total_vocal_removals bigint := 0;
  v_demucs_runs_7d bigint := 0;
  v_demucs_runs_30d bigint := 0;
  v_demucs_total_audio_duration_sec numeric := 0;
  v_demucs_estimated_gpu_sec numeric := 0;
begin
  if target_user_id is null then
    return jsonb_build_object(
      'total_exports', 0,
      'analyze_video_count', 0,
      'translate_script_count', 0,
      'generate_tts_count', 0,
      'total_actions', 0,
      'total_video_duration_sec', 0,
      'total_vocal_removals', 0,
      'demucs_runs_7d', 0,
      'demucs_runs_30d', 0,
      'demucs_total_audio_duration_sec', 0,
      'demucs_estimated_gpu_sec', 0
    );
  end if;

  select
    count(*) filter (where action = 'export_video'),
    count(*) filter (where action = 'analyze_video'),
    count(*) filter (where action = 'translate_script'),
    count(*) filter (where action = 'generate_tts'),
    count(*),
    round(
      coalesce(
        sum(case when video_duration_sec is not null and video_duration_sec > 0 then video_duration_sec else 0 end),
        0
      )::numeric,
      1
    )
  into
    v_total_exports,
    v_analyze_video_count,
    v_translate_script_count,
    v_generate_tts_count,
    v_total_actions,
    v_total_video_duration_sec
  from public.usage_logs
  where user_id = target_user_id;

  select
    count(*),
    count(*) filter (where created_at >= now() - interval '7 days'),
    count(*) filter (where created_at >= now() - interval '30 days'),
    round(
      coalesce(
        sum(case when audio_duration_sec is not null and audio_duration_sec > 0 then audio_duration_sec else 0 end),
        0
      )::numeric,
      1
    ),
    round(
      coalesce(
        sum(
          greatest(
            4.0,
            (case when audio_duration_sec is not null and audio_duration_sec > 0 then audio_duration_sec else 0 end) * 0.18
          )
        ),
        0
      )::numeric,
      2
    )
  into
    v_total_vocal_removals,
    v_demucs_runs_7d,
    v_demucs_runs_30d,
    v_demucs_total_audio_duration_sec,
    v_demucs_estimated_gpu_sec
  from public.vocal_removal_usage
  where user_id = target_user_id;

  return jsonb_build_object(
    'total_exports', coalesce(v_total_exports, 0),
    'analyze_video_count', coalesce(v_analyze_video_count, 0),
    'translate_script_count', coalesce(v_translate_script_count, 0),
    'generate_tts_count', coalesce(v_generate_tts_count, 0),
    'total_actions', coalesce(v_total_actions, 0),
    'total_video_duration_sec', coalesce(v_total_video_duration_sec, 0),
    'total_vocal_removals', coalesce(v_total_vocal_removals, 0),
    'demucs_runs_7d', coalesce(v_demucs_runs_7d, 0),
    'demucs_runs_30d', coalesce(v_demucs_runs_30d, 0),
    'demucs_total_audio_duration_sec', coalesce(v_demucs_total_audio_duration_sec, 0),
    'demucs_estimated_gpu_sec', coalesce(v_demucs_estimated_gpu_sec, 0)
  );
end;
$$;

-- ============================================================================
-- EXPLICIT RPC EXECUTION GRANTS (Least Privilege)
-- ============================================================================
grant execute on function
  public.register_session_token(text),
  public.redeem_license_key(text),
  public.create_payment_order(text),
  public.admin_approve_order(uuid)
to authenticated;

revoke all on function public.system_confirm_payment_order(text, integer, text, text)
from public, anon, authenticated;

grant execute on function public.system_confirm_payment_order(text, integer, text, text)
to service_role;

revoke all on function public.check_and_record_vocal_removal(uuid, text, text, double precision)
from public, anon, authenticated;

grant execute on function public.check_and_record_vocal_removal(uuid, text, text, double precision)
to service_role;

revoke all on function public.consume_zero_config_trial(uuid, text, integer, boolean, integer, integer)
from public, anon, authenticated;

grant execute on function public.consume_zero_config_trial(uuid, text, integer, boolean, integer, integer)
to service_role;

revoke all on function public.admin_get_user_usage_summary(uuid)
from public, anon, authenticated;

grant execute on function public.admin_get_user_usage_summary(uuid)
to service_role;

-- ============================================================================
-- SERVICE ROLE PRIVILEGES (Prevents 42501 permission denied for backend queries)
-- ============================================================================
grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public grant all privileges on tables to service_role;
alter default privileges in schema public grant all privileges on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;

-- Reload PostgREST schema cache so new columns & RPC signatures take effect immediately
notify pgrst, 'reload schema';

