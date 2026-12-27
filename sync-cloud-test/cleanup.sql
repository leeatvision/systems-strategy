-- Removes the cloud sync test from VES Database. Paste into the Supabase SQL Editor and press Run.
-- It touches only the test's own pieces. If any check fails, nothing is removed.
-- The two test functions (sync-test, dtc-start-pull) are deleted separately, under Edge Functions.
begin;

do $$ begin
  if exists (select 1 from sync_test.tests where name = 'qbo' and phase <> 'returned') then
    raise exception 'STOPPED: the QuickBooks key has not been handed back to the server yet. Nothing was removed.';
  end if;
  if exists (select 1 from sync_test.tests where name = 'onestep' and phase = 'running') then
    raise exception 'STOPPED: the OneStep test is still running. Nothing was removed.';
  end if;
end $$;

select cron.unschedule('sync-test');
drop function public.sync_test_server(text, jsonb);
drop schema sync_test cascade;
drop table public.dtc_test_apply_results, public.dtc_test_apply_queue, public.dtc_test_time_entries, public.dtc_test_runs;
delete from vault.secrets where name like 'sync\_test\_%' or name = 'dtc_start_pull_key';
drop role sync_test_runner;

commit;

select case when to_regnamespace('sync_test') is null
             and to_regclass('public.dtc_test_runs') is null
             and to_regrole('sync_test_runner') is null
             and not exists (select 1 from cron.job where jobname = 'sync-test')
             and not exists (select 1 from vault.secrets where name like 'sync\_test\_%' or name = 'dtc_start_pull_key')
        then 'OK: every test piece is gone' else 'Something is left, tell Claude' end as result;
