-- Every sync healthy at 10:00 on Tuesday 2026-12-29, Denver; then one thing broken at a time.
create function pg_temp.at(t text) returns timestamptz language sql as $$ select (t || ' America/Denver')::timestamptz $$;
create function pg_temp.want(what text, t text, expected text, tick interval default '1 minute') returns void language plpgsql as $$
declare got text := (select coalesce(string_agg(key, ', ' order by key), '') from cloud_sync.problems(pg_temp.at(t), pg_temp.at(t) - tick));
begin if got <> expected then raise exception '% (%): got [%], wanted [%]', what, t, got, expected; end if; raise notice 'ok: %', what; end $$;
update cloud_sync.jobs set mode = 'live', switched_at = pg_temp.at('2026-12-27 17:00'), ok_at = pg_temp.at('2026-12-29 09:59') where name <> 'onestep';
update cloud_sync.jobs set ok_at = pg_temp.at('2026-12-29 02:45') where name = 'qbt_jobcodes';
update qbo_auth.state set phase = 'cloud', switched_at = pg_temp.at('2026-12-27 17:00'), reconcile_ok_at = pg_temp.at('2026-12-29 01:00');
delete from public.qbo_sync_state;
insert into public.qbo_sync_state (sync_name, watermark, last_run_at, last_success_at) values ('qbo_customers', now(), pg_temp.at('2026-12-29 09:59'), pg_temp.at('2026-12-29 09:59'));
update cloud_sync.dtools set mode = 'live', error = null where one; truncate cloud_sync.dtools_starts; delete from public.vis_dtc_jobs; delete from public.vis_dtc_apply_queue; delete from public.vis_dtc_runs;
insert into public.vis_dtc_jobs (kind, number, pulled_at) values ('Project', 'x', pg_temp.at('2026-12-29 09:00'));

select pg_temp.want('all well, onestep only testing', '2026-12-29 10:00', '');
select pg_temp.want('29 minutes is not a problem', '2026-12-29 10:28', '');
select pg_temp.want('nothing syncs', '2026-12-29 10:30', 'companycam, qbo, qbt');
select pg_temp.want('the timer stopped: one problem', '2026-12-29 10:30', 'timer', '20 minutes');
select pg_temp.want('the timer never ran', '2026-12-29 10:00', 'timer', null);
update cloud_sync.jobs set mode = 'conflict' where name = 'companycam';
select pg_temp.want('conflict', '2026-12-29 10:00', 'companycam');
update cloud_sync.jobs set mode = 'off' where name = 'companycam'; update qbo_auth.state set phase = 'returned';
select pg_temp.want('switched off on purpose', '2026-12-29 10:00', '');
update cloud_sync.jobs set mode = 'live' where name = 'companycam'; update qbo_auth.state set phase = 'cloud';
update cloud_sync.jobs set ok_at = null, switched_at = pg_temp.at('2026-12-29 09:45') where name = 'qbt';
select pg_temp.want('just switched on', '2026-12-29 10:00', '');
update cloud_sync.jobs set ok_at = pg_temp.at('2026-12-29 09:59') where name = 'qbt';
update cloud_sync.jobs set ok_at = pg_temp.at('2026-12-28 02:45') where name = 'qbt_jobcodes'; update qbo_auth.state set reconcile_ok_at = pg_temp.at('2026-12-28 01:00');
select pg_temp.want('nightly checks missed', '2026-12-29 10:00', 'qbo_check, qbt_jobcodes');
update cloud_sync.jobs set ok_at = pg_temp.at('2026-12-29 02:45') where name = 'qbt_jobcodes'; update qbo_auth.state set reconcile_ok_at = pg_temp.at('2026-12-29 01:00');
-- overnight jobs
update cloud_sync.nightly set on_ = (name <> 'trial') where true;
select pg_temp.want('overnight jobs just switched on', '2026-12-29 10:00', '');
update cloud_sync.nightly set tried_at = pg_temp.at('2026-12-28 01:05'), started_at = pg_temp.at('2026-12-28 01:05') where name = 'vis';
select pg_temp.want('last night was missed', '2026-12-29 02:10', 'nightly_vis');
select pg_temp.want('still inside its hour', '2026-12-29 02:00', '');
update cloud_sync.nightly set started_at = pg_temp.at('2026-12-29 01:06') where name = 'vis';
select pg_temp.want('ran last night', '2026-12-29 10:00', '');
-- D-Tools
update cloud_sync.dtools set error = 'GitHub answered 401' where one;
select pg_temp.want('GitHub key', '2026-12-29 10:00', 'dtools_start');
update cloud_sync.dtools set error = null where one;
insert into public.vis_dtc_apply_queue (id, pid, approval, sent_at) overriding system value values (7, '1221-1227', '{}', now());
insert into cloud_sync.dtools_starts values ('apply 7', 2, pg_temp.at('2026-12-29 09:30'));
select pg_temp.want('two tries', '2026-12-29 10:00', '');
update cloud_sync.dtools_starts set tries = 3;
select pg_temp.want('three tries', '2026-12-29 10:00', 'dtools');
update public.vis_dtc_apply_queue set status = 'done';
select pg_temp.want('done after three tries', '2026-12-29 10:00', '');
update public.vis_dtc_jobs set pulled_at = pg_temp.at('2026-12-28 07:00');
select pg_temp.want('job list old', '2026-12-29 10:00', 'dtools_jobs');

