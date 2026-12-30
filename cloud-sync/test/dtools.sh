#!/bin/bash
# Tests dtools.sql (what is due when) alerts.sql, purge.sql, findings.sql, record-checks.sql and google.sql. Needs Postgres 16, deno (DENO=path) and a clone of vis-timecard-editor beside this repo.
set -e
cd "$(dirname "$0")/.."; DENO=${DENO:-deno}; B=/usr/lib/postgresql/16/bin; D=$(mktemp -d); chown postgres "$D"; PIDS=
trap 'set +e; kill $PIDS 2>/dev/null; su postgres -c "$B/pg_ctl -D $D/d -m immediate stop" >/dev/null 2>&1; rm -rf "$D"' EXIT
su postgres -c "$B/initdb -D $D/d >/dev/null 2>&1; $B/pg_ctl -D $D/d -o '-p 5597 -k $D' -l $D/log -w start >/dev/null"
P="psql -h $D -p 5597 -U postgres -qAtX -v ON_ERROR_STOP=1"
cat ../sync-cloud-test/test/stubs.sql <(echo 'create table cron.job (jobid bigint, jobname text); create table cron.job_run_details (jobid bigint, start_time timestamptz, status text);') test/live-tables.sql ../../vis-timecard-editor/server/sql/00[1234]*.sql install.sql ../qbo-cloud-sync/test/stubs-extra.sql ../qbo-cloud-sync/install.sql dtools.sql <(echo 'create table public.qbt_daily_packet (user_id bigint not null, display_name text not null, work_date date not null, packet_version int not null, frozen_at timestamptz not null, is_time_off boolean not null, timesheets jsonb not null, schedule_events jsonb not null, gps_points jsonb not null, gps_point_count int not null, evidence jsonb not null, open_discrepancy_ids bigint[] not null, primary key (user_id, work_date, packet_version)); create table public.spireon_location_days (user_id bigint, work_date date not null, points jsonb); create table public.vis_onestep_devices (device_id text primary key, display_name text, active_state text, tracking text, last_point_at timestamptz); create table public.vis_sync_state (script_name text primary key, last_ok_at timestamptz); create table public.qbt_discrepancies (kind text, work_date date, subject_id bigint, status text); create table public.spireon_stop_days (user_id bigint, work_date date not null, stops jsonb);') test/record-stubs.sql purge.sql record-checks.sql findings.sql alerts.sql google.sql | $P >/dev/null
$P -f test/dtools.sql
$P -f test/alerts.sql
$P -f test/purge.sql
$P -f test/findings.sql
$P -f test/record-checks.sql
$P -f test/google.sql
# the function that starts GitHub, against a stand-in for GitHub
cat >"$D/hub.ts" <<'T'
Deno.serve({ port: 5621 }, async (r) => { console.log(new URL(r.url).pathname, await r.text()); return new Response(null, { status: 204 }); });
T
sed 's/^Deno.serve(/Deno.serve({ port: 5622 }, /' start-nightly/index.ts >"$D/start.ts"
$DENO run -A "$D/hub.ts" >"$D/hub.log" 2>&1 & PIDS=$!
START_API_URL=http://localhost:5621 SUPABASE_DB_URL=postgres://postgres@localhost:5597/postgres $DENO run --node-modules-dir=none -A "$D/start.ts" >"$D/start.log" 2>&1 & PIDS="$PIDS $!"
sleep 4; K=$($P -c "select cloud_sync.get_secret('cloud_sync_call_key')")
call() { curl -s --noproxy localhost -X POST -H "x-cloud-sync-key: $1" -d "$2" http://localhost:5622; }
[ "$(call wrong '{}')" = no ]
call "$K" '{"name":"dtools","jobs":"cycle","ref":"main"}' >/dev/null; call "$K" '{"name":"trial","jobs":"vis,qbt"}' >/dev/null; call "$K" '{"name":"alert"}' >/dev/null
grep -q 'sync-alert.yml/dispatches {"ref":"main"}' "$D/hub.log"
grep -q 'dtools.yml/dispatches {"ref":"main","inputs":{"job":"cycle"}}' "$D/hub.log"
grep -q 'nightly-syncs.yml/dispatches {"ref":"main","inputs":{"jobs":"vis,qbt"}}' "$D/hub.log" || { cat "$D/hub.log" "$D/start.log"; exit 1; }
[ "$($P -c "select (select started_at is not null and error is null from cloud_sync.dtools), (select started_at is not null from cloud_sync.nightly where name='trial')")" = "t|t" ]
echo "ALL PASSED"
