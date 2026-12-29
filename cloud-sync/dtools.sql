-- D-Tools: decides each minute whether there is work, and only then starts the D-Tools workflow on GitHub (vis-timecard-editor,
-- .github/workflows/dtools.yml). Run after install.sql. It starts 'off': the office server keeps doing the work until
--   update cloud_sync.dtools set mode = 'live' where one;
-- The rules are dtc_cycle.py's own. GitHub's copy checks them again before it does anything, so a needless start is harmless.
begin;
create table cloud_sync.dtools (
  one boolean primary key default true check (one), mode text not null default 'off' check (mode in ('off', 'live')),
  ref text not null default 'main',                 -- the branch whose scripts run
  config jsonb not null default '{}',               -- what the server kept in server\config.json: recipients, report_url
  started_at timestamptz, error text);
insert into cloud_sync.dtools default values;
create table cloud_sync.dtools_starts (reason text primary key, tries int not null default 0, tried_at timestamptz not null);
alter table cloud_sync.dtools enable row level security;
alter table cloud_sync.dtools_starts enable row level security;

create function cloud_sync.dtools_due(p_now timestamptz default now()) returns table (reason text, job text) language sql stable set search_path = '' as $$
  with t as (select l, l::date as today, l::time as clock, date_trunc('week', l)::date - 7 as wk, extract(isodow from l) = 1 as monday
               from (select p_now at time zone 'America/Denver' as l) x),
  p as (select *, to_char(wk, 'MMDD') || '-' || to_char(wk + 6, 'MMDD') as pid from t),
  due as (
    -- Mondays from 2:30 AM: last week's time entries, until a pull made since then is saved (or the morning is over)
    select 'pull ' || wk as reason, 'pull' as job from p where monday and clock >= '02:30' and clock < '12:00' and not exists (
      select 1 from public.vis_dtc_runs r where r.kind = 'pull' and r.status in ('ok', 'warning') and r.period_start = wk
         and r.started_at >= (today + time '02:00') at time zone 'America/Denver')
    union all   -- a published report nobody has been emailed about
    select 'email ' || r.id, 'cycle' from public.vis_dtc_runs r where r.kind = 'build' and r.status = 'ok' and r.finished_at >= p_now - interval '7 days'
       and r.detail ->> 'pid' is not null and coalesce(r.detail ->> 'emailed_at', '') = ''
       and not exists (select 1 from public.vis_dtc_apply_queue q where q.pid = r.detail ->> 'pid')
    union all   -- Monday warnings
    select 'missing pull ' || pid, 'cycle' from p where monday and clock >= '03:30' and not exists (
      select 1 from public.vis_dtc_runs r where r.kind = 'pull' and r.status in ('ok', 'warning') and r.period_start = wk)
    union all
    select 'missing report ' || pid, 'cycle' from p where monday and clock >= '06:00' and not exists (
      select 1 from public.vis_dtc_runs r where r.kind = 'build' and r.status = 'ok' and r.detail ->> 'pid' = pid)
    union all
    select 'stuck apply queue ' || q.id, 'cycle' from public.vis_dtc_apply_queue q where q.status = 'applying' and q.claimed_at < p_now - interval '3 hours'
    union all   -- someone pressed Send to D-Tools
    select 'apply ' || q.id, 'cycle' from public.vis_dtc_apply_queue q where q.status = 'queued'
    union all   -- the job list, every 4 hours in the daytime
    select 'jobs', 'cycle' from p where clock >= '06:00' and clock < '20:00'
       and coalesce((select max(pulled_at) from public.vis_dtc_jobs), '-infinity') < p_now - interval '4 hours')
  select d.reason, d.job from due d left join cloud_sync.dtools_starts s on s.reason = d.reason
   where not exists (select 1 from public.vis_dtc_runs r where r.kind = 'watchdog' and r.message = d.reason)   -- a warning goes out once
     -- tried again after 15 minutes, after three tries every 2 hours. The "report ready" email has someone waiting and doesn't sign in to D-Tools:
     -- every 3 minutes for the first four. The job list does sign in, so every 4 hours at most.
     and (s.reason is null or s.tried_at < p_now - case when d.reason = 'jobs' then interval '4 hours' when d.reason like 'email %' and s.tries < 4 then interval '2 minutes 30 seconds'
          when s.tries < case when d.reason like 'email %' then 7 else 3 end then interval '15 minutes' else interval '2 hours' end) $$;

create function cloud_sync.dtools_tick() returns void language plpgsql set search_path = '' as $$
declare d cloud_sync.dtools; v_job text;
begin
  select * into strict d from cloud_sync.dtools where one;
  if d.mode <> 'live' then return; end if;
  -- the pull goes first; the rest waits its turn on GitHub, which runs one D-Tools job at a time
  for v_job in select distinct x.job from cloud_sync.dtools_due() x order by x.job desc loop
    insert into cloud_sync.dtools_starts as s (reason, tries, tried_at) select x.reason, 1, clock_timestamp() from cloud_sync.dtools_due() x where x.job = v_job
      on conflict (reason) do update set tries = s.tries + 1, tried_at = excluded.tried_at;
    perform net.http_post(url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/start-nightly',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cloud-sync-key', cloud_sync.get_secret('cloud_sync_call_key')),
      body := jsonb_build_object('name', 'dtools', 'jobs', v_job, 'ref', d.ref), timeout_milliseconds := 40000);
  end loop;
exception when others then      -- never holds up the other syncs, which run in the same call
  update cloud_sync.dtools set error = left(sqlerrm, 300) where one;
end $$;

-- What the GitHub run reads in place of server\config.json. Only the project's secret key can call it.
create function public.dtools_settings() returns jsonb language sql stable security definer set search_path = '' as
$$ select config from cloud_sync.dtools where one $$;

revoke all on function cloud_sync.dtools_due(timestamptz), cloud_sync.dtools_tick() from public;
revoke all on function public.dtools_settings() from public, anon, authenticated;
grant execute on function public.dtools_settings() to service_role;
select cron.schedule('cloud-sync', '* * * * *', 'select cloud_sync.tick(), cloud_sync.dtools_tick()');
commit;
