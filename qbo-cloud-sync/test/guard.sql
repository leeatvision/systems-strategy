-- Supabase's web interface loads "safeupdate", which refuses any update without a where. Every call the server makes must pass it.
load 'safeupdate';
set role service_role;
select 'switch    ', public.qbo_move_server('switch', '{"client_id":"a","client_secret":"b","refresh_token":"made-up","realm_id":"d"}');
select 'status    ', public.qbo_move_server('status');
select 'go back   ', public.qbo_move_server('go_back');
