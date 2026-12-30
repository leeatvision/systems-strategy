-- Takes the whole installation out again. Stops if any sync is live here.
do $$ begin
  if exists (select 1 from cloud_sync.jobs where mode = 'live') then raise exception 'STOPPED: a sync still runs here. Switch it back to the server first'; end if;
end $$;
select cron.unschedule('cloud-sync');
select cron.unschedule('cloud-sync-tidy');
select cron.unschedule('cloud-sync-alerts');   -- only if alerts.sql was installed
select cron.unschedule('cloud-sync-purge');    -- only if purge.sql was installed
select cron.unschedule('cloud-sync-records');  -- only if record-checks.sql was installed
delete from vault.secrets where name like 'cloud\_sync\_%';
drop function public.cloud_sync_server(text, jsonb);
drop function if exists public.cloud_sync_alerts(text, jsonb);
drop function if exists public.timecard_data_check(date, date);
drop schema cloud_sync_test cascade;
drop schema cloud_sync cascade;
-- The copies made before each switch stay in schema cloud_sync_backup. Drop them by hand when nobody needs them.
