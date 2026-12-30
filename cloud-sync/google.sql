-- Watches the one Google sign-in (ops@) that the cloud's Drive work depends on, and the folders ops@ must be able to add to.
-- Run after alerts.sql: it adds its problems to the list that file emails. The check itself is "check" in the Supabase function
-- google-drive-trial (electrical-bid-engine); this only starts it and reads what it wrote.
-- Off until ops@ has signed in:  update cloud_sync.google set on_ = true, switched_at = now() where one;
begin;

create table cloud_sync.google (one boolean primary key default true check (one), on_ boolean not null default false, switched_at timestamptz, ok_at timestamptz, error text);
insert into cloud_sync.google default values;
create table cloud_sync.google_folders (id text primary key, name text not null, used_for text not null, added_at timestamptz not null default now(), ok_at timestamptz, error text);
alter table cloud_sync.google enable row level security;
alter table cloud_sync.google_folders enable row level security;
insert into cloud_sync.google_folders (id, name, used_for) values ('1mdtKN6MdL3zGm6L12X2xVADvV7jbvEBY', 'Builders folder', 'Takeoffs job folders and PDFs');

-- Three checks in a row have to fail, so a short Google outage isn't announced. With no sign-in, the folders aren't named too.
create function cloud_sync.google_problems(p_now timestamptz) returns table (key text, what text) language sql stable set search_path = '' as $$
  with g as (select *, greatest(ok_at, switched_at) < p_now - interval '35 minutes' as down from cloud_sync.google where on_)
  select 'google', 'Google sign-in for ops@: not working for over 30 minutes, so the apps can''t use Drive. ops@ may have to sign in again.' || coalesce(' Google said: ' || left(error, 200), '')
    from g where down
  union all
  select 'google_folder ' || f.id, 'Drive folder "' || f.name || '" (' || f.used_for || '): ' || coalesce(left(f.error, 200), 'it could not be checked.') || ' Share it with ops@ as Editor.'
    from cloud_sync.google_folders f, g where not g.down and greatest(f.ok_at, f.added_at, g.switched_at) < p_now - interval '35 minutes' $$;

create function cloud_sync.google_tick() returns void language sql set search_path = '' as $$
  select net.http_post(url := 'https://bzhgzxctgeiyznjsxube.supabase.co/functions/v1/google-drive-trial',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-call-key', (select decrypted_secret from vault.decrypted_secrets where name = 'google_trial_key')),
    body := '{"do": "check"}'::jsonb, timeout_milliseconds := 40000) from cloud_sync.google where on_ $$;
revoke all on function cloud_sync.google_problems(timestamptz), cloud_sync.google_tick() from public;

-- One more line in problems(), and nothing else in it changes.
do $do$
declare was text := pg_get_functiondef('cloud_sync.problems(timestamptz,timestamptz)'::regprocedure);
  line text := 'select * from cloud_sync.findings(p_now)';
begin
  if (length(was) - length(replace(was, line, ''))) <> length(line) then raise exception 'problems() is not what this file expects'; end if;
  execute replace(was, line, line || E'\n  union all\n  select * from cloud_sync.google_problems(p_now)');
end $do$;

select cron.schedule('google-check', '4-59/10 * * * *', 'select cloud_sync.google_tick()');
commit;
