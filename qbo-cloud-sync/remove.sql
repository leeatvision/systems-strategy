-- Removes the cloud QuickBooks sync. Refuses while Supabase still owns the key: run "qbo-move.ps1 go-back" first.
begin;
do $$ begin
  if (select phase from qbo_auth.state) not in ('closed', 'ready', 'returned') then
    raise exception 'STOPPED: Supabase still has the QuickBooks key. Nothing was removed.';
  end if;
end $$;
select cron.unschedule('qbo-sync');
drop function public.qbo_move_server(text, jsonb);
drop schema qbo_auth cascade;
delete from vault.secrets where name like 'qbo\_auth\_%';
commit;
