-- The nightly record checks and the timecard check, on made-up records. 2026-12-29 is a Tuesday.
create or replace function pg_temp.at(t text) returns timestamptz language sql as $$ select (t || ' America/Denver')::timestamptz $$;
truncate public.companycam_sync_runs, public.companycam_customers, public.qbt_sync_runs, public.qbo_customers, public.qbo_sync_state, public.onestep_devices, public.onestep_points, public.qbt_timesheets, public.qbt_jobcode_tree,
  public.qbt_roster, public.qbt_users, public.qbt_discrepancies, public.qbt_daily_packet, public.vis_onestep_devices, cloud_sync.vans_ignored, cloud_sync.alerts;
create function pg_temp.rec(what text, expected text, part text default '', t text default '2026-12-29 04:50') returns void language plpgsql as $$
declare got text; said text; begin
  select coalesce(string_agg(replace(key, 'found_rec_', ''), ', ' order by key), ''), string_agg(r.what, ' | ') into got, said from cloud_sync.record_checks(pg_temp.at(t)) r;
  if got <> expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if;
  if part <> '' and coalesce(said, '') not like '%' || part || '%' then raise exception '%: says [%], wanted [%]', what, said, part; end if;
  raise notice 'ok: %', what; end $$;

insert into public.qbo_customers (qbo_id, sync_token, display_name, fully_qualified_name, active, level, parent_qbo_id, qbo_last_updated_at, synced_to_supabase_at, qbo_full_payload)
  select x.id, '0', x.n, coalesce(x.p || ':', '') || x.n, true, case when x.p is null then 0 else 1 end, x.p, pg_temp.at('2026-12-20 08:00'), pg_temp.at('2026-12-20 08:01'), '{}'
    from (values ('1', 'Acme', null), ('2', 'Smith  House', '1'), ('3', 'Bolt', null)) x (id, n, p);
insert into public.qbo_sync_state (sync_name, watermark) values ('qbo_customers', pg_temp.at('2026-12-20 08:00'));
insert into public.companycam_customers (qbo_id, companycam_id, name, active_in_qbo, last_pushed, last_pushed_at, email) values
  ('1', '11', 'Acme', true, '{}', pg_temp.at('2026-12-20 08:02'), 'a@b.co'), ('2', '12', 'Smith House / Acme', true, '{}', pg_temp.at('2026-12-20 08:02'), null), ('3', '13', 'Bolt', true, '{}', pg_temp.at('2026-12-20 08:02'), null);
insert into public.qbt_jobcode_tree (jobcode_id, parent_id, name, full_name, jobcode_type, active, has_children, raw) values
  (1, 0, 'Acme', 'Acme', 'regular', true, false, '{}'), (2, 1, 'Smith', 'Acme=>Smith', 'regular', true, false, '{}'), (3, 0, 'Vacation', 'Vacation', 'pto', true, false, '{}'), (4, 0, 'Old', 'Old', 'regular', false, false, '{}');
insert into public.qbt_users (user_id, display_name, active, raw) values (1, 'Ann', true, '{}'), (2, 'Bob', true, '{}'), (3, 'Gone', false, '{}'), (4, 'Office', true, '{}');
insert into public.qbt_roster (user_id, display_name, in_scope, location_truth, van_asset_name) values (1, 'Ann', true, 'van', 'Van A'), (2, 'Bob', true, 'phone', null), (3, 'Gone', false, 'phone', null);
insert into public.qbt_timesheets (timesheet_id, user_id, display_name, jobcode_id, work_date, start_at, end_at, start_raw, end_raw, timesheet_type, is_deleted, raw, synced_at)
  select 100 + d * 10 + u, u, case u when 1 then 'Ann' else 'Bob' end, 2, date '2026-12-26' + d, pg_temp.at(date '2026-12-26' + d || ' 07:00'), pg_temp.at(date '2026-12-26' + d || ' 15:00'),
         date '2026-12-26' + d || 'T07:00:00-07:00', date '2026-12-26' + d || 'T15:00:00-07:00', 'regular', false, '{}', pg_temp.at('2026-12-28 16:00') from generate_series(1, 2) d, generate_series(1, 2) u;
