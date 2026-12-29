-- the live log and state tables as they are in VES Database (column list checked 2026-12-27)
drop table public.qbo_sync_runs, public.qbo_sync_state;
create table public.qbo_sync_runs (id bigint generated always as identity primary key, sync_name text not null, source_platform text not null default 'qbo',
  started_at timestamptz not null default now(), finished_at timestamptz, outcome text not null check (outcome in ('success', 'partial', 'failure')),
  watermark_before timestamptz, watermark_after timestamptz, api_calls int not null default 0, records_fetched int not null default 0,
  records_filtered int not null default 0, records_upserted int not null default 0, affected_qbo_ids text[], intuit_tids text[], error_detail text);
create table public.qbo_sync_state (sync_name text primary key, watermark timestamptz not null, last_run_at timestamptz, last_success_at timestamptz,
  last_outcome text check (last_outcome in ('success', 'partial', 'failure')), last_error text, consecutive_failures int not null default 0, updated_at timestamptz not null default now());
insert into public.qbo_sync_state (sync_name, watermark, last_run_at) values ('qbo_customers', now() - interval '1 day', now());
