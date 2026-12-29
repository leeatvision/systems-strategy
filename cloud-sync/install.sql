-- Installs the cloud copies of the office server's other syncs, in test mode. Nothing on the server changes and nothing switches.
-- Made from setup.sql by test/make-install.sh. Safe: it installs completely or not at all.
begin;

-- The office server's other syncs in Supabase: keys, on/off switches, the timer and the test copies.
-- Installing this switches nothing. Every sync starts in mode 'test': it reads the real apps but writes only to schema
-- cloud_sync_test, so its rows can be compared with the server's. README.md has the steps.
create schema cloud_sync;
create schema cloud_sync_test;
revoke all on schema cloud_sync, cloud_sync_test from public;

create table cloud_sync.jobs (
  name text primary key,
  mode text not null default 'test' check (mode in ('off', 'test', 'live', 'conflict')),
  function_name text not null,
  holder uuid, held_until timestamptz,                -- one run at a time
  started_at timestamptz, finished_at timestamptz, ok_at timestamptz,
  error text, failures int not null default 0,        -- failures in a row
  heartbeat timestamptz,                              -- the last_run_at this copy wrote; any other value is the server's
  switched_at timestamptz,
  info jsonb not null default '{}'
);
insert into cloud_sync.jobs (name, function_name) values
  ('qbt', 'qbt-sync'), ('qbt_jobcodes', 'qbt-sync'), ('companycam', 'companycam-sync');
insert into cloud_sync.jobs (name, function_name, mode) values ('onestep', 'onestep-sync', 'off');   -- its separate 24-hour test is still running
alter table cloud_sync.jobs enable row level security;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'cloud_sync_call_key');

create function cloud_sync.get_secret(p_name text) returns text language sql stable set search_path = '' as
$$ select decrypted_secret from vault.decrypted_secrets where name = p_name and p_name ~ '^cloud_sync_' $$;

create function cloud_sync.put_secret(p_name text, p_value text) returns void language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if p_name !~ '^cloud_sync_' or coalesce(p_value, '') = '' then raise exception 'bad secret name or empty value'; end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_value, p_name);
  else perform vault.update_secret(v_id, p_value); end if;
end $$;

-- 'test' or 'live' when this run may start, otherwise 'busy', 'off' or 'conflict'
create function cloud_sync.claim(p_name text, p_holder uuid) returns text language plpgsql set search_path = '' as $$
declare j cloud_sync.jobs;
begin
  select * into strict j from cloud_sync.jobs where name = p_name for update;
  if j.mode not in ('test', 'live') then return j.mode; end if;
  if j.held_until > clock_timestamp() then return 'busy'; end if;
  -- The nightly CompanyCam check lists every record once and then creates what is missing. A customer created meanwhile would be
  -- made twice, so this sync waits while it runs: on the server at 1:30 AM, later on GitHub (which holds the turn itself).
  if p_name = 'companycam' and (now() at time zone 'America/Denver')::time between '01:28' and '01:45' then return 'busy'; end if;
  -- CompanyCam makes new records, so two copies running could make duplicates. This one stops if the server's wakes up.
  if p_name = 'companycam' and j.mode = 'live' and exists (select 1 from public.companycam_sync_state s
      where s.sync_name = 'companycam_customers' and s.last_run_at > j.switched_at and s.last_run_at is distinct from j.heartbeat) then
    update cloud_sync.jobs set mode = 'conflict', error = 'the server ran its own CompanyCam sync after the switch' where name = p_name;
    return 'conflict';
  end if;
  update cloud_sync.jobs set holder = p_holder, held_until = clock_timestamp() + interval '150 seconds', started_at = clock_timestamp() where name = p_name;
  return j.mode;
end $$;

-- Called first in every write: fails if this run's time ran out, or the mode changed while it was running.
create function cloud_sync.still_mine(p_name text, p_holder uuid, p_mode text) returns void language plpgsql set search_path = '' as $$
begin
  perform 1 from cloud_sync.jobs where name = p_name and holder = p_holder and mode = p_mode and held_until > clock_timestamp() for update;
  if not found then raise exception 'this run lost its turn'; end if;
end $$;

create function cloud_sync.release(p_name text, p_holder uuid, p_error text) returns void language sql set search_path = '' as $$
  update cloud_sync.jobs set holder = null, held_until = null, finished_at = clock_timestamp(), error = p_error,
      ok_at = case when p_error is null then clock_timestamp() else ok_at end,
      failures = case when p_error is null then 0 else failures + 1 end
   where name = p_name and holder = p_holder $$;