insert into public.qbt_timesheets (timesheet_id, user_id, display_name, jobcode_id, work_date, start_raw, end_raw, timesheet_type, is_deleted, raw, synced_at) values (90, 2, 'Bob', 3, '2026-12-24', '', '', 'manual', false, '{}', pg_temp.at('2026-12-24 16:00'));
insert into public.qbt_daily_packet select u, 'x', date '2026-12-24' + d, 1, pg_temp.at('2026-12-29 02:01'), false, '[]', '[]', '[]', 0, '{}', '{}' from generate_series(0, 4) d, generate_series(1, 2) u;
insert into public.onestep_devices (device_id, display_name, active_state, tracking, last_point_at) values ('a', 'Van A', 'active', 'tracked', pg_temp.at('2026-12-29 04:40')), ('x', 'Other', 'active', 'excluded', null);
insert into public.onestep_device_assignments values ('a', 1, pg_temp.at('2026-12-01 00:00'), null);
insert into public.onestep_points (device_point_id, device_id, dt_tracker) values ('p1', 'a', pg_temp.at('2026-12-27 09:00')), ('p2', 'a', pg_temp.at('2026-12-28 09:00'));
insert into public.vis_onestep_devices (device_id, display_name, active_state, tracking) values ('v', 'VIS van', 'active', 'tracked');
insert into public.vis_onestep_device_assignments values ('v', 50, pg_temp.at('2026-12-01 00:00'), null);
insert into public.vis_onestep_points values ('v', pg_temp.at('2026-12-28 09:00'));
insert into public.vis_roster values (50, 'Vic'); insert into public.vis_qbt_users values (50, 'Vic', true);
insert into public.vis_sync_runs (script_name, started_at, status, details) values ('vis_onestep_pull.py', pg_temp.at('2026-12-29 01:15'), 'ok', '{"warnings": []}');
select pg_temp.rec('all clean', '');

