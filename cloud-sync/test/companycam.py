"""cc_sync.py and the cloud function start from the same made-up CompanyCam account and tables, one after the other. Both must leave the same result."""
import contextlib
import copy
import io
import itertools
import json
import os
import random
import sys

import common as t

sys.path.insert(0, os.path.join(os.environ["REPOS"], "supabase-companycam-sync", "scripts"))
import cc_common as cc  # noqa: E402
import cc_sync  # noqa: E402

random.seed(11)
ids = itertools.count(20000)
account, calls, refuse, down, hidden = {}, [], set(), {"on": False}, set()


def answer(method, path, p, body, headers):
    calls.append((method, path))
    parts = path.strip("/").split("/")
    if down["on"]:
        return 500, {"errors": ["down"]}
    if method == "GET" and len(parts) == 1:
        rows = [c for c in account.values() if c["id"] not in hidden and ("q" not in p or p["q"] in json.dumps(c))]
        start, size = int(p.get("after", 0)), int(p["limit"])
        return 200, {"data": rows[start:start + size], "meta": {"has_next": start + size < len(rows), "next_cursor": str(start + size)}}
    if method == "GET":
        return (200, {"data": account[parts[1]]}) if parts[1] in account else (404, {})
    c = body["customer"]
    if c["email"] in refuse:
        return 422, {"errors": [{"field": "email_address", "message": "is invalid"}]}
    if c["name"] == "Made but no answer":
        account["8888"] = {"id": "8888", "contacts": [], **c}
        hidden.add("8888")
        return 504, {"errors": ["timeout"]}
    if c["name"] == "Server error":
        return 500, {"errors": ["boom"]}
    key = parts[1] if method == "PATCH" else str(next(ids))
    account[key] = {**account.get(key, {"id": key, "contacts": []}), **c}
    if c["name"] == "Stored differently":
        account[key]["name"] = "Something else"
    return 200, {"data": account[key]}


t.serve(5612, answer)
cc.CC_CUSTOMERS_URL = "http://localhost:5612/customers"
os.environ["CC_SYNC_API_URL"] = cc.CC_CUSTOMERS_URL
cc.load_config = lambda: {"cc_token": "tok", "sb_url": "x", "sb_key": "x"}
cc.fetch_supabase_rows = lambda cfg, table="qbo_customers", extra_params=None, log=None: t.rest_select(table, extra_params)
cc_sync.sb_insert = lambda cfg, table, payload: t.rest_write(table, payload)
cc_sync.sb_upsert = lambda cfg, table, payload, on_conflict: t.rest_write(table, payload, on_conflict)


def sb_patch(cfg, table, filters, payload):
    (col, f), = filters.items()
    cols = ", ".join(f'"{c}" = r."{c}"' for c in payload)
    t.sql(f'update public.{table} t set {cols} from jsonb_populate_record(null::public.{table}, %s) r where t."{col}" = %s', json.dumps(payload, default=str), f[3:])


cc_sync.sb_patch, cc_sync.WRITE_PAUSE_SECONDS = sb_patch, 0
os.chdir(os.environ.get("TMPDIR", "/tmp"))

# ---------------------------------------------------------------- awkward customers
pick = random.choice
PHONES = ["", None, "303-555-0100", "(303) 555.0101", "1 720 555 0102", "303-555-0103 ext. 4", "303 555 0104x22", "call Bob", "555-0105", "+1 (303)555-0106"]
EMAILS = ["", None, "bob@example.com", " Amy@Example.com ; joe@example.com", "invoices@big.com", "accounting@big.com, pm@big.com", "nick@accountingfirm.com", "not an email", "a@b.com,,", "BOB@example.com"]
NAMES = ["Anderson  Residence", "Smith, ", "O'Neil Res.", "Ünïcode Homes", "ACME LLC", "Dave  Berger", "Lot 5 (Oak)", "", "Beta/Gamma", "acme llc"]
LINE = ["", None, "8189 Blossom Hl Wy", "8189 Blossom Hill Way", "12 N. Main St #4", "12 North Main Street", "100 E 1st Ave, Ste 200", "  5 Oak Ct "]
CITY = ["", "Denver", "Parker", "CO", "Littleton", "Columbine Valley"]
STATE = ["", "CO", "co.", "Colorado", "80206", "80138-1234", "ny", "Wyo."]
ZIP = ["", "80138", "80123-4455", "80206", None]
NOTES = ["", None, "Gate code 1234", "A CompanyCam project was created for this Customer: https://app.companycam.com/projects/5", "Keep\n\n\n\nthis\r\nhttps://app.companycam.com/projects/9\nMap https://maps.google.com/x",
         "CompanyCam project was created for this Customer\nhttps://app.companycam.com/projects/77\nLine two", "Prefers text"]
