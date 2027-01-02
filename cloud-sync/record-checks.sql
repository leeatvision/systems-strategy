-- Once a night: checks on the records themselves (doubles, missing names, bad job codes, times, vans and drivers). They only read.
-- What they find is kept until the next night's check, and findings.sql hands it to the alert emails. Run after dtools.sql, before findings.sql.
-- Also here: timecard_data_check(), which the weekly timecard review reads before it starts.
create table cloud_sync.vans_ignored (device_id text primary key, why text not null, added timestamptz not null default now());   -- quiet on purpose, such as a van in a repair shop
alter table cloud_sync.vans_ignored enable row level security;
create table cloud_sync.record_findings (key text primary key, what text not null, found_at timestamptz not null default now());
create table cloud_sync.record_log (id bigint generated always as identity primary key, ran_at timestamptz not null default clock_timestamp(), counts jsonb, found int, error text);
create table cloud_sync.record_known (chk text not null, id text not null, why text not null, added timestamptz not null default now(), primary key (chk, id));   -- looked at and fine, so not told again
alter table cloud_sync.record_findings enable row level security;
alter table cloud_sync.record_log enable row level security;
alter table cloud_sync.record_known enable row level security;

create function cloud_sync.record_counts() returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('QuickBooks Online customers', (select count(*) from public.qbo_customers), 'CompanyCam customers', (select count(*) from public.companycam_customers),
    'job codes people can clock in to', (select count(*) from public.qbt_jobcode_names),
    'time-off codes', (select count(*) from public.qbt_jobcode_tree where jobcode_type in ('pto', 'unpaid_time_off') and status = 'active')) $$;