-- each one is broken, told, and put back
create function pg_temp.broken(chk text, sql text, part text default '') returns void language plpgsql as $$
begin begin execute sql; perform pg_temp.rec(chk, chk, part); raise exception 'undo'; exception when others then if sqlerrm <> 'undo' then raise; end if; end; end $$;
select pg_temp.broken('qbo_parent', $$update public.qbo_customers set level = 0 where qbo_id = '2'$$, 'Smith');
select pg_temp.broken('qbo_missing', $$update public.qbo_customers set sync_token = null where qbo_id = '3'$$, 'QuickBooks Online customers: a name or another required detail is missing: Bolt.');
select pg_temp.broken('qbo_double', $$update public.qbo_customers set fully_qualified_name = 'Acme' where qbo_id = '3'$$, 'more than one customer: Acme.');
select pg_temp.broken('qbo_old', $$update public.qbo_sync_state set watermark = watermark - interval '2 hours'$$);
select pg_temp.broken('qbo_touched', $$update public.qbo_customers set modified_in_supabase_at = now() where qbo_id = '3'$$);
select pg_temp.broken('cc_unlinked', $$delete from public.companycam_customers where qbo_id = '3'$$, 'not in CompanyCam: Bolt.');
select pg_temp.broken('cc_orphan', $$update public.qbo_customers set active = false where qbo_id = '3'$$);
select pg_temp.broken('cc_name', $$update public.companycam_customers set name = 'Bolts' where qbo_id = '3'$$);
select pg_temp.broken('cc_late', $$update public.companycam_customers set last_pushed_at = null where qbo_id = '3'$$);
select pg_temp.broken('cc_missing', $$update public.companycam_customers set email = 'nope' where qbo_id = '1'$$);
select pg_temp.broken('cc_double', $$update public.qbo_customers set display_name = 'ACME' where qbo_id = '3'; update public.companycam_customers set name = 'ACME' where qbo_id = '3'$$);
select pg_temp.broken('cc_frozen', $$update public.companycam_customers set repair_frozen_at = now() where qbo_id = '3'$$);
select pg_temp.broken('cc_wrong', $$insert into public.companycam_sync_runs (sync_name, started_at, outcome, records_mismatched) values ('companycam_customers', pg_temp.at('2026-12-28 12:00'), 'partial', 1)$$);
select pg_temp.broken('jc_name', $$insert into public.qbt_jobcode_tree (jobcode_id, parent_id, name, jobcode_type, active, has_children, raw) values (9, 0, 'Half', 'regular', true, false, '{}')$$);
select pg_temp.broken('jc_double', $$update public.qbt_jobcode_tree set full_name = 'Acme' where jobcode_id = 2$$);
select pg_temp.broken('jc_parent', $$update public.qbt_jobcode_tree set parent_id = 4 where jobcode_id = 2$$);
select pg_temp.broken('jc_gone', $$update public.qbt_jobcode_tree set missing_since = pg_temp.at('2026-12-29 02:45') where jobcode_id = 4$$);
select pg_temp.broken('jc_closed', $$update public.qbt_timesheets set jobcode_id = 4 where timesheet_id = 111$$, 'Timesheets: time is on a closed or unknown job code: Ann 12/27 on Old.');
select pg_temp.broken('ts_time', $$update public.qbt_timesheets set start_raw = '2026-12-27T07:00:00' where timesheet_id = 111$$, 'Ann 12/27');
select pg_temp.broken('ts_time', $$update public.qbt_timesheets set end_raw = '2026-12-27T15:00:00-06:00' where timesheet_id = 111$$);
select pg_temp.broken('ts_record', $$delete from public.qbt_daily_packet where user_id = 2 and work_date = '2026-12-28'$$, 'Bob 12/28');
select pg_temp.broken('ts_open', $$insert into public.qbt_discrepancies (discrepancy_id, kind, status) values (1, 'other', 'open')$$);
select pg_temp.broken('rv_failed', $$insert into public.qbt_delete_backup values ('app_1', 1, 1, 'Ann', '2026-12-27', pg_temp.at('2026-12-28 12:00'), 'failed')$$);
select pg_temp.broken('rv_empty', $$insert into public.qbt_delete_backup values ('app_1', 1, 1, 'Ann', '2026-12-20', pg_temp.at('2026-12-28 12:00'), 'deleted')$$, 'Ann 12/20');
select pg_temp.broken('rv_unsaved', $$insert into public.qbt_timesheets (timesheet_id, user_id, work_date, is_deleted, deleted_detected_at, raw) select 1000 + n, 1, '2026-12-22', true, pg_temp.at('2026-12-28 12:00'), '{}' from generate_series(1, 10) n$$);
select pg_temp.broken('us_roster', $$update public.qbt_timesheets set user_id = 4 where timesheet_id = 90$$, 'Office');
select pg_temp.broken('us_setup', $$update public.qbt_users set active = true where user_id = 3$$, 'Gone');
select pg_temp.broken('van_driver', $$update public.onestep_device_assignments set ends_at = pg_temp.at('2026-12-28 08:00'); insert into public.onestep_device_assignments values ('q', 1, pg_temp.at('2027-01-01 08:00'), null)$$, 'Who drives it, and since when? Van A (VES, since 12/28 9:00 AM).');
select pg_temp.broken('van_new', $$update public.vis_onestep_devices set tracking_note = 'New device first seen by x'$$);
select pg_temp.broken('van_silent', $$delete from public.onestep_points where device_point_id = 'p2'$$, 'Van A (Ann)');
select pg_temp.broken('van_excluded', $$insert into public.onestep_points (device_point_id, device_id, dt_tracker) values ('p3', 'x', pg_temp.at('2026-12-28 09:00'))$$);
select pg_temp.broken('van_old', $$insert into public.vis_onestep_points values ('v', pg_temp.at('2026-11-27 09:00'))$$);
select pg_temp.broken('vis_user', $$insert into public.vis_qbt_users values (51, 'New', true)$$);
select pg_temp.broken('vis_off', $$insert into public.vis_qbt_timeoff_all_mtn values (1, 50, 'Vic', '2026-12-10', 'Old PTO', false)$$);
select pg_temp.broken('vis_warning', $$update public.vis_sync_runs
  set details = jsonb_build_object('warnings', jsonb_build_array(
    'Tracked van RENAMED in OneStep: device example-tracker-123456789 ''Previous Driver - 2013 NV2500'' -> ''Next Driver - 2013 NV2500''. The van may have a new driver; Lee checks the assignment.'))$$,
  'The van may have a new driver; Lee checks the assignment.');
