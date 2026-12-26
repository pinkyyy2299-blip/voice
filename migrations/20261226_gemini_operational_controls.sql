-- Additive optional operational controls. Requires the earlier Gemini budget migration.
-- No media, transcript, provider secret or raw Google error is stored.
begin;
create table if not exists public.gemini_project_ops_health(
  project_id text primary key,
  blocked boolean not null default false,
  changed_at timestamptz not null default now(),
  changed_by text not null
);
alter table public.gemini_project_ops_health enable row level security;
revoke all on public.gemini_project_ops_health from public, anon, authenticated;

create table if not exists public.gemini_project_job_slots(
  project_id text not null, job_id text not null, user_id text not null,
  created_at timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  lease_until timestamptz,
  primary key(project_id,job_id)
);
alter table public.gemini_project_job_slots enable row level security;
revoke all on public.gemini_project_job_slots from public, anon, authenticated;

create or replace function public.gemini_ops_status(p_project text,p_user_id text)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare
  v_day timestamptz := date_trunc('day', clock_timestamp() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  v_blocked boolean; v_changed timestamptz;
  v_analysis bigint; v_tts bigint; v_user_analysis bigint; v_user_tts bigint;
begin
  select blocked,changed_at into v_blocked,v_changed from public.gemini_project_ops_health where project_id=p_project;
  select count(*) filter(where model not like '%tts%'),count(*) filter(where model like '%tts%'),
    count(*) filter(where user_id=p_user_id and model not like '%tts%'),
    count(*) filter(where user_id=p_user_id and model like '%tts%')
    into v_analysis,v_tts,v_user_analysis,v_user_tts
    from public.gemini_free_usage_events where project_id=p_project and reserved_at>=v_day;
  return jsonb_build_object('blocked',coalesce(v_blocked,false),'changedAt',v_changed,
    'analysisAttempts',v_analysis,'ttsAttempts',v_tts,'userAnalysisAttempts',v_user_analysis,'userTtsAttempts',v_user_tts);
end; $$;

-- Called only for authenticated administrators; no untrusted client can block colleagues.
create or replace function public.gemini_ops_set_block(p_project text,p_user_id text,p_blocked boolean)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if p_project is null or length(p_project)>100 or p_user_id is null or length(p_user_id)>128 or p_blocked is null then raise exception 'invalid'; end if;
  perform pg_advisory_xact_lock(hashtextextended('khmervoice:gemini-ops:'||p_project,0));
  insert into public.gemini_project_ops_health(project_id,blocked,changed_at,changed_by)
    values(p_project,p_blocked,clock_timestamp(),p_user_id)
    on conflict(project_id) do update set blocked=excluded.blocked,changed_at=excluded.changed_at,changed_by=excluded.changed_by;
  return jsonb_build_object('blocked',p_blocked);
end; $$;

-- Existing RPM/RPD check and insertion remain atomic. Add project-wide block and per-user daily caps.
create or replace function public.reserve_gemini_operational_quota(
  p_project text,p_model text,p_user_id text,p_rpd integer,p_rpm integer,p_baseline_used integer,p_baseline_date text,p_user_limit integer
) returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare v_day timestamptz; v_user_count bigint;
begin
  if p_project is null or p_model is null or p_user_id is null or p_user_limit is null or p_user_limit<1 or p_user_limit>10000 then raise exception 'invalid'; end if;
  perform pg_advisory_xact_lock(hashtextextended('khmervoice:gemini-ops:'||p_project,0));
  if exists(select 1 from public.gemini_project_ops_health where project_id=p_project and blocked)
    then return jsonb_build_object('allowed',false,'reason','project_blocked'); end if;
  v_day:=date_trunc('day',clock_timestamp() at time zone 'America/Los_Angeles') at time zone 'America/Los_Angeles';
  select count(*) into v_user_count from public.gemini_free_usage_events
    where project_id=p_project and user_id=p_user_id and reserved_at>=v_day
      and ((model like '%tts%')=(p_model like '%tts%'));
  if v_user_count>=p_user_limit then return jsonb_build_object('allowed',false,'reason','user_daily_budget'); end if;
  return public.reserve_gemini_free_quota(p_project,p_model,p_user_id,p_rpd,p_rpm,p_baseline_used,p_baseline_date);
end; $$;

-- FIFO admission slots hold no media. A browser renews its active slot and releases it after each video.
-- Waiting browsers that stop polling expire. A crashed active browser cannot hold an indefinite slot.
create or replace function public.gemini_ops_job_slot(p_project text,p_user_id text,p_job_id text,p_action text,p_max_active integer)
returns jsonb language plpgsql security definer set search_path=pg_catalog,public as $$
declare v_now timestamptz; v_job public.gemini_project_job_slots%rowtype; v_active bigint; v_position bigint;
begin
  if p_project is null or length(p_project)>100 or p_user_id is null or length(p_user_id)>128
    or p_job_id is null or length(p_job_id)>128 or p_action is null or p_action not in('acquire','release') or p_max_active is null or p_max_active not between 1 and 10 then raise exception 'invalid'; end if;
  perform pg_advisory_xact_lock(hashtextextended('khmervoice:gemini-ops:'||p_project,0));
  v_now:=clock_timestamp();
  delete from public.gemini_project_job_slots where project_id=p_project and
    ((lease_until is null and last_seen<v_now-interval '2 minutes') or lease_until<v_now);
  if p_action='release' then
    delete from public.gemini_project_job_slots where project_id=p_project and job_id=p_job_id and user_id=p_user_id;
    return jsonb_build_object('allowed',true);
  end if;
  if exists(select 1 from public.gemini_project_ops_health where project_id=p_project and blocked)
    then return jsonb_build_object('allowed',false,'reason','project_blocked'); end if;
  if exists(select 1 from public.gemini_project_job_slots where project_id=p_project and user_id=p_user_id and job_id<>p_job_id)
    then return jsonb_build_object('allowed',false,'reason','user_job_active','retryAfterSec',10); end if;
  insert into public.gemini_project_job_slots(project_id,job_id,user_id,created_at,last_seen)
    values(p_project,p_job_id,p_user_id,v_now,v_now) on conflict(project_id,job_id) do nothing;
  select * into v_job from public.gemini_project_job_slots where project_id=p_project and job_id=p_job_id;
  if v_job.user_id<>p_user_id then raise exception 'job ownership'; end if;
  if v_job.lease_until>v_now then
    update public.gemini_project_job_slots set lease_until=v_now+interval '5 minutes',last_seen=v_now where project_id=p_project and job_id=p_job_id;
    return jsonb_build_object('allowed',true);
  end if;
  update public.gemini_project_job_slots set last_seen=v_now where project_id=p_project and job_id=p_job_id;
  select count(*) into v_active from public.gemini_project_job_slots where project_id=p_project and lease_until>v_now;
  select count(*) into v_position from public.gemini_project_job_slots where project_id=p_project and lease_until is null
    and (created_at,job_id)<(v_job.created_at,v_job.job_id);
  if v_active>=p_max_active or v_position>0 or exists(select 1 from public.gemini_project_job_slots where project_id=p_project and user_id=p_user_id and lease_until>v_now) then
    return jsonb_build_object('allowed',false,'reason','waiting','position',v_position+1,'retryAfterSec',10);
  end if;
  update public.gemini_project_job_slots set lease_until=v_now+interval '5 minutes' where project_id=p_project and job_id=p_job_id;
  return jsonb_build_object('allowed',true);
end; $$;

revoke all on function public.gemini_ops_status(text,text) from public,anon,authenticated;
revoke all on function public.gemini_ops_set_block(text,text,boolean) from public,anon,authenticated;
revoke all on function public.reserve_gemini_operational_quota(text,text,text,integer,integer,integer,text,integer) from public,anon,authenticated;
revoke all on function public.gemini_ops_job_slot(text,text,text,text,integer) from public,anon,authenticated;
grant execute on function public.gemini_ops_status(text,text) to service_role;
grant execute on function public.gemini_ops_set_block(text,text,boolean) to service_role;
grant execute on function public.reserve_gemini_operational_quota(text,text,text,integer,integer,integer,text,integer) to service_role;
grant execute on function public.gemini_ops_job_slot(text,text,text,text,integer) to service_role;
commit;
