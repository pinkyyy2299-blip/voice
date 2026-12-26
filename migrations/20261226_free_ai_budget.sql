-- Apply only after reviewing on a staging Supabase project.
-- Shared Azure F0 budgets. All reservations are atomic; no refunds on ambiguous failures.
begin;
create table if not exists public.free_ai_usage_events (
  id bigint generated always as identity primary key,
  provider text not null check (provider in ('azure_translate','azure_speech')),
  user_id text not null,
  units integer not null check (units > 0),
  reserved_at timestamptz not null default now()
);
create index if not exists free_ai_usage_provider_time
  on public.free_ai_usage_events(provider,reserved_at);
create index if not exists free_ai_usage_user_time
  on public.free_ai_usage_events(provider,user_id,reserved_at);
alter table public.free_ai_usage_events enable row level security;
revoke all on public.free_ai_usage_events from anon, authenticated, public;
create or replace function public.reserve_free_ai_quota(p_provider text, p_user_id text, p_units integer)
returns jsonb language plpgsql security definer
set search_path = pg_catalog, public
as $$
declare
  v_now timestamptz;
  v_month timestamptz;
  v_day timestamptz;
  v_month_cap bigint;
  v_day_cap bigint;
  v_rpm integer;
  v_used bigint;
  v_user_used bigint;
  v_recent bigint;
begin
  if p_provider is null or p_provider not in ('azure_translate','azure_speech') or p_user_id is null or length(p_user_id) not between 1 and 128
      or p_units is null or p_units < 1 or p_units > 20000 then
    raise exception 'invalid reservation';
  end if;
  if p_provider = 'azure_translate' then
    v_month_cap := 1900000; v_day_cap := 20000; v_rpm := 15;
  else
    v_month_cap := 475000; v_day_cap := 5000; v_rpm := 18;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('khmervoice:free-provider:' || p_provider,0));
  v_now := clock_timestamp();
  v_month := date_trunc('month', v_now at time zone 'UTC') at time zone 'UTC';
  v_day := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  delete from public.free_ai_usage_events where provider=p_provider and reserved_at < v_month - interval '1 month';
  select coalesce(sum(units),0) into v_used from public.free_ai_usage_events where provider=p_provider and reserved_at >= v_month;
  if v_used + p_units > v_month_cap then
    return jsonb_build_object('allowed',false,'reason','monthly_budget','remaining',greatest(0,v_month_cap-v_used));
  end if;
  select coalesce(sum(units),0) into v_user_used from public.free_ai_usage_events where provider=p_provider and user_id=p_user_id and reserved_at >= v_day;
  if v_user_used + p_units > v_day_cap then
    return jsonb_build_object('allowed',false,'reason','user_daily_budget','remaining',greatest(0,v_day_cap-v_user_used));
  end if;
  select count(*) into v_recent from public.free_ai_usage_events where provider=p_provider and reserved_at > v_now - interval '60 seconds';
  if v_recent >= v_rpm then
    return jsonb_build_object('allowed',false,'reason','minute_budget','retryAfterSec',65);
  end if;
  insert into public.free_ai_usage_events(provider,user_id,units,reserved_at) values (p_provider,p_user_id,p_units,v_now);
  return jsonb_build_object('allowed',true,'remaining',v_month_cap-v_used-p_units);
end;
$$;
revoke all on function public.reserve_free_ai_quota(text,text,integer) from public, anon, authenticated;
grant execute on function public.reserve_free_ai_quota(text,text,integer) to service_role;
commit;