select pg_temp.broken('shrank', $$insert into cloud_sync.record_log (ran_at, counts) values (pg_temp.at('2026-12-28 04:50'), cloud_sync.record_counts() || '{"time-off codes": 2}')$$, 'time-off codes: 2 down to 1');

-- known ones are left out; more than 8 are counted, not listed
insert into cloud_sync.record_known values ('qbo_missing', '3', 'fine');
do $$ begin update public.qbo_customers set sync_token = null where qbo_id = '3'; perform pg_temp.rec('known', ''); update public.qbo_customers set sync_token = '0' where qbo_id = '3'; end $$;
select pg_temp.broken('jc_name', $$insert into public.qbt_jobcode_tree (jobcode_id, parent_id, name, jobcode_type, active, has_children, raw) select 20 + n, 0, 'H' || n, 'regular', true, false, '{}' from generate_series(1, 9) n$$, ' and 1 more.');

-- the nightly run keeps findings for the emails, clears them, and reports its own failure without losing them
update public.qbo_customers set modified_in_supabase_at = now() where qbo_id = '3';
select cloud_sync.run_record_checks();
do $$ begin if (select string_agg(key, ',') from cloud_sync.findings(now()) where key = 'found_rec_qbo_touched') is null then raise exception 'not handed to the emails: %', (select string_agg(error, ',') from cloud_sync.record_log); end if; end $$;
do $$ begin
  alter table public.vis_roster rename to vis_roster_x; perform cloud_sync.run_record_checks(); alter table public.vis_roster_x rename to vis_roster;
  if not exists (select 1 from cloud_sync.findings(now()) where key = 'record_check' and what like '%stopped with an error%') then raise exception 'its failure is not told'; end if;
  if not exists (select 1 from cloud_sync.record_findings where key = 'found_rec_qbo_touched') then raise exception 'findings lost'; end if;
  update public.qbo_customers set modified_in_supabase_at = null where qbo_id = '3'; perform cloud_sync.run_record_checks();
  if exists (select 1 from cloud_sync.record_findings where key = 'found_rec_qbo_touched') or exists (select 1 from cloud_sync.findings(now()) where key = 'record_check') then raise exception 'not cleared'; end if;
  if not exists (select 1 from cloud_sync.findings(now() + interval '31 hours') where key = 'record_check') then raise exception 'a missed night'; end if; end $$;