-- The job list is read when QuickBooks Time says it changed, and in full every night at 2:45 AM Denver time.
-- A failure is retried after 5 minutes.
create function cloud_sync.jobcodes_due() returns boolean language sql stable set search_path = '' as $$
  select (l.error is null or l.finished_at < now() - interval '5 minutes')
     and (l.ok_at is null
          or m.info ->> 'jobcodes_mark' is distinct from l.info ->> 'mark'
          or ((now() at time zone 'America/Denver')::time >= '02:45'
              and coalesce((l.info ->> 'full_at')::timestamptz, '-infinity') < (date_trunc('day', now() at time zone 'America/Denver') + interval '2 hours 45 minutes') at time zone 'America/Denver'))
    from cloud_sync.jobs l, cloud_sync.jobs m where l.name = 'qbt_jobcodes' and m.name = 'qbt' $$;

-- The overnight jobs, which run on GitHub Actions. 'trial' runs them after the server's own; 'vis' and 'qbt' take over at the
-- server's times once the server's tasks are off. Times are Denver's. One start a day, tried each minute for up to an hour.
create table cloud_sync.nightly (
  name text primary key, run_at time not null, jobs text not null, on_ boolean not null, tried_at timestamptz, started_at timestamptz, error text,
  dow int);   -- 0 is Sunday; empty means every night
insert into cloud_sync.nightly (name, run_at, jobs, on_) values
  ('trial', '03:20', 'vis,companycam-dry,qbt', true), ('vis', '01:05', 'vis,companycam', false), ('qbt', '02:00', 'qbt', false);
insert into cloud_sync.nightly (name, run_at, jobs, on_, dow) values ('deep', '03:00', 'qbt-deep', false, 0);
alter table cloud_sync.nightly enable row level security;

create function cloud_sync.nightly_due(n cloud_sync.nightly) returns boolean language sql stable set search_path = '' as $$
  select n.on_ and coalesce(n.dow = extract(dow from t at time zone 'America/Denver'), true) and now() >= t and now() < t + interval '1 hour' and coalesce(n.started_at, '-infinity') < t
     and coalesce(n.tried_at, '-infinity') < now() - interval '5 minutes'
    from (select (date_trunc('day', now() at time zone 'America/Denver') + n.run_at) at time zone 'America/Denver' as t) x $$;

create function cloud_sync.key_for(p_name text) returns text language sql immutable set search_path = '' as
$$ select 'cloud_sync_' || case when p_name like 'qbt%' then 'qbt_token' when p_name = 'onestep' then 'onestep_private_key' else 'companycam_token' end $$;

-- Once a minute: starts each sync that is on, has its key, and isn't already running.
create function cloud_sync.tick() returns void language plpgsql set search_path = '' as $$
declare j cloud_sync.jobs; n cloud_sync.nightly;
begin
  for n in select * from cloud_sync.nightly x where cloud_sync.nightly_due(x) and cloud_sync.get_secret('cloud_sync_qbt_token') is not null loop
    update cloud_sync.nightly set tried_at = clock_timestamp() where name = n.name;
    perform net.http_post(url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/start-nightly',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cloud-sync-key', cloud_sync.get_secret('cloud_sync_call_key')),
      body := jsonb_build_object('name', n.name, 'jobs', n.jobs), timeout_milliseconds := 40000);
  end loop;
  for j in select * from cloud_sync.jobs where mode in ('test', 'live') and coalesce(held_until, '-infinity') < clock_timestamp() loop
    continue when cloud_sync.get_secret(cloud_sync.key_for(j.name)) is null;
    continue when j.name = 'qbt_jobcodes' and not cloud_sync.jobcodes_due();
    perform net.http_post(
      url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/' || j.function_name,
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cloud-sync-key', cloud_sync.get_secret('cloud_sync_call_key')),
      body := jsonb_build_object('job', j.name), timeout_milliseconds := 150000);
  end loop;
end $$;

-- Switching. The server's own task must be off first: its last run has to be more than 2 minutes old.
create function cloud_sync.server_last_run(p_name text) returns timestamptz language sql stable set search_path = '' as $$
  select case p_name
    when 'qbt' then (select last_run_at from public.qbt_sync_state where script_name = 'sync_incremental')
    when 'qbt_jobcodes' then (select max(ended_at) from public.qbt_sync_runs where script_name = 'sync_jobcodes')
    when 'onestep' then (select last_run_at from public.qbt_sync_state where script_name = 'onestep_sync')
    when 'companycam' then (select last_run_at from public.companycam_sync_state where sync_name = 'companycam_customers') end $$;