HUMAN = ["", None, "Dog in yard", "Gate code 1234\nDog in yard", "Prefers text", "Old text\n\n--- Auto Sync - DO NOT EDIT ---\nstale", "--- Auto Sync - DO NOT EDIT ---\nx\n--- Auto Sync - DO NOT EDIT ---\ny", "Mobile: +13035550101\r\nKeep me"]


def customer(i, **kw):
    a = lambda p: {f"{p}_addr_line1": pick(LINE), f"{p}_addr_line2": pick(["", None, "Unit 4", "#4"]), f"{p}_addr_city": pick(CITY), f"{p}_addr_state": pick(STATE),  # noqa: E731
                   f"{p}_addr_postal_code": pick(ZIP), f"{p}_addr_country": pick(["", None, "USA", "US", "Canada"])}
    name = pick(NAMES)
    return {"qbo_id": str(i), "display_name": name, "company_name": pick([name, name.upper(), "", "Other Co"]), "primary_email": pick(EMAILS), "primary_phone": pick(PHONES), "mobile_phone": pick(PHONES),
            "alternate_phone": pick(PHONES), "notes": pick(NOTES), "active": True, "job": i > 200, "parent_qbo_id": str(random.randint(1, 60)) if i > 200 else None, **a("ship"), **a("bill"), **kw}


def in_companycam(i, qbo_id):
    return {"id": str(i), "name": pick(NAMES), "email": f"{qbo_id}_{(pick(EMAILS) or '').strip()}", "phone_number": pick(PHONES), "is_company": pick([True, False, None]), "notes": pick(HUMAN),
            "contacts": [{"name": "leave me"}], "address": pick([None, {"street_address_1": pick(LINE), "street_address_2": pick(["", None, "Suite 4"]), "city": pick(CITY), "state": pick(STATE),
                                                                    "postal_code": pick(ZIP), "country": pick(["", "US", None, "Canada"])}])}


def save_customer(row, when="now()"):
    t.rest_write("qbo_customers", row, "qbo_id")
    t.sql(f"update public.qbo_customers set synced_to_supabase_at = {when} where qbo_id = %s", row["qbo_id"])


N = 1500
rows = [customer(i) for i in range(1, N + 1)]
t.rest_write("qbo_customers", rows)
t.sql("update public.qbo_customers set synced_to_supabase_at = now() - interval '2 days'")
for i in range(1, N + 1):
    account[str(i + 5000)] = in_companycam(i + 5000, i)
t.rest_write("companycam_customers", [{"qbo_id": str(i), "companycam_id": str(i + 5000), "active_in_qbo": True, "drift_repaired_count": 0, "repair_window_count": 0} for i in range(1, N + 1)])
t.rest_write("companycam_sync_state", {"sync_name": "companycam_customers", "watermark": "2026-01-01T00:00:00+00:00", "consecutive_failures": 0})
t.sql("update public.companycam_sync_state set watermark = now() - interval '1 hour', last_run_at = now() - interval '5 minutes'")
t.sql(open(os.environ["SETUP"]).read())
cloud = lambda: t.call(5614, {"job": "companycam"})  # noqa: E731

