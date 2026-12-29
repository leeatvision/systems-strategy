-- Mondays used: 2026-12-28. Winter, so Denver is UTC-7.
create function pg_temp.at(t text) returns timestamptz language sql as $$ select (t || ' America/Denver')::timestamptz $$;
create function pg_temp.want(what text, t text, expected text) returns void language plpgsql as $$
declare got text := (select coalesce(string_agg(reason, ', ' order by reason), '') from cloud_sync.dtools_due(pg_temp.at(t)));
begin if got <> expected then raise exception '% (%): got [%], wanted [%]', what, t, got, expected; end if; raise notice 'ok: %', what; end $$;
insert into public.vis_dtc_jobs (kind, number, pulled_at) values ('Project', 'x', pg_temp.at('2026-12-28 05:59'));

select pg_temp.want('nothing on Sunday', '2026-12-27 02:40', '');
select pg_temp.want('nothing before 2:30', '2026-12-28 02:29', '');
select pg_temp.want('pull at 2:30', '2026-12-28 02:30', 'pull 2026-12-21');
insert into public.vis_dtc_runs (kind, status, period_start, started_at) values ('pull', 'ok', '2026-12-21', pg_temp.at('2026-12-27 10:52'));
select pg_temp.want('a Sunday pull of the same week does not count', '2026-12-28 02:30', 'pull 2026-12-21');
insert into public.vis_dtc_runs (kind, status, period_start, started_at) values ('pull', 'error', '2026-12-21', pg_temp.at('2026-12-28 02:31'));
select pg_temp.want('a failed pull is tried again', '2026-12-28 02:45', 'pull 2026-12-21');
insert into public.vis_dtc_runs (kind, status, period_start, started_at) values ('pull', 'warning', '2026-12-21', pg_temp.at('2026-12-28 02:46'));
select pg_temp.want('done once saved', '2026-12-28 02:50', '');
select pg_temp.want('no report by 6:00', '2026-12-28 06:00', 'missing report 1221-1227');
insert into public.vis_dtc_runs (kind, status, message) values ('watchdog', 'error', 'missing report 1221-1227');
select pg_temp.want('warned once', '2026-12-28 06:05', '');
insert into public.vis_dtc_runs (id, kind, status, finished_at, detail) overriding system value values (900, 'build', 'ok', pg_temp.at('2026-12-28 08:00'), '{"pid": "1221-1227"}');
select pg_temp.want('report to email', '2026-12-28 08:01', 'email 900');
insert into cloud_sync.dtools_starts values ('email 900', 1, pg_temp.at('2026-12-28 08:01'));
select pg_temp.want('not started twice', '2026-12-28 08:03', '');
select pg_temp.want('report email tried again after 3 minutes', '2026-12-28 08:04', 'email 900');
update cloud_sync.dtools_starts set tries = 4;
select pg_temp.want('after four tries, not so fast', '2026-12-28 08:15', '');
select pg_temp.want('but every 15 minutes', '2026-12-28 08:17', 'email 900');
update cloud_sync.dtools_starts set tries = 7;
select pg_temp.want('then every 2 hours', '2026-12-28 09:30', '');
update public.vis_dtc_runs set detail = detail || '{"emailed_at": "x"}' where id = 900;
select pg_temp.want('job list after 4 hours', '2026-12-28 10:00', 'jobs');
insert into cloud_sync.dtools_starts values ('jobs', 9, pg_temp.at('2026-12-28 10:00'));
select pg_temp.want('job list try not repeated for 4 hours', '2026-12-28 13:59', '');
select pg_temp.want('job list not at night', '2026-12-28 20:00', '');
insert into public.vis_dtc_apply_queue (id, pid, approval, sent_at) overriding system value values (7, '1221-1227', '{}', now());
select pg_temp.want('Send', '2026-12-28 13:00', 'apply 7');
insert into cloud_sync.dtools_starts values ('apply 7', 1, pg_temp.at('2026-12-28 13:00'));
select pg_temp.want('Send not started twice', '2026-12-28 13:14', '');
select pg_temp.want('Send tried again after 15 minutes', '2026-12-28 13:16', 'apply 7');
update public.vis_dtc_apply_queue set status = 'applying', claimed_at = pg_temp.at('2026-12-28 13:01');
select pg_temp.want('writing, leave it alone', '2026-12-28 13:20', '');
select pg_temp.want('stuck after 3 hours', '2026-12-28 16:02', 'jobs, stuck apply queue 7');
delete from public.vis_dtc_runs; truncate cloud_sync.dtools_starts;
select pg_temp.want('no pull by 3:30', '2026-12-28 03:30', 'missing pull 1221-1227, pull 2026-12-21');

-- the timer: does nothing while off, starts once when live, and never throws
update public.vis_dtc_apply_queue set status = 'queued'; delete from public.vis_dtc_jobs;
create table calls (body jsonb);
create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into public.calls values (body); select 1::bigint $$;
select cloud_sync.dtools_tick();
do $$ begin if exists (select 1 from calls) then raise exception 'started while off'; end if; end $$;
update cloud_sync.dtools set mode = 'live' where one;
select cloud_sync.dtools_tick(), cloud_sync.dtools_tick();
do $$ begin if (select count(*) from calls where body ->> 'jobs' = 'cycle') <> 1 then raise exception 'cycle starts: %', (select json_agg(body) from calls); end if; end $$;
alter table public.vis_dtc_jobs rename to gone;
select cloud_sync.dtools_tick();
do $$ begin if (select error from cloud_sync.dtools) is null then raise exception 'error not kept'; end if; end $$;
alter table public.gone rename to vis_dtc_jobs; update cloud_sync.dtools set mode = 'off', error = null where one;