-- the emails: one at the start, one a day, one when it's over; nothing in between
delete from cloud_sync.dtools_starts; update public.vis_dtc_jobs set pulled_at = now(); update cloud_sync.nightly set on_ = false;
update cloud_sync.jobs set ok_at = now(), switched_at = now() - interval '9 days' where mode = 'live'; update qbo_auth.state set reconcile_ok_at = now(), switched_at = now() - interval '9 days';
update public.qbo_sync_state set last_success_at = now();
create or replace function cloud_sync.last_tick() returns timestamptz language sql as 'select now()';
create table alert_calls (body jsonb);
create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into public.alert_calls values (body); select 1::bigint $$;
create function pg_temp.mail(what text, expected text, extra jsonb default '[]') returns void language plpgsql as $$
declare r jsonb := public.cloud_sync_alerts('read', extra); got text;
begin
  got := (select coalesce(string_agg(x ->> 'key' || ' ' || (x ->> 'state'), ', ' order by x ->> 'key'), '') from jsonb_array_elements(r) x);
  if got <> expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if;
  perform public.cloud_sync_alerts('sent', r); raise notice 'ok: %', what;
end $$;
select pg_temp.mail('no problem, no email', '');
select cloud_sync.alert_tick();
update cloud_sync.jobs set ok_at = now() - interval '1 hour', error = 'x' where name = 'qbt';
select cloud_sync.alert_tick(); select cloud_sync.alert_tick();
do $$ begin if (select json_agg(body)::text from public.alert_calls) <> '[{"name": "alert"}]' then raise exception 'starts: %', (select json_agg(body) from public.alert_calls); end if; end $$;
select pg_temp.mail('it starts', 'qbt new');
select pg_temp.mail('no repeat', '');
update cloud_sync.alerts set emailed_at = now() - interval '25 hours';
select pg_temp.mail('a day later', 'qbt still');
update cloud_sync.jobs set ok_at = now() where name = 'qbt';
select pg_temp.mail('over, but wait a little', '');
update cloud_sync.alerts set gone_at = now() - interval '16 minutes';
select pg_temp.mail('over', 'qbt fixed');
select pg_temp.mail('forgotten', '');
select pg_temp.mail('a failed GitHub run', 'github 5 new', '[{"key": "5", "what": "x"}]');
select pg_temp.mail('told once', '', '[{"key": "5", "what": "x"}]');
do $$ begin if has_function_privilege('anon', 'public.cloud_sync_alerts(text, jsonb)', 'execute') or has_function_privilege('authenticated', 'public.cloud_sync_alerts(text, jsonb)', 'execute') then raise exception 'open to the public'; end if; end $$;
