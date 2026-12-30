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