-- One row per record that is wrong. chk names the check (its sentence is in record_checks), id is what record_known can leave out.
create function cloud_sync.record_rows(p_now timestamptz) returns table (chk text, id text, label text) language sql stable set search_path = '' as $$
  with t as (select (p_now at time zone 'America/Denver')::date as today),
  sheets as (select s.*, coalesce(j.jobcode_type in ('pto', 'unpaid_time_off'), false) as off from public.qbt_timesheets s left join public.qbt_jobcode_tree j using (jobcode_id), t
              where not s.is_deleted and s.work_date >= t.today - 21),
  cc as (select c.*, q.active, q.synced_to_supabase_at, q.display_name || coalesce(' / ' || p.display_name, '') as wanted
           from public.companycam_customers c left join public.qbo_customers q using (qbo_id) left join public.qbo_customers p on p.qbo_id = q.parent_qbo_id),
  van as (   -- both companies' vans, with whoever drove at the time of the point
    select 'VES' as co, d.device_id, d.display_name, d.tracking, p.dt_tracker, exists (select 1 from public.onestep_device_assignments a
             where a.device_id = p.device_id and p.dt_tracker >= a.starts_at and (a.ends_at is null or p.dt_tracker < a.ends_at)) as driven
      from public.onestep_points p join public.onestep_devices d using (device_id)
    union all
    select 'VIS', d.device_id, d.display_name, d.tracking, p.dt_tracker, exists (select 1 from public.vis_onestep_device_assignments a
             where a.device_id = p.device_id and p.dt_tracker >= a.starts_at and (a.ends_at is null or p.dt_tracker < a.ends_at))
      from public.vis_onestep_points p join public.vis_onestep_devices d using (device_id))
  -- QuickBooks Online customers
  select 'qbo_parent', c.qbo_id, c.display_name from public.qbo_customers c
   where (c.parent_qbo_id is not null and not exists (select 1 from public.qbo_customers p where p.qbo_id = c.parent_qbo_id)) or (c.level > 0) <> (c.parent_qbo_id is not null)
  union all
  select 'qbo_missing', c.qbo_id, coalesce(nullif(trim(c.display_name), ''), 'customer ' || c.qbo_id) from public.qbo_customers c
   where coalesce(trim(c.display_name), '') = '' or c.sync_token is null or c.qbo_full_payload is null or c.active is null or c.qbo_last_updated_at is null
  union all
  select 'qbo_double', string_agg(c.qbo_id, ',' order by c.qbo_id), c.fully_qualified_name from public.qbo_customers c where c.fully_qualified_name is not null group by c.fully_qualified_name having count(*) > 1
  union all
  select 'qbo_old', c.qbo_id, c.display_name from public.qbo_customers c, public.qbo_sync_state s
   where s.sync_name = 'qbo_customers' and (c.qbo_last_updated_at > c.synced_to_supabase_at + interval '15 minutes' or c.qbo_last_updated_at > s.watermark + interval '1 hour')
  union all
  select 'qbo_touched', c.qbo_id, c.display_name from public.qbo_customers c where c.modified_in_supabase_at is not null
  -- CompanyCam customers
  union all
  select 'cc_unlinked', q.qbo_id, q.display_name from public.qbo_customers q
   where q.active and q.synced_to_supabase_at < p_now - interval '1 hour' and not exists (select 1 from public.companycam_customers c where c.qbo_id = q.qbo_id)
  union all
  select 'cc_orphan', cc.qbo_id, cc.name from cc where cc.active is null or (not cc.active and cc.active_in_qbo and cc.synced_to_supabase_at < p_now - interval '1 hour')
  union all
  select 'cc_name', cc.qbo_id, cc.name from cc
   where cc.active and cc.synced_to_supabase_at < p_now - interval '1 hour' and cc.name is distinct from regexp_replace(trim(both ' ,' from cc.wanted), '\s+', ' ', 'g')
  union all
  select 'cc_late', cc.qbo_id, cc.name from cc
   where cc.active and cc.synced_to_supabase_at < p_now - interval '1 hour' and cc.synced_to_supabase_at > coalesce(cc.last_pushed_at, '-infinity') + interval '15 minutes'
  union all
  select 'cc_missing', cc.qbo_id, coalesce(nullif(trim(cc.name), ''), 'customer ' || cc.qbo_id) from cc
   where coalesce(trim(cc.name), '') = '' or coalesce(trim(cc.companycam_id), '') = '' or cc.last_pushed is null or cc.email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'
  union all
  select 'cc_double', string_agg(cc.qbo_id, ',' order by cc.qbo_id), min(cc.name) from cc where cc.name is not null group by lower(cc.name) having count(*) > 1
  union all
  select 'cc_frozen', cc.qbo_id, cc.name from cc where cc.repair_frozen_at is not null
  union all
  select 'cc_wrong', r.id::text, r.records_mismatched || ' at ' || to_char(r.started_at at time zone 'America/Denver', 'FMMM/FMDD FMHH12:MI AM') from public.companycam_sync_runs r
   where r.started_at > p_now - interval '25 hours' and r.records_mismatched > 0 and r.sync_name <> 'companycam_customers_reconcile'
  -- job codes
  union all
  select 'jc_name', j.jobcode_id::text, j.name from public.qbt_jobcode_tree j where j.status = 'active' and j.jobcode_type = 'regular' and coalesce(j.full_name, '') = ''
  union all
  select 'jc_double', string_agg(n.jobcode_id::text, ',' order by n.jobcode_id), n.full_name from public.qbt_jobcode_names n group by n.full_name having count(*) > 1
  union all
  select 'jc_parent', c.jobcode_id::text, coalesce(c.full_name, c.name) from public.qbt_jobcode_tree c join public.qbt_jobcode_tree p on p.jobcode_id = c.parent_id where c.status = 'active' and p.status <> 'active'
  union all
  select 'jc_gone', j.jobcode_id::text, coalesce(j.full_name, j.name) from public.qbt_jobcode_tree j where j.missing_since > p_now - interval '7 days'
  union all
  select 'jc_closed', s.timesheet_id::text, coalesce(s.display_name, 'user ' || s.user_id) || ' ' || to_char(s.work_date, 'FMMM/FMDD') || ' on ' || coalesce(j.full_name, j.name, 'an unknown code')
    from sheets s left join public.qbt_jobcode_tree j using (jobcode_id) where not s.off and not exists (select 1 from public.qbt_jobcode_names n where n.jobcode_id = s.jobcode_id)
  -- timesheets, daily records, people
  union all   -- time off has no clock times. A time without its zone, or one that converts differently, means every hour could be wrong.
  select 'ts_time', s.timesheet_id::text, coalesce(s.display_name, 'user ' || s.user_id) || ' ' || to_char(s.work_date, 'FMMM/FMDD') from sheets s
   where case when coalesce(s.start_raw, '') = '' then s.timesheet_type = 'regular' when s.start_raw !~ '([+-]\d\d:?\d\d|Z)$' then true else s.start_raw::timestamptz is distinct from s.start_at or left(s.start_raw, 10) <> s.work_date::text end
      or case when coalesce(s.end_raw, '') = '' then false when s.end_raw !~ '([+-]\d\d:?\d\d|Z)$' then true else s.end_raw::timestamptz is distinct from s.end_at end
  union all
  select distinct 'ts_record', s.user_id || ' ' || s.work_date, r.display_name || ' ' || to_char(s.work_date, 'FMMM/FMDD') from sheets s join public.qbt_roster r using (user_id), t
   where r.in_scope and s.work_date < t.today and s.synced_at < p_now - interval '6 hours' and not exists (select 1 from public.qbt_daily_packet p where p.user_id = s.user_id and p.work_date = s.work_date)
  union all
  select 'ts_open', d.discrepancy_id::text, d.kind || coalesce(' ' || d.work_date, '') from public.qbt_discrepancies d where d.status = 'open' and d.kind <> 'timesheet_missing_no_deletion_record'
  union all
  select 'rv_failed', b.run_label, b.run_label || ' (' || count(*) || ')' from public.qbt_delete_backup b
   where b.delete_status <> 'deleted' and b.backed_up_at between p_now - interval '7 days' and p_now - interval '1 hour' group by b.run_label
  union all
  select 'rv_unsaved', s.work_date::text, count(*) || ' on ' || to_char(s.work_date, 'FMMM/FMDD') from public.qbt_timesheets s
   where s.is_deleted and s.deleted_detected_at > p_now - interval '25 hours' and not exists (select 1 from public.qbt_delete_backup b where b.timesheet_id = s.timesheet_id) group by s.work_date having count(*) >= 10
  union all
  select distinct 'rv_empty', b.user_id || ' ' || b.work_date, coalesce(b.display_name, 'user ' || b.user_id) || ' ' || to_char(b.work_date, 'FMMM/FMDD') from public.qbt_delete_backup b
   where b.delete_status = 'deleted' and b.backed_up_at between p_now - interval '49 hours' and p_now - interval '1 hour'
     and not exists (select 1 from public.qbt_timesheets s where s.user_id = b.user_id and s.work_date = b.work_date and not s.is_deleted)
  union all
  select 'us_roster', u.user_id::text, coalesce(u.display_name, 'user ' || u.user_id) from public.qbt_users u
   where not exists (select 1 from public.qbt_roster r where r.user_id = u.user_id) and exists (select 1 from sheets s where s.user_id = u.user_id)
  union all
  select 'us_setup', r.user_id::text, r.display_name from public.qbt_roster r left join public.qbt_users u using (user_id)
   where u.user_id is null or (r.in_scope and (r.location_truth not in ('van', 'phone') or (r.location_truth = 'van' and coalesce(r.van_asset_name, '') = ''))) or (not r.in_scope and u.active)
  -- vans
  union all
  select 'van_driver', v.device_id, v.display_name || ' (' || v.co || ', since ' || to_char(min(v.dt_tracker) at time zone 'America/Denver', 'FMMM/FMDD FMHH12:MI AM') || ')' from van v
   where v.tracking = 'tracked' and not v.driven and v.dt_tracker > p_now - interval '3 days' and v.device_id not in (select i.device_id from cloud_sync.vans_ignored i) group by v.co, v.device_id, v.display_name
  union all
  select 'van_new', d.device_id, d.display_name from public.vis_onestep_devices d where d.tracking_note like 'New device first seen by%'
  union all
  select 'van_silent', a.user_id || ' ' || t.today - 1, d.display_name || ' (' || coalesce(r.display_name, 'user ' || a.user_id) || ')'
    from t, public.onestep_device_assignments a join public.onestep_devices d using (device_id) left join public.qbt_roster r using (user_id)
   where a.starts_at <= (t.today - 1)::timestamp at time zone 'America/Denver' and (a.ends_at is null or a.ends_at >= t.today::timestamp at time zone 'America/Denver')
     and d.device_id not in (select i.device_id from cloud_sync.vans_ignored i) and exists (select 1 from sheets s where s.user_id = a.user_id and s.work_date = t.today - 1 and not s.off)
     and not exists (select 1 from public.onestep_points p where p.device_id = a.device_id and p.dt_tracker >= (t.today - 1)::timestamp at time zone 'America/Denver' and p.dt_tracker < t.today::timestamp at time zone 'America/Denver')
  union all
  select 'van_excluded', v.device_id, v.display_name from van v where v.tracking = 'excluded' group by v.device_id, v.display_name
  union all
  select 'van_old', v.co, v.co || ' (' || count(*) || ' points)' from van v, t where v.dt_tracker < (t.today - 30)::timestamp at time zone 'America/Denver' group by v.co
  -- the VIS time off and van reads
  union all
  select 'vis_user', u.user_id::text, coalesce(u.display_name, 'user ' || u.user_id) from public.vis_qbt_users u where u.active and not exists (select 1 from public.vis_roster r where r.user_id = u.user_id)
  union all
  select 'vis_off', o.timesheet_id::text, coalesce(o.display_name, 'user ' || o.user_id) || ' ' || to_char(o.work_date, 'FMMM/FMDD') || ' ' || coalesce(o.code_name, '') from public.vis_qbt_timeoff_all_mtn o, t where not o.code_active and o.work_date >= t.today - 60
  union all
  select 'vis_warning', w.script_name || ' ' || md5(w.x), w.x from (select r.script_name, jsonb_array_elements_text(case when jsonb_typeof(r.details -> 'warnings') = 'array' then r.details -> 'warnings' else '[]' end) as x
     from (select distinct on (script_name) * from public.vis_sync_runs order by script_name, started_at desc) r where r.started_at > p_now - interval '30 hours') w
  -- a list that shrank since the night before
  union all
  select 'shrank', c.key, c.key || ': ' || (l.counts ->> c.key) || ' down to ' || c.value from jsonb_each_text(cloud_sync.record_counts()) c,
         (select counts from cloud_sync.record_log where counts is not null and ran_at < p_now order by id desc limit 1) l
   where c.value::numeric < (l.counts ->> c.key)::numeric * case when c.key = 'time-off codes' then 1 else 0.98 end
