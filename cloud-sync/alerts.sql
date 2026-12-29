-- Email alerts when a cloud sync stops or keeps failing. Two separate watchers share this list of problems:
--   1. every 5 minutes, a timer of its own here looks for problems and, if there is one to tell about, starts sync-alert.yml on GitHub, which emails;
--   2. every 6 hours GitHub starts the same workflow by itself. It also sees what this database can't report: the database not answering,
--      its timer stopped, the key that starts GitHub no longer working, or an overnight job that failed on GitHub.
-- One email when a problem starts, one a day while it lasts (one a week for a van tracker), one when it is over. Addresses are in the workflow's private repo.
begin;

create table cloud_sync.alerts (
  key text primary key, what text not null, first_seen timestamptz not null, emailed_at timestamptz, gone_at timestamptz);
create table cloud_sync.alert_timer (one boolean primary key default true check (one), started_at timestamptz, error text);
insert into cloud_sync.alert_timer default values;
alter table cloud_sync.alerts enable row level security;
alter table cloud_sync.alert_timer enable row level security;

-- What is wrong right now. A sync that is off or only testing is never a problem. p_last_tick is when the main timer last ran.
create function cloud_sync.problems(p_now timestamptz, p_last_tick timestamptz) returns table (key text, what text)
language sql stable set search_path = '' as $$
  with j as (
    select *, greatest(ok_at, switched_at) as good, case name when 'qbt' then 'QuickBooks Time' when 'qbt_jobcodes' then 'QuickBooks Time job list'
      when 'companycam' then 'CompanyCam' when 'onestep' then 'OneStep GPS' else name end as label from cloud_sync.jobs)
  -- the timer is one problem, not five: the syncs it starts are only named when it is running
  select 'timer', 'The timer that starts every sync has stopped.' where coalesce(p_last_tick, '-infinity') < p_now - interval '15 minutes'
  union all
  select 'qbo', case when s.phase = 'conflict' then 'QuickBooks Online: stopped, because the office server ran its own copy.'
                     else 'QuickBooks Online: no successful sync for over 30 minutes.' || coalesce(' Last error: ' || left(q.last_error, 200), '') end
    from qbo_auth.state s left join public.qbo_sync_state q on q.sync_name = 'qbo_customers'
   where s.phase = 'conflict' or (s.phase = 'cloud' and p_last_tick > p_now - interval '15 minutes'
         and greatest(q.last_success_at, s.switched_at) < p_now - interval '30 minutes')
  union all
  select 'qbo_check', 'QuickBooks Online: the nightly full check has not finished for over a day.' from qbo_auth.state
   where phase = 'cloud' and greatest(reconcile_ok_at, switched_at) < p_now - interval '30 hours'
  union all
  select name, label || case when mode = 'conflict' then ': stopped, because the office server ran its own copy.'
                             else ': no successful sync for over ' || case when name = 'qbt_jobcodes' then 'a day.' else '30 minutes.' end
                                  || coalesce(' Last error: ' || left(error, 200), '') end
    from j where mode = 'conflict' or (mode = 'live' and p_last_tick > p_now - interval '15 minutes'
         and good < p_now - case when name = 'qbt_jobcodes' then interval '30 hours' else interval '30 minutes' end)
  union all   -- started within an hour of its time, or it is missed for the night
  select 'nightly_' || n.name, 'Overnight jobs (' || n.jobs || '): not started ' || case when n.dow is null then 'last night.' else 'this week.' end || coalesce(' ' || left(n.error, 200), '')
    from cloud_sync.nightly n, lateral (select date_trunc('day', (p_now at time zone 'America/Denver') - n.run_at::interval - interval '1 hour') as day) x,
         lateral (select (x.day - make_interval(days => coalesce((extract(dow from x.day)::int - n.dow + 7) % 7, 0)) + n.run_at::interval) at time zone 'America/Denver' as due) d
   where n.on_ and n.name <> 'trial' and n.tried_at is not null and coalesce(n.started_at, '-infinity') < d.due
  union all
  select 'dtools_start', 'D-Tools jobs: GitHub could not be started. ' || left(error, 200) from cloud_sync.dtools where mode = 'live' and error is not null
  union all   -- each failed Send or pull also has its own email from the D-Tools scripts
  select 'dtools', 'D-Tools jobs: tried 3 times and still not done (' || string_agg(s.reason, ', ' order by s.reason) || ').'
    from cloud_sync.dtools_starts s, cloud_sync.dtools d
   where d.mode = 'live' and s.tries >= 3 and s.tried_at < p_now - interval '10 minutes' and s.tried_at > p_now - interval '5 hours' and s.reason <> 'jobs'
     and exists (select 1 from cloud_sync.dtools_due(s.tried_at + interval '121 minutes') x where x.reason = s.reason)   -- still waiting
  having count(*) > 0
  union all
  select 'dtools_jobs', 'D-Tools job list: not refreshed for over a day.' from cloud_sync.dtools
   where mode = 'live' and (select max(pulled_at) from public.vis_dtc_jobs) < p_now - interval '26 hours'
  union all
  select 'purge', 'Nightly cleanup of old GPS and sync logs: ' || coalesce('it stopped and deleted nothing. ' || left(l.error, 200), 'it has not run for over a day.')
    from (select error, ran_at from cloud_sync.purge_log order by id desc limit 1) l where l.error is not null or l.ran_at < p_now - interval '30 hours'
  union all
  select * from cloud_sync.findings(p_now)
  union all   -- the Free plan stops taking new data at 500 MB
  select 'space', 'Database space: over 400 MB of the 500 MB the Free plan allows. Syncs stop when it is full.'
   where pg_catalog.pg_database_size(current_database()) > 400 * 1024 * 1024::bigint