-- A copy of the live tables a sync writes, as they were at that moment, in schema cloud_sync_backup. go_live makes one by itself.
create schema cloud_sync_backup;
revoke all on schema cloud_sync_backup from public, anon, authenticated;
create function cloud_sync.save_copy(p_name text) returns text language plpgsql set search_path = '' as $$
declare t text; v_stamp text := to_char(now() at time zone 'America/Denver', 'YYYYMMDD_HH24MISS');
begin
  for t in select unnest(case p_name
      when 'qbo' then array['qbo_customers', 'qbo_sync_state']
      when 'qbt' then array['qbt_users', 'qbt_jobcodes', 'qbt_timesheets', 'qbt_schedule_events', 'qbt_gps_days', 'qbt_sync_state']
      when 'qbt_jobcodes' then array['qbt_jobcode_tree', 'qbt_sync_state']
      when 'companycam' then array['companycam_customers', 'companycam_sync_state']
      when 'onestep' then array['onestep_points', 'onestep_devices', 'qbt_sync_state']
      when 'nightly' then array['qbt_discrepancies', 'qbt_daily_packet', 'vis_qbt_users', 'vis_qbt_timeoff_entries', 'vis_qbt_timeoff_codes', 'vis_onestep_points', 'vis_onestep_devices', 'vis_sync_state'] end) loop
    execute format('create table cloud_sync_backup.%I as table public.%I', t || '_' || v_stamp, t);
    execute format('alter table cloud_sync_backup.%I enable row level security', t || '_' || v_stamp);
  end loop;
  return v_stamp;
end $$;

create function cloud_sync.go_live(p_name text) returns text language plpgsql set search_path = '' as $$
declare j cloud_sync.jobs; v_last timestamptz := cloud_sync.server_last_run(p_name);
begin
  select * into strict j from cloud_sync.jobs where name = p_name for update;
  if j.mode = 'live' then return 'already live'; end if;
  if j.mode = 'test' and (j.ok_at is null or j.error is not null) then return 'NOT SWITCHED: the test copy has not finished cleanly'; end if;
  if j.held_until > clock_timestamp() then return 'NOT SWITCHED: a run is in progress, try again in a minute'; end if;
  if v_last is null or v_last > clock_timestamp() - interval '150 seconds' then return 'NOT SWITCHED: the server ran this sync less than 2.5 minutes ago'; end if;
  update cloud_sync.jobs set mode = 'live', switched_at = clock_timestamp(), heartbeat = null, error = null, failures = 0,
    info = case when name = 'qbt_jobcodes' then '{}' else info end where name = p_name;
  perform cloud_sync.save_copy(p_name);
  return 'live';
end $$;

-- Before the server's task is turned back on.
create function cloud_sync.stop(p_name text) returns text language plpgsql set search_path = '' as $$
declare j cloud_sync.jobs;
begin
  update cloud_sync.jobs set mode = 'off' where name = p_name returning * into strict j;
  return case when j.held_until > clock_timestamp() then 'stopping, wait 2 minutes before the server task goes back on' else 'stopped' end;
end $$;

-- What the server's key-copy command and the overnight run on GitHub may call. Only the project's secret key can call it.
create function public.cloud_sync_server(p_action text, p_data jsonb default '{}') returns jsonb language plpgsql
security definer set search_path = '' as $$
declare k text; v text; n int := 0;
  names constant text[] := array['qbt_token', 'vis_qbt_token', 'companycam_token', 'onestep_api_key', 'onestep_private_key', 'vis_onestep_api_key', 'vis_onestep_private_key'];
begin
  if p_action = 'keys' then
    for k, v in select * from jsonb_each_text(p_data) loop
      if k <> all (names) then
        raise exception 'unexpected key name';
      end if;
      perform cloud_sync.put_secret('cloud_sync_' || k, v); n := n + 1;
    end loop;
    return jsonb_build_object('saved', n);
  elsif p_action = 'companycam_hold' then      -- true once the minute sync is idle; it then waits up to 20 minutes or until the release
    update cloud_sync.jobs set held_until = clock_timestamp() + interval '20 minutes', holder = '00000000-0000-0000-0000-000000000001'
     where name = 'companycam' and coalesce(held_until, '-infinity') < clock_timestamp();
    return to_jsonb(found);
  elsif p_action = 'companycam_release' then
    update cloud_sync.jobs set held_until = null, holder = null where name = 'companycam' and holder = '00000000-0000-0000-0000-000000000001';
    return to_jsonb(found);
  elsif p_action = 'nightly_keys' then
    return (select jsonb_object_agg(x, cloud_sync.get_secret('cloud_sync_' || x)) from unnest(names) x);
  elsif p_action = 'status' then
    return (select jsonb_object_agg(name, jsonb_build_object('mode', mode, 'ok_at', ok_at, 'error', error)) from cloud_sync.jobs);
  end if;
  raise exception 'unknown action';
end $$;

