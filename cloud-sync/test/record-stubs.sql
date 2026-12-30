-- The live tables record-checks.sql reads that no other test needs, with the columns it uses (checked 2026-12-29)
create table public.onestep_device_assignments (device_id text, user_id bigint, starts_at timestamptz not null, ends_at timestamptz);
create table public.vis_onestep_device_assignments (device_id text, user_id bigint, starts_at timestamptz not null, ends_at timestamptz);
create table public.vis_onestep_points (device_id text, dt_tracker timestamptz);
alter table public.vis_onestep_devices add tracking_note text;
create table public.vis_roster (user_id bigint, display_name text);
create table public.vis_qbt_users (user_id bigint, display_name text, active boolean);
create table public.vis_sync_runs (run_id bigserial, script_name text, started_at timestamptz, status text, details jsonb);
create table public.vis_qbt_timeoff_all_mtn (timesheet_id bigint, user_id bigint, display_name text, work_date date, code_name text, code_active boolean);
create table public.qbt_delete_backup (run_label text, timesheet_id bigint, user_id bigint, display_name text, work_date date, backed_up_at timestamptz, delete_status text);
alter table public.qbt_discrepancies add discrepancy_id bigint, add user_id bigint;
do $$ begin if to_regclass('public.qbt_jobcode_names') is null then create view public.qbt_jobcode_names as select jobcode_id, full_name from public.qbt_jobcode_tree
  where active and jobcode_type = 'regular' and full_name is not null and missing_since is null; end if; end $$;