$$;

create function cloud_sync.last_tick() returns timestamptz language sql stable set search_path = '' as $$
  select max(r.start_time) from cron.job_run_details r where r.jobid = (select jobid from cron.job where jobname = 'cloud-sync') and r.status = 'succeeded' $$;

-- Brings the list up to date. p_extra: problems only GitHub can see, each told once: [{"key": "github 123", "what": "..."}]
create function cloud_sync.alerts_refresh(p_extra jsonb default '[]') returns void language plpgsql set search_path = '' as $$
declare v_now timestamptz := clock_timestamp();
begin
  perform pg_catalog.pg_advisory_xact_lock(82011);
  create temp table if not exists now_wrong (key text primary key, what text) on commit drop;
  delete from pg_temp.now_wrong where true;
  insert into pg_temp.now_wrong select * from cloud_sync.problems(v_now, cloud_sync.last_tick());
  insert into cloud_sync.alerts as a (key, what, first_seen) select w.key, w.what, v_now from pg_temp.now_wrong w
    on conflict (key) do update set what = excluded.what, gone_at = null;
  insert into cloud_sync.alerts (key, what, first_seen) select 'github ' || (x ->> 'key'), x ->> 'what', v_now from jsonb_array_elements(p_extra) x
    on conflict (key) do nothing;
  delete from cloud_sync.alerts a where a.key like 'github %' and a.emailed_at < v_now - interval '3 days';
  delete from cloud_sync.alerts a where a.key not like 'github %' and a.emailed_at is null and not exists (select 1 from pg_temp.now_wrong w where w.key = a.key);
  update cloud_sync.alerts a set gone_at = v_now where a.key not like 'github %' and a.gone_at is null and not exists (select 1 from pg_temp.now_wrong w where w.key = a.key);
end $$;

-- What to email: new problems, those still there a day later (a week for a quiet van tracker), and those gone for 15 minutes (so one that comes and goes isn't announced each time).
create function cloud_sync.alerts_due() returns table (key text, what text, state text, first_seen timestamptz) language sql stable set search_path = '' as $$
  select key, what, case when gone_at is not null then 'fixed' when emailed_at is null then 'new' else 'still' end, first_seen from cloud_sync.alerts
   where emailed_at is null or gone_at < now() - interval '15 minutes'
      or (gone_at is null and key not like 'github %' and emailed_at < now() - case when key like 'van %' then interval '7 days' else interval '24 hours' end) $$;

-- Has its own timer, so it still works if the main one stops. GitHub is started at most every 20 minutes.
create function cloud_sync.alert_tick() returns void language plpgsql set search_path = '' as $$
begin
  perform cloud_sync.alerts_refresh();
  if exists (select 1 from cloud_sync.alerts_due()) and coalesce((select started_at from cloud_sync.alert_timer), '-infinity') < now() - interval '20 minutes' then
    update cloud_sync.alert_timer set started_at = clock_timestamp(), error = null where one;
    perform net.http_post(url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/start-nightly',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cloud-sync-key', cloud_sync.get_secret('cloud_sync_call_key')),
      body := jsonb_build_object('name', 'alert'), timeout_milliseconds := 40000);
  end if;
end $$;

-- What the GitHub workflow calls. Only the project's secret key can.
create function public.cloud_sync_alerts(p_action text, p_data jsonb default '[]') returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_action = 'read' then
    perform cloud_sync.alerts_refresh(p_data);
    return coalesce((select jsonb_agg(d order by d.first_seen) from cloud_sync.alerts_due() d), '[]');
  elsif p_action = 'sent' then      -- [{"key", "state"}] as they were emailed
    delete from cloud_sync.alerts a using jsonb_array_elements(p_data) x where a.key = x ->> 'key' and x ->> 'state' = 'fixed' and a.gone_at is not null;
    update cloud_sync.alerts a set emailed_at = clock_timestamp() from jsonb_array_elements(p_data) x where a.key = x ->> 'key' and x ->> 'state' <> 'fixed';
    return 'true';
  end if;
  raise exception 'unknown action';
end $$;

revoke all on all functions in schema cloud_sync from public;
revoke all on function public.cloud_sync_alerts(text, jsonb) from public, anon, authenticated;
grant execute on function public.cloud_sync_alerts(text, jsonb) to service_role;
select cron.schedule('cloud-sync-alerts', '*/5 * * * *', 'select cloud_sync.alert_tick()');
select cron.schedule('cloud-sync-tidy', '20 11 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '3 days' and jobid in (select jobid from cron.job where jobname in ('cloud-sync', 'qbo-sync', 'cloud-sync-alerts'))$$);
commit;