# ---------------------------------------------------------------- the rules, for every customer
t.check("does nothing without the CompanyCam key", cloud() == {"ok": False, "status": "no key yet"} and not calls)
t.sql("select public.cloud_sync_server('keys', '{\"companycam_token\": \"tok\"}')")
before = copy.deepcopy(account)
out = cloud()
t.check("preview covers every customer and writes nothing", out.get("customers") == N and account == before and all(m == "GET" for m, _ in calls), out)
plan = {r["qbo_id"]: r for r in t.sql("select * from cloud_sync_test.companycam_plan")}
by_id = {r["qbo_id"]: r for r in t.rest_select("qbo_customers", {})}
wrong = []
for q, row in by_id.items():
    old = cc.current_values(account[str(int(q) + 5000)])
    target, _ = cc.build_target(row, by_id.get(row["parent_qbo_id"]), {}, old)
    if plan[q]["target"] != target or set(plan[q]["changed"]) != {f for f in cc.FIELDS if old[f] != target[f]}:
        wrong.append((q, {f: (target[f], plan[q]["target"][f]) for f in cc.FIELDS if target[f] != plan[q]["target"][f]}))
t.check(f"same target as the server's rules for all {N} customers", not wrong, (len(wrong), wrong[:3]))

# bring the account in line, as it is in real life
for q in plan:
    c = plan[q]["target"]
    account[str(int(q) + 5000)].update(cc.build_payload(c)["customer"])
stable = [q for q, row in by_id.items() if (lambda o: cc.build_target(row, by_id.get(row["parent_qbo_id"]), {}, o)[0] == o)(cc.current_values(account[str(int(q) + 5000)]))]
t.sql("update cloud_sync.jobs set info = '{}'"); t.sql("truncate cloud_sync_test.companycam_plan")
out = cloud()
t.check("a second preview finds the settled customers settled", out.get("agree") == len(stable), (out, len(stable)))

# ---------------------------------------------------------------- live runs against live runs
TABLES = ["companycam_customers", "companycam_sync_state", "companycam_sync_runs"]
TIMES = {"last_pushed_at", "last_verified_at", "last_drift_at", "repair_window_start", "repair_frozen_at", "created_at", "updated_at", "last_run_at", "last_success_at", "started_at", "finished_at", "id",
         "created_by_run", "api_calls", "error_detail", "last_error"}


def tables():
    return {x: t.as_json(t.sql(f"select to_jsonb(r)::text as r from public.{x} r order by 1")) for x in TABLES}


def result():
    clean = lambda r: {k: (v is not None if k in TIMES else sorted(v or []) if k == "affected_qbo_ids" else v) for k, v in r.items() if k not in ("id", "api_calls", "watermark_after")}  # noqa: E731
    return {x: sorted((json.dumps(clean(r), sort_keys=True) for r in v)) for x, v in tables().items()}, copy.deepcopy(account)


def restore(saved_tables, saved_account):
    for x in TABLES:
        t.sql(f"truncate public.{x}")
        cols = [c for c in (saved_tables[x][0] if saved_tables[x] else {}) if not (x.endswith("runs") and c == "id")]
        if cols:
            t.rest_write(x, [{c: r[c] for c in cols} for r in saved_tables[x]])
    account.clear(); account.update(copy.deepcopy(saved_account))


def python():
    sys.argv = ["cc_sync.py", "--confirm"]
    with contextlib.redirect_stdout(io.StringIO()) as log:
        try:
            cc_sync.main()
        except SystemExit:
            pass
    return log.getvalue()