$$;

create or replace function cloud_sync.record_checks(p_now timestamptz) returns table (key text, what text) language sql stable set search_path = '' as $$
  with said (chk, name, says) as (values
    ('qbo_parent', 'QuickBooks Online customers', 'the parent customer is missing or doesn''t fit'),
    ('qbo_missing', 'QuickBooks Online customers', 'a name or another required detail is missing'),
    ('qbo_double', 'QuickBooks Online customers', 'the same full name is on more than one customer'),
    ('qbo_old', 'QuickBooks Online customers', 'our copy is older than QuickBooks'),
    ('qbo_touched', 'QuickBooks Online customers', 'our copy was changed by something other than the sync'),
    ('cc_unlinked', 'CompanyCam customers', 'active in QuickBooks, but not in CompanyCam'),
    ('cc_orphan', 'CompanyCam customers', 'in CompanyCam as active, but gone or inactive in QuickBooks'),
    ('cc_name', 'CompanyCam customers', 'the name doesn''t match QuickBooks'),
    ('cc_late', 'CompanyCam customers', 'a QuickBooks change hasn''t reached CompanyCam'),
    ('cc_missing', 'CompanyCam customers', 'a name or link is missing, or the email address isn''t valid'),
    ('cc_double', 'CompanyCam customers', 'two customers have the same name'),
    ('cc_frozen', 'CompanyCam customers', 'it kept changing back, so the sync leaves it alone until a person looks'),
    ('cc_wrong', 'CompanyCam customers', 'a change was sent but CompanyCam shows something else'),
    ('jc_name', 'Job codes', 'an active code has no full name'),
    ('jc_double', 'Job codes', 'two active codes have the same full name'),
    ('jc_parent', 'Job codes', 'an active code sits under a closed one'),
    ('jc_gone', 'Job codes', 'QuickBooks Time no longer lists it'),
    ('jc_closed', 'Timesheets', 'time is on a closed or unknown job code'),
    ('ts_time', 'Timesheets', 'the clock time or date doesn''t match what QuickBooks Time sent'),
    ('ts_record', 'Timesheets', 'time was logged, but there is no daily record for the timecard review'),
    ('ts_open', 'Timesheets', 'an open mismatch with QuickBooks Time'),
    ('rv_failed', 'Timecard review app', 'some old entries were not deleted, so a day may be counted twice'),
    ('rv_unsaved', 'Timesheets', 'many were deleted at once, outside the timecard review app'),
    ('rv_empty', 'Timecard review app', 'the old entries were deleted, but no new ones are there'),
    ('us_roster', 'People', 'logs time in QuickBooks Time, but isn''t on our roster'),
    ('us_setup', 'People', 'the roster entry doesn''t fit QuickBooks Time, or has no van or phone set'),
    ('van_driver', 'Van without a driver', 'GPS is coming in, but nobody is assigned. Who drives it, and since when?'),
    ('van_new', 'New van tracker', 'is it a VIS van, and who drives it since when?'),
    ('van_silent', 'Van without GPS', 'the driver worked yesterday, but the van sent nothing'),
    ('van_excluded', 'Van GPS', 'points are stored for a tracker that should be left out'),
    ('van_old', 'Van GPS', 'points older than 30 days are still stored'),
    ('vis_user', 'VIS people', 'new and active in VIS QuickBooks Time. Do they drive a VIS van?'),
    ('vis_off', 'VIS time off', 'entered under a closed code, so payroll won''t see it'),
    ('vis_warning', 'VIS nightly read', 'it finished with a warning'),
    ('shrank', 'Fewer records than the night before', 'check that nothing was lost')),
  r as (select x.*, row_number() over (partition by x.chk order by x.label) as n, count(*) over (partition by x.chk) as total from cloud_sync.record_rows(p_now) x
         where not exists (select 1 from cloud_sync.record_known k where k.chk = x.chk and k.id = x.id))
  select 'found_rec_' || r.chk, s.name || ': ' || s.says || case when s.says like '%?' then ' ' else ': ' end || string_agg(case
        -- VIS warnings are complete sentences with the next step after the source details.
        when r.chk = 'vis_warning' and length(r.label) > 500 then left(r.label, 499) || '…'
        when r.chk = 'vis_warning' then rtrim(r.label, '.')
        else left(r.label, 120)
      end, '; ' order by r.label) filter (where r.n <= 8)
      || case when r.total > 8 then ' and ' || r.total - 8 || ' more' else '' end || '.'
    from r join said s using (chk) group by r.chk, s.name, s.says, r.total