-- ------------------------------------------------------------------ test copies of the tables these syncs write
create function cloud_sync.make_test_table(p_table text, p_filled boolean) returns void language plpgsql set search_path = '' as $$
begin
  execute format('create table cloud_sync_test.%1$I (like public.%1$I including defaults including identity including generated including constraints including indexes)', p_table);
  execute format('alter table cloud_sync_test.%I enable row level security', p_table);
  if p_filled then execute format('insert into cloud_sync_test.%1$I select * from public.%1$I', p_table); end if;
end $$;
-- names are copied so the comparison isn't blurred by jobs renamed since; everything else is read afresh from QuickBooks Time
select cloud_sync.make_test_table(t, t in ('qbt_users', 'qbt_jobcodes', 'onestep_devices', 'companycam_customers', 'companycam_sync_state'))
  from unnest(array['qbt_users', 'qbt_jobcodes', 'qbt_timesheets', 'qbt_schedule_events', 'qbt_gps_days', 'qbt_jobcode_tree',
                    'qbt_sync_state', 'qbt_sync_runs', 'onestep_devices', 'onestep_points', 'companycam_customers', 'companycam_sync_state', 'companycam_sync_runs']) t;
create sequence cloud_sync_test.runs_id;
alter table cloud_sync_test.qbt_sync_runs alter column run_id set default nextval('cloud_sync_test.runs_id');
create table cloud_sync_test.companycam_plan (      -- what the CompanyCam copy would have done
  id bigint generated always as identity primary key, planned_at timestamptz not null default now(),
  qbo_id text not null, action text not null, companycam_id text, target jsonb, changed text[], note text);
alter table cloud_sync_test.companycam_plan enable row level security;

-- Every CompanyCam create and update this copy makes, with the values it replaced: the way to undo one.
create table cloud_sync.companycam_log (
  id bigint generated always as identity primary key, at timestamptz not null default now(), qbo_id text not null, companycam_id text, action text not null,
  outcome text not null, http_status int, changed text[], mismatched text[], error text, old jsonb, sent jsonb);
alter table cloud_sync.companycam_log enable row level security;

-- Test rows against the server's. Compares every column except the times at which each copy was saved or noticed something.
create function cloud_sync.compare(p_table text) returns table (in_both int, same int, only_server int, only_cloud int, differing jsonb)
language plpgsql set search_path = '' as $$
declare v_key text[]; v_where text := 'true';
begin
  select array_agg(a.attname::text) into v_key from pg_catalog.pg_index i join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
   where i.indrelid = format('public.%I', p_table)::regclass and i.indisprimary;
  -- the test copy started from an empty table and read the last 21 days of changes (7 for GPS)
  if p_table in ('qbt_timesheets', 'qbt_schedule_events') then v_where := 'qbt_last_modified > now() - interval ''19 days''';
  elsif p_table = 'qbt_gps_days' then v_where := 'last_point_at > now() - interval ''5 days'''; end if;
  return query execute format($q$
    with s as (select (select jsonb_object_agg(k, to_jsonb(t) -> k) from unnest(%2$L::text[]) k) as id,
                      to_jsonb(t) - '{synced_at,updated_at,first_seen_at,deleted_detected_at,missing_since}'::text[] as r, (%3$s) as expected from public.%1$I t),
         c as (select (select jsonb_object_agg(k, to_jsonb(t) -> k) from unnest(%2$L::text[]) k) as id,
                      to_jsonb(t) - '{synced_at,updated_at,first_seen_at,deleted_detected_at,missing_since}'::text[] as r from cloud_sync_test.%1$I t),
         j as (select s.r as sr, c.r as cr, s.expected from s full join c using (id))
    select count(*) filter (where sr is not null and cr is not null)::int, count(*) filter (where sr = cr)::int,
           count(*) filter (where cr is null and expected)::int, count(*) filter (where sr is null)::int,
           (select jsonb_object_agg(k, n) from (select k, count(*) n from j, jsonb_object_keys(j.sr) k
              where j.cr is not null and j.sr -> k is distinct from j.cr -> k group by k) d)
      from j $q$, p_table, v_key, v_where);
end $$;

revoke all on all functions in schema cloud_sync from public;
revoke all on function public.cloud_sync_server(text, jsonb) from public, anon, authenticated;
grant execute on function public.cloud_sync_server(text, jsonb) to service_role;

select cron.schedule('cloud-sync', '* * * * *', 'select cloud_sync.tick()');
-- Two timers a minute would add about 15 MB of history a month, which matters on the Free plan's 500 MB.
select cron.schedule('cloud-sync-tidy', '20 11 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '3 days' and jobid in (select jobid from cron.job where jobname in ('cloud-sync', 'qbo-sync'))$$);
select cloud_sync.save_copy('qbo');   -- QuickBooks Online has its own folder and switch, so its copy is made here


commit;

select 'OK: installed. Every sync still runs on the server' as result;
