#!/bin/bash
# Local test. Needs Postgres 16 and deno (DENO=path). Touches nothing outside a temporary folder.
set -e
cd "$(dirname "$0")/.."; DENO=${DENO:-deno}; B=/usr/lib/postgresql/16/bin; D=$(mktemp -d); chown postgres "$D"
trap 'set +e; kill $F 2>/dev/null; su postgres -c "$B/pg_ctl -D $D/d -m immediate stop" >/dev/null 2>&1; rm -rf "$D"' EXIT
su postgres -c "$B/initdb -D $D/d >/dev/null 2>&1; $B/pg_ctl -D $D/d -o '-p 5599 -k $D' -l $D/log -w start >/dev/null"
P="psql -h $D -p 5599 -U postgres -qX -v ON_ERROR_STOP=1"
cat ../sync-cloud-test/test/stubs.sql test/stubs-extra.sql | $P >/dev/null; $P -f setup.sql >/dev/null
if [ -f /usr/lib/postgresql/16/lib/safeupdate.so ]; then   # github.com/eradman/pg-safeupdate, which Supabase loads for calls from the web
  $P -c "create database guard template postgres"; $P -d guard -c "update qbo_auth.state set phase = 'ready' where one" -f test/guard.sql
else echo "NOT TESTED: safeupdate isn't installed"; fi
export SUPABASE_DB_URL=postgres://postgres@localhost:5599/postgres
QBO_SYNC_API_URL=http://localhost:5601 QBO_SYNC_TOKEN_URL=http://localhost:5601/token $DENO run --node-modules-dir=none -A function/index.ts >"$D/fn.log" 2>&1 & F=$!
sleep 4; $DENO run --node-modules-dir=none -A test/run.ts || { cat "$D/fn.log"; exit 1; }
