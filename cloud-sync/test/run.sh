#!/bin/bash
# Local test: the server's own Python scripts and the cloud functions read the same made-up apps, and their rows must match.
# Needs Postgres 16, deno (DENO=path), Python with requests, python-dotenv, psycopg2, and clones of qbt-supabase and
# supabase-companycam-sync beside this repo. Usage: test/run.sh [qbt|companycam]
set -e
cd "$(dirname "$0")/.."; DENO=${DENO:-deno}; B=/usr/lib/postgresql/16/bin; D=$(mktemp -d); chown postgres "$D"; PIDS=
trap 'set +e; kill $PIDS 2>/dev/null; su postgres -c "$B/pg_ctl -D $D/d -m immediate stop" >/dev/null 2>&1; rm -rf "$D"' EXIT
su postgres -c "$B/initdb -D $D/d >/dev/null 2>&1; $B/pg_ctl -D $D/d -o '-p 5598 -k $D' -l $D/log -w start >/dev/null"
P="psql -h $D -p 5598 -U postgres -qX -v ON_ERROR_STOP=1"
cat ../sync-cloud-test/test/stubs.sql test/live-tables.sql | $P >/dev/null
export SUPABASE_DB_URL=postgres://postgres@localhost:5598/postgres SETUP=$PWD/setup.sql REPOS=$(cd ../..; pwd)
export PYTHONDONTWRITEBYTECODE=1
export QBT_SYNC_API_URL=http://localhost:5611 QBT_SYNC_PAGE_DELAY_MS=0 CC_SYNC_API_URL=http://localhost:5612 CC_SYNC_PAUSE_MS=0
for t in ${1:-qbt companycam}; do
  PORT=$([ $t = qbt ] && echo 5613 || echo 5614)
  sed "s/^Deno.serve(/Deno.serve({ port: $PORT }, /" $t-sync/index.ts > $D/$t.ts
  $DENO run --node-modules-dir=none -A $D/$t.ts >"$D/$t.log" 2>&1 & PIDS="$PIDS $!"
done
sleep 4
for t in ${1:-qbt companycam}; do python3 test/$t.py || { cat "$D/$t.log"; exit 1; }; done