$$;

-- A check that breaks leaves last night's findings alone and says so by email.
create function cloud_sync.run_record_checks() returns void language plpgsql set search_path = '' as $$
declare n int;
begin
  begin
    create temp table if not exists rec_now (key text primary key, what text) on commit drop;
    delete from pg_temp.rec_now where true;
    insert into pg_temp.rec_now select * from cloud_sync.record_checks(clock_timestamp());
    delete from cloud_sync.record_findings f where not exists (select 1 from pg_temp.rec_now w where w.key = f.key);
    insert into cloud_sync.record_findings as f (key, what) select * from pg_temp.rec_now on conflict (key) do update set what = excluded.what;
    select count(*) into n from pg_temp.rec_now;
    insert into cloud_sync.record_log (counts, found) values (cloud_sync.record_counts(), n);
  exception when others then
    insert into cloud_sync.record_log (error) values (left(sqlerrm, 300));
  end;
  delete from cloud_sync.record_log where ran_at < now() - interval '1 year';
end $$;

-- For the weekly timecard review, before it starts: select * from timecard_data_check('2026-12-21', '2026-12-27');
-- The first row is the answer for the whole range: CLEAR, or STOP. Then STOP rows (don't review), VAN rows (use the phone's GPS for that person and day) and NOTE rows.
create function public.timecard_data_check(p_from date, p_to date) returns table (verdict text, work_date date, employee text, user_id bigint, detail text)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare v_now timestamptz := now(); v_today date := (now() at time zone 'America/Denver')::date;
begin
  if p_from is null or p_to is null or p_from > p_to or p_to - p_from > 31 then
    return query select 'STOP', null::date, null::text, null::bigint, 'The dates are missing, the wrong way round, or more than 31 days apart.'; return;
  end if;
  return query
  with runs as (select distinct on (script_name) script_name, status, ended_at, started_at from public.qbt_sync_runs
                 where script_name in ('reconcile', 'freeze_packets', 'onestep_recheck') and status in ('ok', 'warning') order by script_name, started_at desc),
  sheets as (select s.user_id, s.work_date from public.qbt_timesheets s left join public.qbt_jobcode_tree j using (jobcode_id)
              where not s.is_deleted and s.work_date between p_from and p_to and coalesce(j.jobcode_type, '') not in ('pto', 'unpaid_time_off') group by 1, 2),
  worked as (select w.*, r.display_name, r.location_truth from sheets w join public.qbt_roster r using (user_id) where r.in_scope),
  pk as (select p.user_id, p.work_date, max(p.frozen_at) as frozen_at from public.qbt_daily_packet p where p.work_date between p_from and p_to group by 1, 2),
  found (verdict, work_date, employee, user_id, detail) as (
    select 'STOP', null::date, null::text, null::bigint, 'QuickBooks Time: the minute sync has not succeeded for over 15 minutes.'
     where not exists (select 1 from cloud_sync.jobs j where j.name = 'qbt' and j.mode = 'live' and j.ok_at > v_now - interval '15 minutes')
    union all
    select 'STOP', null, null, null, x.label || ' has not finished since ' || coalesce(to_char(r.ended_at at time zone 'America/Denver', 'FMMM/FMDD FMHH12:MI AM'), 'the log began') || '.'
      from (values ('reconcile', 'QuickBooks Time: the nightly recheck'), ('freeze_packets', 'Daily records: the nightly save')) x (script, label) left join runs r on r.script_name = x.script
     where r.ended_at is null or r.ended_at < v_now - interval '30 hours'
    union all
    select 'STOP', d::date, null, null, 'This day is not over, or its daily records have not been saved yet.' from generate_series(p_from, p_to, interval '1 day') d
     where d::date >= v_today or not exists (select 1 from runs r where r.script_name = 'freeze_packets' and r.started_at >= (d::date + 1)::timestamp at time zone 'America/Denver')
    union all
    select 'STOP', d::date, null, null, 'Older than 21 days, so the daily records are no longer kept up to date.' from generate_series(p_from, p_to, interval '1 day') d where d::date < v_today - 21
    union all
    select 'STOP', w.work_date, w.display_name, w.user_id, case when pk.user_id is null then 'Logged time, but there is no daily record.' else 'The daily record was saved before the day was over.' end
      from worked w left join pk using (user_id, work_date) where w.work_date < v_today and (pk.user_id is null or pk.frozen_at < (w.work_date + 1)::timestamp at time zone 'America/Denver')
    union all
    select 'STOP', d.work_date, r.display_name, d.user_id, 'Open mismatch with QuickBooks Time: ' || d.kind || '.' from public.qbt_discrepancies d left join public.qbt_roster r using (user_id)
     where d.status = 'open' and (d.work_date is null or d.work_date between p_from and p_to)
    union all
    select 'STOP', b.work_date, b.display_name, b.user_id, 'Timecard review app: ' || count(*) || ' old entries were not deleted, so the day may be counted twice.' from public.qbt_delete_backup b
     where b.delete_status <> 'deleted' and b.work_date between p_from and p_to group by b.work_date, b.display_name, b.user_id
    union all
    select 'NOTE', null, null, null, 'OneStep van GPS: the nightly recheck has not finished for over 30 hours, so a few points may be missing.'
     where not exists (select 1 from runs r where r.script_name = 'onestep_recheck' and r.ended_at > v_now - interval '30 hours')
    union all   -- a van person who worked, by the GPS their own van sent that day
    select case when i.device_id is null then 'VAN' else 'NOTE' end, w.work_date, w.display_name, w.user_id,
           case when i.device_id is not null then 'This van is left out on purpose. Use the phone''s GPS.' when a.device_id is null then 'No van was assigned to this person that day. Use the phone''s GPS.'
                else 'The van sent no GPS that day. Use the phone''s GPS.' end
      from worked w left join lateral (select a.device_id from public.onestep_device_assignments a where a.user_id = w.user_id and a.starts_at < (w.work_date + 1)::timestamp at time zone 'America/Denver'
             and (a.ends_at is null or a.ends_at > w.work_date::timestamp at time zone 'America/Denver') order by a.starts_at desc limit 1) a on true
           left join cloud_sync.vans_ignored i on i.device_id = a.device_id
     where w.location_truth = 'van' and (i.device_id is not null or not exists (select 1 from public.onestep_points p join public.onestep_device_assignments b on b.device_id = p.device_id and b.user_id = w.user_id
             and p.dt_tracker >= b.starts_at and (b.ends_at is null or p.dt_tracker < b.ends_at)
             where p.dt_tracker >= w.work_date::timestamp at time zone 'America/Denver' and p.dt_tracker < (w.work_date + 1)::timestamp at time zone 'America/Denver'))
    union all
    select 'NOTE', d::date, null, null, 'Nobody on the roster logged time this day.' from generate_series(p_from, p_to, interval '1 day') d where d::date < v_today and not exists (select 1 from worked w where w.work_date = d::date)),
  answer as (select case when count(*) filter (where f.verdict = 'STOP') > 0 then 'STOP' else 'CLEAR' end as verdict, null::date as work_date, null::text as employee, null::bigint as user_id,
      'Answer for ' || p_from || ' to ' || p_to || ', checked ' || to_char(v_now at time zone 'America/Denver', 'FMMM/FMDD/YYYY FMHH12:MI AM') || ' Denver: ' || count(*) filter (where f.verdict = 'STOP') || ' STOP, '
      || count(*) filter (where f.verdict = 'VAN') || ' VAN, ' || (select count(*) from worked) || ' worked days.' as detail from found f)
  select x.verdict, x.work_date, x.employee, x.user_id, x.detail from (select 0 as o, * from answer union all select case f.verdict when 'STOP' then 1 when 'VAN' then 2 else 3 end, f.* from found f) x
   order by x.o, x.work_date nulls first, x.employee;
end $$;

revoke all on function cloud_sync.record_counts(), cloud_sync.record_rows(timestamptz), cloud_sync.record_checks(timestamptz), cloud_sync.run_record_checks() from public;
revoke all on function public.timecard_data_check(date, date) from public, anon, authenticated;
grant execute on function public.timecard_data_check(date, date) to service_role;
do $$ begin if exists (select 1 from pg_roles where rolname = 'supabase_read_only_user') then grant execute on function public.timecard_data_check(date, date) to supabase_read_only_user; end if; end $$;
select cron.schedule('cloud-sync-records', '50 11 * * *', 'select cloud_sync.run_record_checks()');   -- 4:50 AM Mountain in winter, 5:50 in summer: after the overnight jobs and the cleanup
