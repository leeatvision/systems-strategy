"""Shared by the tests: database access, the cloud function call, and a stand-in for the scripts' Supabase client."""
import json
import os
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

import psycopg2
import psycopg2.extras

db = psycopg2.connect(os.environ["SUPABASE_DB_URL"])
db.autocommit = True
failures = []


def sql(query, *args):
    with db.cursor(cursor_factory=psycopg2.extras.RealDictCursor) as cur:
        cur.execute(query, args or None)
        return [dict(r) for r in cur.fetchall()] if cur.description else []


def one(query, *args):
    return list(sql(query, *args)[0].values())[0]


def check(label, ok, detail=""):
    print(("ok    " if ok else "FAIL  ") + label + ("" if ok else f"  {detail}"))
    if not ok:
        failures.append(label)


def call(port, body, key=None):
    key = key or one("select cloud_sync.get_secret('cloud_sync_call_key')")
    req = urllib.request.Request(f"http://localhost:{port}", json.dumps(body).encode(), {"x-cloud-sync-key": key})
    try:
        return json.load(urllib.request.urlopen(req))
    except urllib.error.HTTPError as e:
        return {"http": e.code}


def as_json(rows):
    return [json.loads(r["r"]) for r in rows]


def rest_select(table, filters):
    """What PostgREST answers for the few filters the scripts use."""
    where, params = [], []
    order = columns = None
    for col, f in (filters or {}).items():
        if col == "order":
            order = f.split(".")[0]
        elif col in ("select", "limit", "offset"):
            columns = f if col == "select" else columns
        elif f.startswith("in."):
            where.append(f'"{col}"::text = any(%s)'); params.append(f[4:-1].split(","))
        elif f == "is.null":
            where.append(f'"{col}" is null')
        else:
            op, value = f.split(".", 1)
            where.append(f'"{col}" {dict(eq="=", gt=">")[op]} %s'); params.append(value)
    rows = as_json(sql(f'select to_jsonb(t)::text as r from public.{table} t where {" and ".join(where) or "true"}'
                       + (f" order by {order}" if order else ""), *params))
    if columns and columns != "*":
        rows = [{c: r[c] for c in columns.split(",")} for r in rows]
    return rows


def rest_write(table, rows, on_conflict=None):
    rows = json.loads(json.dumps(rows if isinstance(rows, list) else [rows], default=str))
    if not rows:
        return
    cols = ", ".join(f'"{c}"' for c in rows[0])
    query = f"insert into public.{table} ({cols}) select {cols} from jsonb_populate_recordset(null::public.{table}, %s)"
    if on_conflict:
        query += f' on conflict ({on_conflict}) do update set ' + ", ".join(f'"{c}" = excluded."{c}"' for c in rows[0])
    sql(query, json.dumps(rows))


def serve(port, answer):
    """answer(method, path, params, body, headers) -> (status, object)"""
    class Handler(BaseHTTPRequestHandler):
        def handle_any(self):
            url = urlsplit(self.path)
            size = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(size)) if size else None
            status, out = answer(self.command, url.path, {k: v[0] for k, v in parse_qs(url.query).items()}, body, self.headers)
            data = json.dumps(out).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        do_GET = do_POST = do_PATCH = do_DELETE = handle_any

        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("localhost", port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