def both(label, expect=None, settle=True):
    global ids
    start = tables(), copy.deepcopy(account)
    ids = itertools.count(int(max([20000, *(int(k) for k in start[1])])) + 1)
    log = python()
    server = result()
    ids = itertools.count(int(max([20000, *(int(k) for k in start[1])])) + 1)
    restore(*start)
    t.sql("update cloud_sync.jobs set heartbeat = (select last_run_at from public.companycam_sync_state)")
    out = cloud()
    got = result()
    diff = {x: [r for r in set(server[0][x]) ^ set(got[0][x])][:4] for x in TABLES if server[0][x] != got[0][x]}
    accounts = {k: (server[1].get(k), got[1].get(k)) for k in {*server[1], *got[1]} if server[1].get(k) != got[1].get(k)}
    t.check(f"{label}: same tables", not diff, (diff, out, log[-1500:]))
    t.check(f"{label}: same CompanyCam account", not accounts, (list(accounts.items())[:2], out))
    if settle:   # so the next case starts clean; "a minute later" cases skip this
        t.sql("update public.qbo_customers set synced_to_supabase_at = synced_to_supabase_at - interval '1 hour'")
        t.sql("update cloud_sync.companycam_log set at = at - interval '11 minutes'")
    if expect:
        t.check(f"{label}: {expect}", all(out.get(k) == v for k, v in expect.items()), out)


t.check("no switch while the server's sync is fresh", (t.sql("update public.companycam_sync_state set last_run_at = now()"), t.one("select cloud_sync.go_live('companycam')"))[1].startswith("NOT SWITCHED"))
t.sql("update public.companycam_sync_state set last_run_at = now() - interval '5 minutes'")
mapped = t.one("select count(*) from public.companycam_customers")
t.check("switches when it is quiet", t.one("select cloud_sync.go_live('companycam')") == "live")
name = t.one("select table_name from information_schema.tables where table_schema = 'cloud_sync_backup' and table_name like 'companycam_customers_%'")
t.check("a copy of the live table is saved at the switch", name and t.one(f'select count(*) from cloud_sync_backup."{name}"') == mapped)
t.sql("update cloud_sync.jobs set switched_at = now() - interval '1 day'")
good = dict(display_name="New Client", company_name="", primary_email="new@example.com", primary_phone="303-555-0100", mobile_phone=None, alternate_phone=None, notes="Hi", ship_addr_line1="1 Oak St", ship_addr_city="Denver",
            ship_addr_state="CO", ship_addr_postal_code="80206", ship_addr_line2="", ship_addr_country="", parent_qbo_id=None, job=False)
both("nothing new", {"looked_at": 0})
save_customer(customer(2001, **good)); save_customer(customer(2002, **{**good, "display_name": "New Site", "parent_qbo_id": "2001", "job": True}))
both("two new customers", {"created": 2, "verified": 2})
t.check("contacts are never sent", all("contacts" in c for c in account.values()))
save_customer(customer(2001, **{**good, "primary_phone": "720-555-0199", "notes": "Changed"}))
both("an edit", {"patched": 1})
account["7777"] = {**in_companycam(7777, 2003), "email": "2003_x@example.com"}
account["7778"] = {**in_companycam(7778, 1), "email": "someone@else.com", "name": "2003 Elm"}
save_customer(customer(2003, **good))
both("already in CompanyCam but not in the table: adopted, not duplicated", {"created": 0, "patched": 1}, settle=False)
both("a minute later", {"looked_at": 1, "patched": 1}, settle=False)
both("two minutes later", {"looked_at": 1, "patched": 0}, settle=False)
both("three minutes later", {"looked_at": 0})
account["7779"] = {**in_companycam(7779, 2004), "email": "2004_a@example.com"}; account["7780"] = {**in_companycam(7780, 2004), "email": "2004_b@example.com"}
save_customer(customer(2004, **good))
both("two records with one prefix: left alone", {"created": 0, "patched": 0})
account.pop("7780"); refuse.add("2005_bad@bad"); save_customer(customer(2005, **{**good, "primary_email": "bad@bad"}))
both("an email CompanyCam refuses", {"created": 1})
save_customer(customer(2005, **{**good, "primary_email": "bad@bad", "notes": "again"}))
both("and it isn't sent again", {"patched": 1})
save_customer(customer(2001, **{**good, "primary_phone": "720-555-0199", "notes": "Changed"}, active=False)); save_customer(customer(2006, **good, active=False))
both("switched off in QuickBooks: CompanyCam untouched", {"created": 0, "patched": 0})
save_customer(customer(2007, **{**good, "display_name": "Server error"})); save_customer(customer(2008, **good))
mark = t.one("select watermark from public.companycam_sync_state")
both("one write fails", {"failed": 1})
t.check("a failed write holds the bookmark", t.one("select watermark from public.companycam_sync_state") == mark)
save_customer(customer(2007, **good)); save_customer(customer(2009, **{**good, "display_name": "Stored differently"}))
both("CompanyCam stored something else", {"mismatched": 1})
save_customer(customer(2009, **good))
t.sql("update public.companycam_customers set repair_window_start = now() - interval '1 hour', repair_window_count = 5 where qbo_id = '2002'")
account[t.one("select companycam_id from public.companycam_customers where qbo_id = '2002'")]["name"] = "Edited by hand"
save_customer(customer(2002, **{**good, "display_name": "New Site", "parent_qbo_id": "2001", "job": True}))
both("sixth correction in a day freezes the record")
t.check("frozen", t.one("select repair_frozen_at is not null from public.companycam_customers where qbo_id = '2002'"))
account[t.one("select companycam_id from public.companycam_customers where qbo_id = '2002'")]["name"] = "Edited again"
save_customer({**by_id["1"], "qbo_id": "2002", **good, "display_name": "New Site", "parent_qbo_id": "2001", "job": True, "synced_to_supabase_at": None})
both("a frozen record is left alone", {"patched": 0})
account.pop(t.one("select companycam_id from public.companycam_customers where qbo_id = '2008'")); save_customer(customer(2008, **good))
both("deleted in CompanyCam: made again", {"created": 1})
down["on"] = True; save_customer(customer(2010, **good))
both("CompanyCam is down", {"created": 0})
down["on"] = False
save_customer(customer(2010, **good)); both("and back", {"created": 1})
for i in range(3000, 3030):
    save_customer(customer(i, **good))