-- the timecard check uses today's date, so its week is the one that ended yesterday
create function pg_temp.d(n int) returns date language sql as $$ select (now() at time zone 'America/Denver')::date - n $$;
create function pg_temp.mt(d date, t time) returns timestamptz language sql as $$ select (d + t) at time zone 'America/Denver' $$;
truncate public.qbt_timesheets, public.qbt_daily_packet, public.onestep_points, public.qbt_delete_backup, public.qbt_discrepancies, public.qbt_sync_runs;
update cloud_sync.jobs set mode = 'live', ok_at = now() where name = 'qbt';
insert into public.qbt_sync_runs (script_name, run_type, started_at, ended_at, status) select s, 'x', now() - interval '1 minute', now(), 'ok' from unnest(array['reconcile', 'onestep_recheck', 'freeze_packets']) s;
insert into public.qbt_timesheets (timesheet_id, user_id, display_name, jobcode_id, work_date, timesheet_type, is_deleted, raw) values (1, 1, 'Ann', 2, pg_temp.d(1), 'regular', false, '{}'), (2, 2, 'Bob', 2, pg_temp.d(2), 'regular', false, '{}'), (3, 2, 'Bob', 3, pg_temp.d(3), 'manual', false, '{}');
insert into public.qbt_daily_packet values (1, 'Ann', pg_temp.d(1), 1, now(), false, '[]', '[]', '[]', 0, '{}', '{}'), (2, 'Bob', pg_temp.d(2), 1, now(), false, '[]', '[]', '[]', 0, '{}', '{}');
insert into public.onestep_points (device_point_id, device_id, dt_tracker) values ('t1', 'a', pg_temp.mt(pg_temp.d(1), '09:00'));
update public.onestep_device_assignments set starts_at = now() - interval '90 days' where true;
create function pg_temp.tc(what text, sql text, expected text, a int default 3, b int default 1) returns void language plpgsql as $$
declare got text; begin begin execute sql; select string_agg(verdict || coalesce(' ' || employee, ''), ', ') into got from public.timecard_data_check(pg_temp.d(a), pg_temp.d(b)); raise exception 'undo'; exception when others then if sqlerrm <> 'undo' then raise; end if; end;
  if got is distinct from expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if; raise notice 'ok: %', what; end $$;
select pg_temp.tc('clear, and time off is not a worked day', 'select 1', 'CLEAR, NOTE');
select pg_temp.tc('sync stopped', $$update cloud_sync.jobs set ok_at = now() - interval '20 minutes' where name = 'qbt'$$, 'STOP, STOP, NOTE');
select pg_temp.tc('recheck failed', $$update public.qbt_sync_runs set status = 'error' where script_name = 'reconcile'$$, 'STOP, STOP, NOTE');
select pg_temp.tc('today is included', 'select 1', 'STOP, STOP', 1, 0);
select pg_temp.tc('too old', 'select 1', 'STOP, STOP, NOTE', 22, 22);
select pg_temp.tc('backwards', 'select 1', 'STOP', 1, 3);
select pg_temp.tc('no daily record', 'delete from public.qbt_daily_packet where user_id = 2', 'STOP, STOP Bob, NOTE');
select pg_temp.tc('saved too early', $$update public.qbt_daily_packet set frozen_at = pg_temp.mt(work_date, '02:00') where user_id = 2$$, 'STOP, STOP Bob, NOTE');
select pg_temp.tc('open mismatch', $$insert into public.qbt_discrepancies (discrepancy_id, kind, status, user_id, work_date) values (1, 'x', 'open', 1, pg_temp.d(1))$$, 'STOP, STOP Ann, NOTE');
select pg_temp.tc('open mismatch in another week', $$insert into public.qbt_discrepancies (discrepancy_id, kind, status, user_id, work_date) values (1, 'x', 'open', 1, pg_temp.d(9))$$, 'CLEAR, NOTE');
select pg_temp.tc('half-finished review', $$insert into public.qbt_delete_backup values ('app', 1, 1, 'Ann', pg_temp.d(1), now(), 'failed')$$, 'STOP, STOP Ann, NOTE');
select pg_temp.tc('van sent nothing', 'delete from public.onestep_points where true', 'CLEAR, VAN Ann, NOTE');
select pg_temp.tc('no van assigned', 'delete from public.onestep_device_assignments where true', 'CLEAR, VAN Ann, NOTE');
select pg_temp.tc('van left out on purpose', $$insert into cloud_sync.vans_ignored values ('a', 'shop')$$, 'CLEAR, NOTE, NOTE Ann');
do $$ begin if has_function_privilege('anon', 'public.timecard_data_check(date, date)', 'execute') or has_function_privilege('authenticated', 'public.timecard_data_check(date, date)', 'execute') then raise exception 'open to the web'; end if; end $$;
