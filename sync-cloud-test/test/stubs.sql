-- Stand-ins for the parts of Supabase the test uses, so setup.sql can run on a plain local Postgres.
create role anon nologin; create role authenticated nologin; create role service_role nologin;
create schema extensions; create extension pgcrypto schema extensions;
create schema vault; create table vault.secrets (id uuid primary key default gen_random_uuid(), name text unique, secret text);
create view vault.decrypted_secrets as select id, name, secret as decrypted_secret from vault.secrets;
create function vault.create_secret(v text, n text) returns uuid language sql as $$ insert into vault.secrets(name, secret) values (n, v) returning id $$;
create function vault.update_secret(i uuid, v text) returns void language sql as $$ update vault.secrets set secret = v where id = i $$;
create schema cron; create function cron.schedule(a text, b text, c text) returns bigint language sql as $$ select 1::bigint $$;
create function cron.unschedule(a text) returns boolean language sql as $$ select true $$;
create schema net; create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ select 1::bigint $$;
create table public.qbo_customers (qbo_id text primary key, sync_token text, v4_id_pseudonym text, display_name text, given_name text, family_name text, fully_qualified_name text, company_name text, print_on_check_name text, primary_email text, primary_phone text, alternate_phone text, mobile_phone text, website_uri text, preferred_delivery_method text, bill_addr_line1 text, bill_addr_line2 text, bill_addr_city text, bill_addr_state text, bill_addr_postal_code text, bill_addr_country text, ship_addr_line1 text, ship_addr_line2 text, ship_addr_city text, ship_addr_state text, ship_addr_postal_code text, ship_addr_country text, balance numeric, balance_with_jobs numeric, active boolean, taxable boolean, job boolean, bill_with_parent boolean, is_project boolean, level integer, parent_qbo_id text, sales_term_id text, sales_term_name text, currency_code text, currency_name text, notes text, domain text, sparse boolean, qbo_created_at timestamptz, qbo_last_updated_at timestamptz, synced_to_supabase_at timestamptz, modified_in_supabase_at timestamptz, qbo_full_payload jsonb);
create table public.onestep_points (device_point_id text primary key, device_id text, dt_tracker timestamptz, dt_server timestamptz, lat double precision, lng double precision, speed_kmh double precision, heading smallint, altitude_m double precision, ignition boolean, drive_status text, drive_status_id text, hdop double precision, num_satellites smallint, last_known_loc boolean, predicted boolean, historic boolean, synced_at timestamptz);
create table public.onestep_devices (device_id text, tracking text);
insert into public.onestep_devices values ('A', 'tracked'), ('B', 'tracked'), ('X', 'excluded');
create table public.qbo_sync_state (sync_name text, watermark timestamptz, last_run_at timestamptz);
insert into public.qbo_sync_state values ('qbo_customers', now() - interval '1 day', now());
create table public.qbo_sync_runs (started_at timestamptz);
