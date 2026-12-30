-- Adds Takeoffs' Google Drive work to the alert emails. Run after google.sql and after electrical-bid-engine's
-- migration 20261230160000_drive_from_supabase, which has the rules (takeoff.drive_problems). Quiet until that work is switched on.
do $do$
declare was text := pg_get_functiondef('cloud_sync.problems(timestamptz,timestamptz)'::regprocedure);
  line text := 'select * from cloud_sync.google_problems(p_now)';
begin
  if (length(was) - length(replace(was, line, ''))) <> length(line) then raise exception 'problems() is not what this file expects'; end if;
  if position('takeoff.drive_problems' in was) > 0 then raise notice 'already there'; return; end if;
  execute replace(was, line, line || E'\n  union all\n  select * from takeoff.drive_problems(p_now)');
end $do$;
