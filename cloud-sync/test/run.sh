#!/bin/bash
# Local test: the server's own Python scripts and the cloud functions read the same made-up apps, and their rows must match.
# Needs Postgres 16, deno (DENO=path), Python with requests, python-dotenv, psycopg2, and clones of qbt-supabase and
# supabase-companycam-sync beside this repo. Usage: test/run.sh [qbt|companycam|onestep]
set -e
cd "$(dirname "$0")/.."; DENO=${DENO:-deno}; B=/usr/lib/postgresql/16/bin; D=$(mktemp -d); chown postgres "$D"; PIDS=
trap 'set +e; kill $PIDS 2>/dev/null; su postgres -c "$B/pg_ctl -D $D/d -m immediate stop" >/dev/null 2>&1; rm -rf "$D"' EXIT
su postgres -c "$B/initdb -D $D/d >/dev/null 2>&1; $B/pg_ctl -D $D/d -o '-p 5598 -k $D' -l $D/log -w start >/dev/null"
P="psql -h $D -p 5598 -U postgres -qX -v ON_ERROR_STOP=1"
grep '^create role' ../sync-cloud-test/test/stubs.sql | $P
export SETUP=$PWD/install.sql REPOS=$(cd ../..; pwd)
export PYTHONDONTWRITEBYTECODE=1
export QBT_SYNC_API_URL=http://localhost:5611 QBT_SYNC_PAGE_DELAY_MS=0 CC_SYNC_API_URL=http://localhost:5612/customers CC_SYNC_PAUSE_MS=0 ONESTEP_SYNC_API_URL=http://localhost:5615 ONESTEP_SYNC_MAX_POINTS=300
for t in ${1:-qbt companycam onestep}; do
  case $t in qbt) PORT=5613;; companycam) PORT=5614;; onestep) PORT=5616;; esac
  echo "create database t_$t" | $P; grep -v '^create role' ../sync-cloud-test/test/stubs.sql | cat - test/live-tables.sql | $P -d t_$t >/dev/null
  cp -r $t-sync $D/$t; sed -i "s/^Deno.serve(/Deno.serve({ port: $PORT }, /" $D/$t/index.ts
  SUPABASE_DB_URL=postgres://postgres@localhost:5598/t_$t $DENO run --node-modules-dir=none -A $D/$t/index.ts >"$D/$t.log" 2>&1 & PIDS="$PIDS $!"
done
sleep 4
for t in ${1:-qbt companycam onestep}; do SUPABASE_DB_URL=postgres://postgres@localhost:5598/t_$t python3 test/$t.py || { cat "$D/$t.log"; exit 1; }; done
