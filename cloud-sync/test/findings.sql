-- Findings of the rechecks, quiet van trackers, and the weekly recheck's timing. 2026-12-29 is a Tuesday.
create function pg_temp.at(t text) returns timestamptz language sql as $$ select (t || ' America/Denver')::timestamptz $$;
create function pg_temp.want(what text, expected text, t text default '2026-12-29 10:00') returns void language plpgsql as $$
declare got text := (select coalesce(string_agg(key, ', ' order by key), '') from cloud_sync.findings(pg_temp.at(t)));
begin if got <> expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if; raise notice 'ok: %', what; end $$;
create function pg_temp.says(what text, part text) returns void language plpgsql as $$
declare got text := (select string_agg(f.what, ' | ') from cloud_sync.findings(pg_temp.at('2026-12-29 10:00')) f);
begin if got is null or got not like '%' || part || '%' then raise exception '%: got [%], wanted [%]', what, got, part; end if; raise notice 'ok: %', what; end $$;
truncate public.companycam_sync_runs, public.companycam_customers, public.qbt_sync_runs, public.qbo_sync_runs, public.onestep_devices;
select pg_temp.want('nothing there', '');

insert into public.companycam_customers (qbo_id, companycam_id, name, active_in_qbo, last_verified_at, created_at) values
  ('1', '1', 'Fine', true, pg_temp.at('2026-12-29 01:06'), pg_temp.at('2026-09-01 08:00')), ('2', '2', 'Old test', false, pg_temp.at('2026-10-22 08:00'), pg_temp.at('2026-09-01 08:00')),
  ('3', '3', 'Added since', true, null, pg_temp.at('2026-12-29 08:00'));
insert into public.companycam_sync_runs (sync_name, started_at, finished_at, outcome, error_detail) values ('companycam_customers_reconcile', pg_temp.at('2026-12-29 01:05'), pg_temp.at('2026-12-29 01:07'), 'partial', 'vanished=1');
insert into public.qbo_sync_runs (sync_name, started_at, finished_at, outcome, records_upserted) values ('qbo_customers_reconcile', pg_temp.at('2026-12-29 01:00'), pg_temp.at('2026-12-29 01:01'), 'success', 0);
insert into public.qbt_sync_runs (script_name, run_type, started_at, ended_at, status, details) select s, 'x', pg_temp.at('2026-12-29 02:01'), pg_temp.at('2026-12-29 02:02'), 'ok', '{"warnings": []}' from unnest(array['reconcile', 'onestep_recheck', 'freeze_packets']) s;
select pg_temp.want('a clean night; a deleted customer that is no longer active does not count', '');
update public.companycam_customers set last_verified_at = pg_temp.at('2026-12-28 01:06') where qbo_id = '1';
select pg_temp.want('an active customer is gone from CompanyCam', 'found_companycam');
select pg_temp.says('it is named', '1 active customer(s) could not be confirmed in CompanyCam, and may have been deleted there: Fine.');
update public.companycam_customers set last_verified_at = pg_temp.at('2026-12-29 01:06') where qbo_id = '1';
update public.companycam_sync_runs set records_patched = 2, records_frozen = 1 where true;
select pg_temp.says('corrections and frozen ones', 'CompanyCam recheck: 2 customer(s) no longer matched QuickBooks and were corrected. 1 customer(s) keep changing back');
insert into public.companycam_sync_runs (sync_name, started_at, finished_at, outcome) values ('companycam_customers_reconcile', pg_temp.at('2026-12-29 09:00'), null, 'partial');
select pg_temp.want('a check still running is not judged', 'found_companycam');
delete from public.companycam_sync_runs where true;
update public.qbo_sync_runs set records_upserted = 4 where true;
select pg_temp.want('QuickBooks Online', 'found_qbo');
select pg_temp.want('old news after a day and a half', '', '2026-12-30 13:00');
delete from public.qbo_sync_runs where true;
update public.qbt_sync_runs set records_upserted = 600 where script_name = 'reconcile';
select pg_temp.want('the QuickBooks Time recheck always saves its rows again', '');
update public.qbt_sync_runs set records_upserted = 1 where script_name = 'onestep_recheck';
insert into public.onestep_points (device_point_id, device_id, dt_tracker, dt_server, lat, lng, synced_at) values ('new', 'a', pg_temp.at('2026-12-29 02:00'), pg_temp.at('2026-12-29 02:00:55'), 1, 1, pg_temp.at('2026-12-29 02:01:20'));
select pg_temp.want('a point that arrived seconds before the recheck was not missed', '');
insert into public.onestep_points (device_point_id, device_id, dt_tracker, dt_server, lat, lng, synced_at) values ('old', 'a', pg_temp.at('2026-12-28 14:00'), pg_temp.at('2026-12-28 14:01'), 1, 1, pg_temp.at('2026-12-29 02:01:20'));
select pg_temp.want('missed van points', 'found_onestep_recheck');
select pg_temp.says('only the missed one counts', 'found and added 1 van GPS');
update public.qbt_sync_runs set records_upserted = 0, details = '{"warnings": ["odd"]}' where script_name <> 'reconcile';
select pg_temp.want('warnings', 'found_freeze_packets, found_onestep_recheck');
delete from public.qbt_sync_runs where true;
insert into public.qbt_discrepancies values ('timesheet_missing_no_deletion_record', '2026-12-01', 5, 'open'), ('timesheet_missing_no_deletion_record', '2026-12-02', 6, 'resolved');
select pg_temp.says('a timesheet that vanished', '1 timesheet(s) are in our records, but QuickBooks Time no longer returns them and has no record of deleting them. Days: 2026-12-01.');
truncate public.qbt_discrepancies;

