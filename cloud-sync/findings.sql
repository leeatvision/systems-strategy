-- What the nightly rechecks found, and van trackers that have gone quiet. alerts.sql emails these with the other problems. Run after dtools.sql, before alerts.sql.
-- Also passes on what record-checks.sql found in the night, so run that file first.
-- A finding stays until the next recheck comes back clean. A recheck that failed or never ran is the other alerts' job.
create function cloud_sync.findings(p_now timestamptz) returns table (key text, what text) language sql stable set search_path = '' as $$
  with cc as (select * from public.companycam_sync_runs where sync_name = 'companycam_customers_reconcile' and finished_at > p_now - interval '30 hours' order by started_at desc limit 1),
  lost as (   -- the recheck confirms every customer it finds. Customers no longer active in QuickBooks don't matter here.
    select count(*) as n, string_agg(m.name, ', ' order by m.name) as names from public.companycam_customers m, cc
     where m.active_in_qbo and m.created_at < cc.started_at and coalesce(m.last_verified_at, '-infinity') < cc.started_at - interval '1 minute'),
  q as (select distinct on (script_name) * from public.qbt_sync_runs where script_name in ('reconcile', 'onestep_recheck', 'freeze_packets') and ended_at > p_now - interval '30 hours'
         order by script_name, started_at desc),
  gps as (   -- points that had arrived over 5 minutes before the recheck. Newer ones weren't missed: the minute sync just hadn't reached them yet.
    select count(*) as n from q join public.onestep_points p on p.synced_at between q.started_at and q.ended_at and p.dt_server < q.started_at - interval '5 minutes'
     where q.script_name = 'onestep_recheck' and q.records_upserted > 0)
  select 'found_qbo', 'QuickBooks Online recheck: found and corrected ' || records_upserted || ' customer(s) the minute sync had missed.'
    from (select * from public.qbo_sync_runs where sync_name = 'qbo_customers_reconcile' and outcome = 'success' and finished_at > p_now - interval '30 hours' order by started_at desc limit 1) r
   where records_upserted > 0
  union all
  select 'found_companycam', 'CompanyCam recheck: ' || concat_ws(' ',
      case when lost.n > 0 then lost.n || ' active customer(s) could not be confirmed in CompanyCam, and may have been deleted there: ' || left(lost.names, 200) || '.' end,
      case when cc.records_created > 0 then cc.records_created || ' missing customer(s) created.' end,
      case when cc.records_patched > 0 then cc.records_patched || ' customer(s) no longer matched QuickBooks and were corrected.' end,
      case when cc.records_failed > 0 then cc.records_failed || ' change(s) failed.' end,
      case when cc.records_mismatched > 0 then cc.records_mismatched || ' change(s) did not stick.' end,
      case when cc.records_frozen > 0 then cc.records_frozen || ' customer(s) keep changing back, so they are left alone until a person looks.' end,
      case when cc.circuit_breaker_tripped then 'Far more changes than normal were needed, so it stopped without making them.' end)
    from cc, lost where lost.n > 0 or cc.records_created + cc.records_patched + cc.records_failed + cc.records_mismatched + cc.records_frozen > 0 or cc.circuit_breaker_tripped
  union all
  select 'found_timesheets', 'QuickBooks Time recheck: ' || count(*) || ' timesheet(s) are in our records, but QuickBooks Time no longer returns them and has no record of deleting them. Days: '
      || left(string_agg(distinct d.work_date::text, ', '), 200) || '.'
    from public.qbt_discrepancies d where d.status = 'open' and d.kind = 'timesheet_missing_no_deletion_record' having count(*) > 0
  union all
  select 'found_' || script_name, case script_name when 'reconcile' then 'QuickBooks Time recheck' when 'freeze_packets' then 'Daily records' else 'OneStep recheck' end || ': '
      || case when script_name = 'onestep_recheck' and gps.n > 0 then 'found and added ' || gps.n || ' van GPS point(s) the minute sync had missed.'
              else 'finished with a warning. ' || left(details ->> 'warnings', 300) end
    from q, gps where (script_name = 'onestep_recheck' and gps.n > 0) or jsonb_array_length(coalesce(details -> 'warnings', '[]')) > 0
  union all   -- a tracker reports about every 30 minutes, even parked. Measured against the last good sync, so a sync that stopped doesn't blame the vans.
  select 'van ' || d.device_id, 'Van tracker (' || d.display_name || '): no GPS since ' || to_char(d.last_point_at at time zone 'America/Denver', 'FMMM/FMDD FMHH12:MI AM')
      || '. The van may be parked without a signal, or the tracker may be unplugged or without power.'
    from (select device_id, display_name, active_state, tracking, last_point_at, (select ok_at from cloud_sync.jobs where name = 'onestep' and mode = 'live') as synced from public.onestep_devices
          union all
          select device_id, display_name, active_state, tracking, last_point_at, (select last_ok_at from public.vis_sync_state where script_name = 'vis_onestep_pull.py') from public.vis_onestep_devices) d
   where d.active_state = 'active' and d.tracking = 'tracked' and d.last_point_at < d.synced - interval '24 hours'
     and d.device_id not in (select device_id from cloud_sync.vans_ignored)
  union all
  select f.key, f.what from cloud_sync.record_findings f
  union all
  select 'record_check', 'Nightly record checks: ' || coalesce('they stopped with an error. ' || left(l.error, 200), 'they have not run for over a day.')
    from (select error, ran_at from cloud_sync.record_log order by id desc limit 1) l where l.error is not null or l.ran_at < p_now - interval '30 hours'
$$;
revoke all on function cloud_sync.findings(timestamptz) from public;
