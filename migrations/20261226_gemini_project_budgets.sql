-- Shared quota accounting for known, authorized Gemini Free Tier projects.
-- This tracks attempts by THIS APP, not usage in other apps or actual Google quota.
begin;
create table if not exists public.gemini_free_usage_events (
  id bigint generated always as identity primary key,
  project_id text not null,
  model text not null,
  user_id text not null,
  reserved_at timestamptz not null default now()
);
create index if not exists gemini_free_usage_project_model_time
  on public.gemini_free_usage_events(project_id,model,reserved_at);
alter table public.gemini_free_usage_events enable row level security;
revoke all on public.gemini_free_usage_events from public, anon, authenticated;

create or replace function public.gemini_free_quota_status(p_project text, p_models jsonb)
returns jsonb language plpgsql security definer
set search_path = pg_catalog, public as $$
declare
  v_now timestamptz := clock_timestamp();
  v_day timestamptz := date_trunc('day', v_now at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  v_pacific_date text := to_char(v_now at time zone 'America/Los_Angeles','YYYY-MM-DD');
  v_model jsonb;
  v_count bigint;
  v_recent bigint;
  v_base integer;
  v_result jsonb := '[]'::jsonb;
begin
  if p_project is null or length(p_project) not between 1 and 100 or jsonb_typeof(p_models) is distinct from 'array' or jsonb_array_length(p_models)>20 then
    raise exception 'invalid quota configuration';
  end if;
  for v_model in select value from jsonb_array_elements(p_models) loop
    v_base := case when v_model->>'baselineDate'=v_pacific_date then greatest(0,coalesce((v_model->>'baselineUsed')::integer,0)) else 0 end;
    select count(*) into v_count from public.gemini_free_usage_events
      where project_id=p_project and model=v_model->>'model' and reserved_at>=v_day;
    select count(*) into v_recent from public.gemini_free_usage_events
      where project_id=p_project and model=v_model->>'model' and reserved_at>v_now-interval '60 seconds';
    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'model',v_model->>'model',
      'rpd',(v_model->>'rpd')::integer,'rpm',(v_model->>'rpm')::integer,
      'remainingDay',greatest(0,(v_model->>'rpd')::integer-v_count-v_base),
      'remainingMinute',greatest(0,(v_model->>'rpm')::integer-v_recent)
    ));
  end loop;
  return v_result;
end; $$;

create or replace function public.reserve_gemini_free_quota(
  p_project text,p_model text,p_user_id text,p_rpd integer,p_rpm integer,p_baseline_used integer,p_baseline_date text
)
returns jsonb language plpgsql security definer
set search_path=pg_catalog,public as $$
declare
  v_now timestamptz;
  v_pacific_date text;
  v_day timestamptz;
  v_count bigint;
  v_recent bigint;
  v_base integer;
begin
  if p_project is null or p_model is null or p_user_id is null or length(p_project)>100 or length(p_model)>100 or length(p_user_id)>128
      or p_rpd is null or p_rpm is null or p_rpd<0 or p_rpm<0 or p_rpd>100000 or p_rpm>1000 then
    raise exception 'invalid quota configuration';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('khmervoice:gemini:'||p_project||':'||p_model,0));
  v_now:=clock_timestamp();
  v_pacific_date:=to_char(v_now at time zone 'America/Los_Angeles','YYYY-MM-DD');
  v_day:=date_trunc('day',v_now at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  v_base:=case when p_baseline_date=v_pacific_date then greatest(0,coalesce(p_baseline_used,0)) else 0 end;
  delete from public.gemini_free_usage_events where project_id=p_project and model=p_model and reserved_at<v_now-interval '3 days';
  select count(*) into v_count from public.gemini_free_usage_events where project_id=p_project and model=p_model and reserved_at>=v_day;
  if p_rpd=0 or p_rpm=0 then return jsonb_build_object('allowed',false,'reason','zero_allocation','remainingDay',0); end if;
  if v_count+v_base>=p_rpd then return jsonb_build_object('allowed',false,'reason','daily_budget','remainingDay',0); end if;
  select count(*) into v_recent from public.gemini_free_usage_events where project_id=p_project and model=p_model and reserved_at>v_now-interval '60 seconds';
  if v_recent>=p_rpm then return jsonb_build_object('allowed',false,'reason','minute_budget','retryAfterSec',65); end if;
  insert into public.gemini_free_usage_events(project_id,model,user_id,reserved_at) values (p_project,p_model,p_user_id,v_now);
  return jsonb_build_object('allowed',true,'remainingDay',greatest(0,p_rpd-v_count-v_base-1));
end; $$;
revoke all on function public.gemini_free_quota_status(text,jsonb) from public, anon, authenticated;
revoke all on function public.reserve_gemini_free_quota(text,text,text,integer,integer,integer,text) from public, anon, authenticated;
grant execute on function public.gemini_free_quota_status(text,jsonb) to service_role;
grant execute on function public.reserve_gemini_free_quota(text,text,text,integer,integer,integer,text) to service_role;
commit;