both("30 new at once trips the breaker")
t.check("breaker wrote nothing", not any(c["email"].startswith("30") and c["email"][4] == "_" for c in account.values() if c.get("email", "")[:2] == "30"))
t.sql("delete from public.qbo_customers where qbo_id::int >= 3000")

# ---------------------------------------------------------------- only the cloud
t.sql("update public.companycam_sync_state set watermark = now()"); t.sql("update public.companycam_customers set repair_frozen_at = null")
save_customer(customer(2011, **good)); cloud(); cloud(); calls.clear(); out = cloud()
t.check("a handled customer isn't looked up again every minute", out.get("looked_at") == 0 and not calls, out)
n = t.one("select count(*) from cloud_sync.companycam_log where outcome = 'SUCCESS' and old is not null and sent is not null")
t.check("every write is logged with the old values", n >= 8, n)
save_customer(customer(2013, **{**good, "display_name": "Made but no answer"})); before = len(account); cloud(); outs = [cloud(), cloud()]
t.check("a create with no answer isn't repeated while CompanyCam's search lags", len(account) == before + 1 and all(o.get("created") == 0 for o in outs), outs)
hidden.clear(); out = cloud()
t.check("and the record is adopted once it shows up", len(account) == before + 1 and t.one("select companycam_id from public.companycam_customers where qbo_id = '2013'") == "8888", out)
save_customer(customer(2014, **good)); before = len(account)
t.check("the nightly check pauses the minute sync", t.one("select public.cloud_sync_server('companycam_hold')") is True and cloud().get("status") == "busy" and len(account) == before)
t.check("a second pause is refused, and the release lets it run", t.one("select public.cloud_sync_server('companycam_hold')") is False and t.one("select public.cloud_sync_server('companycam_release')") is True and cloud().get("created") == 1)
t.sql("update public.companycam_sync_state set last_run_at = now()")
save_customer(customer(2012, **good)); size = len(account)
t.check("stops for good if the server's sync wakes up", cloud().get("status") == "conflict" and cloud().get("status") == "conflict" and len(account) == size)
print("ALL PASSED" if not t.failures else f"{len(t.failures)} FAILED")
sys.exit(bool(t.failures))
