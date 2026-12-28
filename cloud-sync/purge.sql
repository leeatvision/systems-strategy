-- Deletes old location points and old sync log lines, every night. Run after dtools.sql and before alerts.sql, which warns if it stops.
--   phone GPS (qbt_gps_days), and the copy of its points inside the daily records (qbt_daily_packet.gps_points; the record itself stays): 30 days
--   van GPS from the old Spireon files: 30 days. OneStep's points have their own 30-day purge, run by the OneStep recheck.
--   qbt_sync_runs: 90 days
-- Days are whole Mountain days and today is one of them, the same as OneStep's purge. The overnight jobs re-read 21 days at most, so nothing comes back.
begin;

create table cloud_sync.purge_log (
  id bigint generated always as identity primary key, ran_at timestamptz not null default clock_timestamp(),
  what text not null, cutoff date not null, rows_ int, oldest date, newest date, error text);
alter table cloud_sync.purge_log enable row level security;

-- What would go right now. The delete uses the same rules.
create function cloud_sync.purge_preview(p_now timestamptz default now()) returns table (what text, cutoff date, rows_ int, oldest date, newest date)
language sql stable set search_path = '' as $$
  with d as (select (p_now at time zone 'America/Denver')::date - 29 as gps, (p_now at time zone 'America/Denver')::date - 89 as log)
  select 'phone_gps', d.gps, count(t.work_date)::int, min(t.work_date), max(t.work_date) from d left join public.qbt_gps_days t on t.work_date < d.gps group by d.gps
  union all
  select 'daily_record_points', d.gps, count(t.work_date)::int, min(t.work_date), max(t.work_date)
    from d left join public.qbt_daily_packet t on t.work_date < d.gps and t.gps_points <> '[]'::jsonb group by d.gps
  union all
  select 'spireon_points', d.gps, count(t.work_date)::int, min(t.work_date), max(t.work_date) from d left join public.spireon_location_days t on t.work_date < d.gps group by d.gps
  union all
  select 'spireon_stops', d.gps, count(t.work_date)::int, min(t.work_date), max(t.work_date) from d left join public.spireon_stop_days t on t.work_date < d.gps group by d.gps
  union all
  select 'sync_log', d.log, count(t.run_id)::int, min((t.started_at at time zone 'America/Denver')::date), max((t.started_at at time zone 'America/Denver')::date)
    from d left join public.qbt_sync_runs t on t.started_at < d.log::timestamp at time zone 'America/Denver' group by d.log
$$;

-- All or nothing: if any part goes wrong, nothing is deleted and the reason is kept in purge_log.
create function cloud_sync.purge() returns void language plpgsql set search_path = '' as $$
declare p record; n int; today date := (now() at time zone 'America/Denver')::date;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('cloud_sync.purge'));
  begin
    for p in select * from cloud_sync.purge_preview() loop
      if p.cutoff > today - 29 or p.newest >= p.cutoff then raise exception '%: the date limit looks wrong', p.what; end if;
      if p.rows_ > 10000 then raise exception '%: % rows is over the safety limit of 10,000', p.what, p.rows_; end if;
      case p.what
        when 'phone_gps' then delete from public.qbt_gps_days where work_date < p.cutoff;
        when 'daily_record_points' then update public.qbt_daily_packet set gps_points = '[]' where work_date < p.cutoff and gps_points <> '[]'::jsonb;
        when 'spireon_points' then delete from public.spireon_location_days where work_date < p.cutoff;
        when 'spireon_stops' then delete from public.spireon_stop_days where work_date < p.cutoff;
        when 'sync_log' then delete from public.qbt_sync_runs where started_at < p.cutoff::timestamp at time zone 'America/Denver';
      end case;
      get diagnostics n = row_count;
      if n <> p.rows_ then raise exception '%: % rows expected, % matched', p.what, p.rows_, n; end if;
      insert into cloud_sync.purge_log (what, cutoff, rows_, oldest, newest) values (p.what, p.cutoff, n, p.oldest, p.newest);
    end loop;
  exception when others then
    insert into cloud_sync.purge_log (what, cutoff, error) values ('stopped', today, left(sqlerrm, 300));
  end;
  delete from cloud_sync.purge_log where ran_at < now() - interval '1 year';
end $$;

revoke all on function cloud_sync.purge_preview(timestamptz), cloud_sync.purge() from public;
select cron.schedule('cloud-sync-purge', '40 11 * * *', 'select cloud_sync.purge()');   -- 4:40 AM Mountain in winter, 5:40 in summer
commit;
