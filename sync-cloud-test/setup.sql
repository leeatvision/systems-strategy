-- Test of the OneStep and QuickBooks Online syncs in Supabase. Everything lives in schema sync_test, plus one
-- public function the server helper script calls. Live tables are only ever read. cleanup.sql removes it all.
create schema sync_test;
revoke all on schema sync_test from public;

create role sync_test_runner nologin;           -- the function writes data as this role: no rights on live tables
grant sync_test_runner to postgres;

create table sync_test.tests (
  name text primary key check (name in ('onestep', 'qbo')),
  phase text not null default 'closed'
    check (phase in ('closed', 'ready', 'running', 'stopping', 'finished', 'returned', 'server_active')),
  started_at timestamptz, ends_at timestamptz, busy_until timestamptz,
  bookmark timestamptz,
  full_attempts int not null default 0, full_done_at timestamptz
);
insert into sync_test.tests (name) values ('onestep'), ('qbo');

create table sync_test.runs (
  id bigint generated always as identity primary key,
  test text not null, kind text not null, started_at timestamptz not null default clock_timestamp(),
  finished_at timestamptz, ok boolean, api_calls int, fetched int, excluded int, written int, key_changed boolean,
  bookmark_before timestamptz, bookmark_after timestamptz, note text
);
create table sync_test.qbo_customers (like public.qbo_customers);
alter table sync_test.qbo_customers add primary key (qbo_id);
create table sync_test.onestep_points (like public.onestep_points);
alter table sync_test.onestep_points add primary key (device_point_id);

grant usage on schema sync_test to sync_test_runner;
grant select, insert, update on sync_test.qbo_customers, sync_test.onestep_points to sync_test_runner;

-- the password the timer uses to call the function
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'sync_test_call_key');

create function sync_test.put_secret(p_name text, p_value text) returns void language plpgsql
set search_path = '' as $$
declare v_id uuid;
begin
  if p_name !~ '^sync_test_' or coalesce(p_value, '') = '' then raise exception 'bad secret name or empty value'; end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_value, p_name);
  else perform vault.update_secret(v_id, p_value); end if;
end $$;

create function sync_test.get_secret(p_name text) returns text language sql stable
set search_path = '' as $$ select decrypted_secret from vault.decrypted_secrets where name = p_name and p_name ~ '^sync_test_' $$;

-- true if the server's QuickBooks sync has run since p_since: the two must never use the key together
create function sync_test.server_qbo_active(p_since timestamptz) returns boolean language sql stable
set search_path = '' as $$
  select exists (select 1 from public.qbo_sync_state where last_run_at > p_since)
      or exists (select 1 from public.qbo_sync_runs where started_at > p_since) $$;

-- one run at a time; returns no row when the test isn't running or another run holds it
create function sync_test.claim(p_test text) returns setof sync_test.tests language plpgsql
set search_path = '' as $$
begin
  if p_test = 'qbo' then
    update sync_test.tests set phase = 'server_active'
     where name = 'qbo' and phase = 'running' and sync_test.server_qbo_active(started_at);
  end if;
  return query update sync_test.tests set busy_until = clock_timestamp() + interval '155 seconds'
     where name = p_test and phase = 'running' and ends_at > now()
       and (busy_until is null or busy_until < clock_timestamp()) returning *;
end $$;

create function sync_test.tick() returns void language plpgsql set search_path = '' as $$
declare t record;
begin
  update sync_test.tests set phase = case name when 'qbo' then 'stopping' else 'finished' end
   where phase = 'running' and ends_at <= now();
  for t in select name from sync_test.tests where phase = 'running' loop
    perform net.http_post(
      url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/sync-test',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-sync-test-key', sync_test.get_secret('sync_test_call_key')),
      body := jsonb_build_object('test', t.name), timeout_milliseconds := 150000);
  end loop;
end $$;

-- What the helper script on the server may ask for. Only the server's own secret key can call it.
create function public.sync_test_server(p_action text, p_data jsonb default '{}') returns jsonb language plpgsql
security definer set search_path = '' as $$
declare t sync_test.tests; k text;
begin
  select * into t from sync_test.tests where name = case when p_action like 'onestep%' then 'onestep' else 'qbo' end for update;
  if p_action = 'onestep_start' then
    if t.phase = 'running' then return jsonb_build_object('status', 'running', 'ends_at', t.ends_at); end if;
    if t.phase <> 'ready' then return jsonb_build_object('status', 'not_ready'); end if;
    foreach k in array array['onestep_api_key', 'onestep_private_key'] loop
      perform sync_test.put_secret('sync_test_' || k, p_data ->> k);
    end loop;
    update sync_test.tests set phase = 'running', started_at = now(), ends_at = now() + interval '24 hours' where name = 'onestep';
    return jsonb_build_object('status', 'started');
  elsif p_action = 'qbo_start' then
    if t.phase = 'running' then return jsonb_build_object('status', 'running', 'ends_at', t.ends_at); end if;
    if t.phase <> 'ready' then return jsonb_build_object('status', 'not_ready'); end if;
    if sync_test.server_qbo_active(now() - interval '90 seconds') then return jsonb_build_object('status', 'server_active'); end if;
    foreach k in array array['qbo_client_id', 'qbo_client_secret', 'qbo_refresh_token', 'qbo_realm_id'] loop
      perform sync_test.put_secret('sync_test_' || k, p_data ->> k);
    end loop;
    update sync_test.tests set phase = 'running', started_at = now(), ends_at = now() + interval '60 minutes',
      bookmark = (select watermark from public.qbo_sync_state where sync_name = 'qbo_customers') where name = 'qbo';
    return jsonb_build_object('status', 'started');
  elsif p_action = 'qbo_finish' then
    if t.phase = 'server_active' or (t.phase = 'running' and sync_test.server_qbo_active(t.started_at)) then
      update sync_test.tests set phase = 'server_active' where name = 'qbo';
      return jsonb_build_object('status', 'server_active');
    end if;
    if t.phase not in ('running', 'stopping', 'returned') then return jsonb_build_object('status', 'not_ready'); end if;
    if t.phase = 'running' then update sync_test.tests set phase = 'stopping' where name = 'qbo'; end if;
    if t.busy_until > clock_timestamp() then return jsonb_build_object('status', 'wait'); end if;
    update sync_test.tests set phase = 'returned' where name = 'qbo';
    return jsonb_build_object('status', 'ok', 'refresh_token', sync_test.get_secret('sync_test_qbo_refresh_token'));
  elsif p_action = 'status' then
    return (select jsonb_object_agg(name, phase) from sync_test.tests);
  end if;
  raise exception 'unknown action';
end $$;

revoke all on all functions in schema sync_test from public;
revoke all on function public.sync_test_server(text, jsonb) from public, anon, authenticated;
grant execute on function public.sync_test_server(text, jsonb) to service_role;

select cron.schedule('sync-test', '* * * * *', 'select sync_test.tick()');
