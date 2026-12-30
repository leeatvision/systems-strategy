-- The Google sign-in alert: one thing broken at a time.
create function pg_temp.want(what text, expected text) returns void language plpgsql as $$
declare got text := (select coalesce(string_agg(key, ', ' order by key), '') from cloud_sync.problems(now(), now()) where key like 'google%');
begin if got <> expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if; raise notice 'ok: %', what; end $$;
delete from cloud_sync.google_folders; insert into cloud_sync.google_folders (id, name, used_for, added_at) values ('f', 'Folder', 'tests', now() - interval '9 days');
select pg_temp.want('off', '');
update cloud_sync.google set on_ = true, switched_at = now(); select pg_temp.want('just switched on', '');
update cloud_sync.google set switched_at = now() - interval '1 day'; select pg_temp.want('never worked', 'google');
update cloud_sync.google set ok_at = now() - interval '30 minutes', error = 'x'; update cloud_sync.google_folders set ok_at = now();
select pg_temp.want('a short outage', '');
update cloud_sync.google set ok_at = now() - interval '40 minutes'; update cloud_sync.google_folders set ok_at = now() - interval '2 hours';
select pg_temp.want('sign-in gone: one problem, not two', 'google');
update cloud_sync.google set ok_at = now(), error = null; select pg_temp.want('folder no longer shared', 'google_folder f');
update cloud_sync.google_folders set ok_at = now(); select pg_temp.want('shared again', '');
do $$ begin if has_function_privilege('anon', 'cloud_sync.google_tick()', 'execute') then raise exception 'open to the public'; end if; end $$;
-- the timer sends the key, and sends nothing while it is off
create table google_calls (headers jsonb);
create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into public.google_calls values (headers); select 1::bigint $$;
select vault.create_secret('k1', 'google_trial_key') is not null;
select cloud_sync.google_tick(); update cloud_sync.google set on_ = false; select cloud_sync.google_tick();
do $$ begin if (select string_agg(headers ->> 'x-call-key', ',') from public.google_calls) is distinct from 'k1' then raise exception 'calls: %', (select json_agg(headers) from public.google_calls); end if; raise notice 'ok: the timer sends its key, only when on'; end $$;
