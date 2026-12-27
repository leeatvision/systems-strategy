-- Removes the whole test. Run only after the server has its QuickBooks key back and its own sync has succeeded.
do $$ begin
  if exists (select 1 from sync_test.tests where name = 'qbo' and phase in ('running', 'stopping', 'server_active')) then
    raise exception 'the QuickBooks key has not been handed back to the server yet';
  end if;
end $$;
select cron.unschedule('sync-test');
drop function public.sync_test_server(text, jsonb);
drop schema sync_test cascade;
delete from vault.secrets where name like 'sync\_test\_%';
drop role sync_test_runner;