update cloud_sync.jobs set mode = 'live', ok_at = pg_temp.at('2026-12-29 09:59') where name = 'onestep';
insert into public.onestep_devices (device_id, display_name, active_state, tracking, last_point_at) values
  ('a', 'Van A', 'active', 'tracked', pg_temp.at('2026-12-28 10:30')), ('b', 'Van B', 'active', 'tracked', pg_temp.at('2026-12-23 13:13')),
  ('c', 'Truck C', 'active', 'excluded', pg_temp.at('2026-12-01 10:00')), ('d', 'Spare', 'inactive', 'tracked', pg_temp.at('2026-12-01 10:00'));
select pg_temp.want('only the tracked van that is quiet for a day', 'van b');
insert into cloud_sync.vans_ignored (device_id, why) values ('b', 'in the shop');
select pg_temp.want('ignored on purpose', '');
delete from cloud_sync.vans_ignored where true;
select pg_temp.says('since when', 'Van tracker (Van B): no GPS since 12/23 1:13 PM.');
update cloud_sync.jobs set ok_at = pg_temp.at('2026-12-23 13:20') where name = 'onestep';
select pg_temp.want('a stopped sync does not blame the vans', '');
insert into public.vis_onestep_devices values ('v', 'VIS van', 'active', 'tracked', pg_temp.at('2026-12-28 00:50')), ('w', 'VIS quiet', 'active', 'tracked', pg_temp.at('2026-12-27 20:00'));
insert into public.vis_sync_state values ('vis_onestep_pull.py', pg_temp.at('2026-12-29 00:45'));
select pg_temp.want('VIS vans, read once a night', 'van w');

-- a quiet van is repeated weekly, everything else daily
delete from cloud_sync.alerts where true;
insert into cloud_sync.alerts (key, what, first_seen, emailed_at) values ('van w', 'x', now(), now() - interval '2 days'), ('found_qbo', 'x', now(), now() - interval '2 days');
do $$ begin if (select string_agg(key, ',' order by key) from cloud_sync.alerts_due()) <> 'found_qbo' then raise exception 'repeats: %', (select string_agg(key, ',') from cloud_sync.alerts_due()); end if; end $$;
update cloud_sync.alerts set emailed_at = now() - interval '8 days' where true;
do $$ begin if (select count(*) from cloud_sync.alerts_due()) <> 2 then raise exception 'weekly repeat missing'; end if; end $$;

-- the weekly recheck starts on Sundays only (2026-12-27 is one), and a missed one is noticed
create function pg_temp.missed(what text, t text, expected boolean) returns void language plpgsql as $$
begin if exists (select 1 from cloud_sync.problems(pg_temp.at(t), pg_temp.at(t)) where key = 'nightly_deep') <> expected then raise exception '% (%)', what, t; end if; raise notice 'ok: %', what; end $$;
update cloud_sync.nightly set on_ = (name = 'deep'), started_at = pg_temp.at('2026-12-27 03:00'), tried_at = pg_temp.at('2026-12-27 03:00') where true;
select pg_temp.missed('ran on Sunday', '2026-12-29 10:00', false);
select pg_temp.missed('Saturday, next one not due yet', '2027-01-02 10:00', false);
select pg_temp.missed('Sunday, still inside its hour', '2027-01-03 03:50', false);
select pg_temp.missed('Sunday, missed', '2027-01-03 04:10', true);
select pg_temp.missed('Wednesday, still missed', '2027-01-06 10:00', true);
do $$ declare d int := extract(dow from now() at time zone 'America/Denver'); begin
  update cloud_sync.nightly set started_at = null, tried_at = null, run_at = (now() at time zone 'America/Denver')::time - interval '1 minute', dow = d where name = 'deep';
  if (now() at time zone 'America/Denver')::time > '00:02' then
    if not (select cloud_sync.nightly_due(n) from cloud_sync.nightly n where name = 'deep') then raise exception 'its day'; end if;
    update cloud_sync.nightly set dow = (d + 1) % 7 where name = 'deep';
    if (select cloud_sync.nightly_due(n) from cloud_sync.nightly n where name = 'deep') then raise exception 'not its day'; end if;
    update cloud_sync.nightly set dow = null where name = 'deep';
    if not (select cloud_sync.nightly_due(n) from cloud_sync.nightly n where name = 'deep') then raise exception 'every day'; end if;
  end if;
end $$;
