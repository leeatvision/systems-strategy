-- QuickBooks Online sync: install in VES Database and open it for the switch.
-- Paste all of this into the Supabase SQL Editor and press Run. It only adds new pieces: no existing table or row
-- is changed, and nothing syncs until the switch step runs on the office server. If any part fails, nothing is added.
begin;

-- QuickBooks Online sync in Supabase: the sign-in key's one home, the lock, the timer and the hand-over.
-- Installing this moves nothing. It stays idle in phase 'closed' until the switch is approved ('ready') and
-- qbo-move.ps1 on the server hands the key over ('cloud'). README.md has the steps.
create schema qbo_auth;
revoke all on schema qbo_auth from public;

create table qbo_auth.state (
  one boolean primary key default true check (one),
  phase text not null default 'closed' check (phase in ('closed', 'ready', 'cloud', 'returning', 'returned', 'conflict')),
  switched_at timestamptz,
  holder uuid, held_until timestamptz,                  -- one job at a time
  access_saved_at timestamptz, access_expires_at timestamptz,
  key_changed_at timestamptz, key_changes int not null default 0,
  heartbeat timestamptz,                                -- the last_run_at this sync wrote; any other value is the server's
  reconcile_tried_at timestamptz, reconcile_ok_at timestamptz, note text
);
insert into qbo_auth.state default values;
create table qbo_auth.own_runs (run_id bigint primary key);   -- rows of public.qbo_sync_runs written from here
alter table qbo_auth.state enable row level security;
alter table qbo_auth.own_runs enable row level security;

select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'qbo_auth_call_key');

create function qbo_auth.put_secret(p_name text, p_value text) returns void language plpgsql set search_path = '' as $$
declare v_id uuid;
begin
  if p_name !~ '^qbo_auth_' or coalesce(p_value, '') = '' then raise exception 'bad secret name or empty value'; end if;
  select id into v_id from vault.secrets where name = p_name;
  if v_id is null then perform vault.create_secret(p_value, p_name);
  else perform vault.update_secret(v_id, p_value); end if;
end $$;

create function qbo_auth.get_secret(p_name text) returns text language sql stable set search_path = '' as
$$ select decrypted_secret from vault.decrypted_secrets where name = p_name and p_name ~ '^qbo_auth_' $$;

-- For Vision Edge: is QuickBooks owned by the cloud right now?
create function qbo_auth.ready() returns boolean language sql stable set search_path = '' as
$$ select phase = 'cloud' from qbo_auth.state $$;

-- For Vision Edge: a token good for at least 10 more minutes, or no row (then call qbo-sync with {"job":"token"}).
create function qbo_auth.access() returns table (token text, company text, expires_at timestamptz)
language sql stable set search_path = '' as $$
  select qbo_auth.get_secret('qbo_auth_access_token'), qbo_auth.get_secret('qbo_auth_realm_id'), access_expires_at
    from qbo_auth.state where phase = 'cloud' and access_expires_at > now() + interval '10 minutes' $$;

-- Has the server's sync run since the switch? Then two copies share one key, and this one must stop.
create function qbo_auth.server_active(p_since timestamptz) returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.qbo_sync_state s, qbo_auth.state me
                  where s.sync_name = 'qbo_customers' and s.last_run_at > p_since and s.last_run_at is distinct from me.heartbeat)
      or exists (select 1 from public.qbo_sync_runs r
                  where r.started_at > p_since and not exists (select 1 from qbo_auth.own_runs o where o.run_id = r.id)) $$;

-- 'ok', 'busy', or the phase that forbids running
create function qbo_auth.claim(p_holder uuid) returns text language plpgsql set search_path = '' as $$
declare s qbo_auth.state;
begin
  select * into s from qbo_auth.state for update;
  if s.phase <> 'cloud' then return s.phase; end if;
  if s.held_until > clock_timestamp() then return 'busy'; end if;
  if qbo_auth.server_active(s.switched_at) then
    update qbo_auth.state set phase = 'conflict', note = 'the server ran its own QuickBooks sync after the switch' where one;
    return 'conflict';
  end if;
  update qbo_auth.state set holder = p_holder, held_until = clock_timestamp() + interval '150 seconds' where one;
  return 'ok';
end $$;

create function qbo_auth.release(p_holder uuid) returns void language sql set search_path = '' as
$$ update qbo_auth.state set holder = null, held_until = null where holder = p_holder $$;

-- Called first in every write: fails if this job's time ran out and another could have started.
create function qbo_auth.still_mine(p_holder uuid) returns void language plpgsql set search_path = '' as $$
begin
  perform 1 from qbo_auth.state where holder = p_holder and held_until > clock_timestamp() for update;
  if not found then raise exception 'this run lost its turn'; end if;
end $$;

