truncate public.qbt_gps_days, public.qbt_daily_packet, public.qbt_sync_runs, cloud_sync.purge_log;
create temp table t as select (now() at time zone 'America/Denver')::date as today;
insert into public.qbt_gps_days (user_id, work_date, points) select 1, today - n, '[{"a":1}]' from t, generate_series(0, 40) n;
insert into public.qbt_daily_packet (user_id, display_name, work_date, packet_version, frozen_at, is_time_off, timesheets, schedule_events, gps_points, gps_point_count, evidence, open_discrepancy_ids)
  select 1, 'x', today - n, v, now(), false, '[{"id":5}]', '[]', case when v = 3 then '[]' else '[{"a":1}]' end::jsonb, 1, '{"k":1}', '{}' from t, generate_series(0, 40) n, generate_series(1, 3) v;
insert into public.spireon_location_days select 1, today - n, '[]' from t, generate_series(28, 31) n;
insert into public.spireon_stop_days select 1, today - n, '[]' from t, generate_series(28, 31) n;
insert into public.qbt_sync_runs (script_name, run_type, started_at, status) select 'x', 'x', (today - n)::timestamp at time zone 'America/Denver' + h * interval '1 hour', 'ok' from t, generate_series(0, 100) n, (values (0), (23.5)) v(h);
create function pg_temp.is(what text, got text, expected text) returns void language plpgsql as $$
begin if got is distinct from expected then raise exception '%: got [%], wanted [%]', what, got, expected; end if; raise notice 'ok: %', what; end $$;
select pg_temp.is('preview', (select string_agg(what || ' ' || rows_, ', ' order by what) from cloud_sync.purge_preview()), 'daily_record_points 22, phone_gps 11, spireon_points 2, spireon_stops 2, sync_log 22');
select cloud_sync.purge();
select pg_temp.is('30 days of phone GPS stay', (select count(*) || ' ' || (max(today) - min(work_date)) from public.qbt_gps_days, t), '30 29');
select pg_temp.is('daily records all stay, only old points go', (select count(*) || ' ' || count(*) filter (where gps_points = '[]' and work_date >= today - 29) || ' ' || count(*) filter (where gps_points <> '[]' and work_date < today - 29) || ' ' || count(*) filter (where gps_point_count = 1 and timesheets = '[{"id":5}]' and evidence = '{"k":1}') from public.qbt_daily_packet, t), '123 30 0 123');
select pg_temp.is('90 days of log stay', (select count(*)::text from public.qbt_sync_runs), '180');
select pg_temp.is('van files', (select count(*)::text from public.spireon_location_days) || (select count(*) from public.spireon_stop_days), '22');
select cloud_sync.purge();
select pg_temp.is('a second run finds nothing', (select string_agg(rows_::text, '' order by id) from cloud_sync.purge_log where id > 5), '00000');
select pg_temp.is('no alert', (select string_agg(key, ',') from cloud_sync.problems(now(), now()) where key = 'purge'), null);
-- too much to delete: nothing goes, not even the parts that came first
insert into public.qbt_gps_days (user_id, work_date, points) select 2, today - 60, '[]' from t;
insert into public.qbt_sync_runs (script_name, run_type, started_at, status) select 'x', 'x', now() - interval '200 days', 'ok' from generate_series(1, 10001);
select cloud_sync.purge();
select pg_temp.is('safety limit', (select count(*)::text from public.qbt_gps_days where user_id = 2) || ' ' || (select error from cloud_sync.purge_log order by id desc limit 1), '1 sync_log: 10001 rows is over the safety limit of 10,000');
select pg_temp.is('alert', (select string_agg(key, ',') from cloud_sync.problems(now(), now()) where key = 'purge'), 'purge');