-- The new key and the access token are saved together or not at all. A new key is saved even if the turn ran out.
create function qbo_auth.save_tokens(p_access text, p_seconds int, p_refresh text) returns void
language plpgsql set search_path = '' as $$
begin
  if coalesce(p_refresh, '') <> '' and p_refresh is distinct from qbo_auth.get_secret('qbo_auth_refresh_token') then
    perform qbo_auth.put_secret('qbo_auth_refresh_token', p_refresh);
    update qbo_auth.state set key_changed_at = now(), key_changes = key_changes + 1 where one;
  end if;
  perform qbo_auth.put_secret('qbo_auth_access_token', p_access);
  update qbo_auth.state set access_saved_at = now(), access_expires_at = now() + make_interval(secs => p_seconds) where one;
end $$;

-- The full check: right after the switch, then nightly from 1:00 AM Denver time, retried every 15 minutes until 6:00.
create function qbo_auth.reconcile_due() returns boolean language sql stable set search_path = '' as $$
  select (reconcile_tried_at is null or reconcile_tried_at < now() - interval '15 minutes')
     and (reconcile_ok_at is null
          or (extract(hour from now() at time zone 'America/Denver') between 1 and 5
              and (reconcile_ok_at at time zone 'America/Denver') < date_trunc('day', now() at time zone 'America/Denver') + interval '1 hour'))
    from qbo_auth.state $$;

create function qbo_auth.tick() returns void language plpgsql set search_path = '' as $$
begin
  if not qbo_auth.ready() then return; end if;
  perform net.http_post(
    url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/qbo-sync',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-qbo-sync-key', qbo_auth.get_secret('qbo_auth_call_key')),
    body := '{"job":"timer"}'::jsonb, timeout_milliseconds := 150000);
end $$;

-- What qbo-move.ps1 on the server may ask for. Only the server's secret key can call it.
create function public.qbo_move_server(p_action text, p_data jsonb default '{}') returns jsonb language plpgsql
security definer set search_path = '' as $$
declare s qbo_auth.state; k text; r public.qbo_sync_state;
begin
  select * into s from qbo_auth.state for update;
  if p_action = 'switch' then
    if s.phase = 'cloud' then return jsonb_build_object('status', 'cloud'); end if;
    if s.phase <> 'ready' then return jsonb_build_object('status', s.phase); end if;
    if qbo_auth.server_active(now() - interval '90 seconds') then return jsonb_build_object('status', 'server_active'); end if;
    foreach k in array array['client_id', 'client_secret', 'refresh_token', 'realm_id'] loop
      perform qbo_auth.put_secret('qbo_auth_' || k, p_data ->> k);
    end loop;
    update qbo_auth.state set phase = 'cloud', switched_at = clock_timestamp(), holder = null, held_until = null, heartbeat = null,
      access_saved_at = null, access_expires_at = null, reconcile_tried_at = null, reconcile_ok_at = null, note = null where one;
    return jsonb_build_object('status', 'cloud');
  elsif p_action = 'go_back' then
    if s.phase not in ('cloud', 'returning', 'returned') then return jsonb_build_object('status', s.phase); end if;
    if s.phase = 'cloud' and qbo_auth.server_active(s.switched_at) then
      update qbo_auth.state set phase = 'conflict' where one;
      return jsonb_build_object('status', 'conflict');
    end if;
    if s.phase = 'returned' and qbo_auth.server_active(s.switched_at) then return jsonb_build_object('status', 'server_active'); end if;
    if s.phase = 'cloud' then update qbo_auth.state set phase = 'returning' where one; end if;
    if s.held_until > clock_timestamp() then return jsonb_build_object('status', 'wait'); end if;
    update qbo_auth.state set phase = 'returned' where one;
    return jsonb_build_object('status', 'ok', 'refresh_token', qbo_auth.get_secret('qbo_auth_refresh_token'));
  elsif p_action = 'status' then
    select * into r from public.qbo_sync_state where sync_name = 'qbo_customers';
    return jsonb_build_object('status', s.phase, 'synced', s.phase = 'cloud' and s.heartbeat is not null and r.last_success_at = s.heartbeat,
      'checked', s.reconcile_ok_at is not null, 'error', r.last_error);
  end if;
  raise exception 'unknown action';
end $$;

revoke all on all functions in schema qbo_auth from public;
revoke all on function public.qbo_move_server(text, jsonb) from public, anon, authenticated;
grant execute on function public.qbo_move_server(text, jsonb) to service_role;

select cron.schedule('qbo-sync', '* * * * *', 'select qbo_auth.tick()');

update qbo_auth.state set phase = 'ready' where one;

commit;

select case when (select phase from qbo_auth.state) = 'ready' and exists (select 1 from cron.job where jobname = 'qbo-sync')
        then 'OK: installed. Nothing has switched yet' else 'Something is missing, tell Claude' end as result;
