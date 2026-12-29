"""sync_incremental.py and sync_jobcodes.py write public.*; the cloud function writes cloud_sync_test.*. Both read one made-up QuickBooks Time."""
import contextlib
import io
import json
import os
import random
import sys
from datetime import datetime, timedelta, timezone

import common as t

sys.path.insert(0, os.path.join(os.environ["REPOS"], "qbt-supabase", "scripts"))
import qbt_common as q  # noqa: E402
import sync_incremental  # noqa: E402
import sync_jobcodes  # noqa: E402

random.seed(7)
NOW = datetime.now(timezone.utc).replace(microsecond=0)
iso = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S+00:00")  # noqa: E731
stamp = [NOW - timedelta(hours=6)]


def tick():
    stamp[0] += timedelta(seconds=7)
    return iso(stamp[0])


# ---------------------------------------------------------------- made-up QuickBooks Time
users = {i: {"id": i, "first_name": f"First{i}", "last_name": None if i == 103 else f"Last{i} ", "group_id": "7" if i % 2 else 0, "active": True,
             "employee_number": i % 3, "payroll_id": "" if i % 2 else f"P{i}", "hire_date": "0000-00-00" if i % 2 else "2020-02-03", "term_date": "",
             "submitted_to": "2026-12-20", "approved_to": None, "last_active": "", "last_modified": iso(NOW - timedelta(days=9))} for i in range(101, 113)}
jobs = {5512437: ("Holiday", "pto", 0), 28371986: ("Paid Time Off", "pto", 0), 5512435: ("Vacation", "pto", 0), 44709640: ("Unpaid Time Off", "unpaid_time_off", 0)}
for b in range(1, 9):
    jobs[b * 1000] = (f"Builder {b}", "regular", 0)
    for s in range(1, 15):
        jobs[b * 1000 + s] = (f"Site {s} – ünïcode" if s == 3 else f"Site {s}", "regular", b * 1000)
jobs[1500] = ("Phase A", "regular", 1003)
jobcodes = {i: {"id": i, "name": n, "type": ty, "parent_id": p, "active": i % 17 != 0, "has_children": p == 0, "short_code": "",
                "last_modified": iso(NOW - timedelta(days=40)), "locations": [], "billable_rate": 0.0} for i, (n, ty, p) in jobs.items()}
sheets, deleted, events, points = {}, {}, {}, {}
bad_token = [False]


def add_sheet(i, **kw):
    start = NOW - timedelta(days=random.randint(1, 18), hours=random.randint(0, 9), minutes=random.randint(0, 59))
    local = start.astimezone(q.COMPANY_TZ)
    manual = i % 11 == 0
    sheets[i] = {"id": i, "user_id": random.choice(list(users)), "jobcode_id": random.choice(list(jobs)), "date": local.date().isoformat(),
                 "start": "" if manual else local.isoformat(), "end": "" if manual else (local + timedelta(hours=8)).isoformat(), "duration": 28800,
                 "type": "manual" if manual else "regular", "state": "SUBMITTED", "on_the_clock": False, "locked": i % 2, "notes": f"note {i} – é", "location": "(39.5, -104.9)",
                 "tz": -7, "tz_str": "tsMT", "customfields": random.choice(["", [], {"19142": "Item 1"}, {}]), "created_by_user_id": 101,
                 "attached_files": [], "last_modified": tick(), **kw}


def add_event(i, **kw):
    start = (NOW + timedelta(days=random.randint(-5, 9))).astimezone(q.COMPANY_TZ).replace(hour=7, minute=0, second=0)
    events[i] = {"id": i, "schedule_calendar_id": 62239, "jobcode_id": random.choice([0, *list(jobs)[4:]]), "assigned_user_ids": random.choice([[101, 102], "103,104", "", [], [999]]),
                 "title": "Rough in", "notes": "https://app.companycam.com/projects/1", "location": "", "start": start.isoformat(), "end": (start + timedelta(hours=9)).isoformat(),
                 "all_day": False, "active": True, "draft": i % 5 == 0, "timezone": "America/Denver", "last_modified": tick(), **kw}


def add_point(i, when, user=101, **kw):
    points[i] = {"id": i, "user_id": user, "created": iso(when), "latitude": 39.5, "longitude": -104.0 - i / 1e4, "accuracy": 3.8, "speed": 0.0, "heading": 0,
                 "source": "gps", "last_modified": tick(), **kw}


for n in range(1, 260):
    add_sheet(n)
for n in range(1, 70):
    add_event(n)
for n in random.sample(range(1, 900), 800):  # ids out of order, several points in the same second, some late in the evening
    add_point(n, NOW - timedelta(days=random.randint(0, 5), minutes=random.randint(0, 1400)), user=random.choice([101, 102, 103, 555]))
newest = lambda d: max((r["last_modified"] for r in d.values()), default=None)  # noqa: E731
marks = {}


def answer(method, path, p, body, headers):
    if bad_token[0]:
        return 402, {"error": {"code": 402, "message": "Payment required"}}
    name = path.strip("/")
    if name == "last_modified_timestamps":
        live = {"timesheets": newest(sheets), "timesheets_deleted": newest(deleted), "schedule_events": newest(events), "geolocations": newest(points),
                "users": newest(users), "jobcodes": newest(jobcodes), **marks}
        return 200, {"results": {name: {k: live[k] for k in p["endpoints"].split(",")}}}
    rows = {"timesheets": sheets, "timesheets_deleted": deleted, "schedule_events": events, "geolocations": points, "users": users, "jobcodes": jobcodes}[name]
    out = list(rows.values())
    field = "created" if "modified_before" in p else "last_modified"   # the scripts read whole GPS days by time window
    for k in ("modified_since", "modified_before"):
        if k in p:
            assert "." not in p[k], "QuickBooks Time refuses fractions of a second"
            edge = datetime.fromisoformat(p[k])
            out = [r for r in out if (datetime.fromisoformat(r[field]) >= edge) == (k == "modified_since")]
    if "ids" in p:
        out = [r for r in out if str(r["id"]) in p["ids"].split(",")]
    if p.get("active") == "yes":
        out = [r for r in out if r["active"]]
    size, page = 40, int(p["page"])   # small pages, so every read takes several
    chunk = out[(page - 1) * size:page * size]
    return 200, {"results": {name: {str(r["id"]): r for r in chunk} if chunk else []}, "more": page * size < len(out)}


t.serve(5611, answer)


# ---------------------------------------------------------------- the server's scripts, pointed at the made-up apps
class Client:
    def select(self, table, columns="*", filters=None, label=None):
        return t.rest_select(table, {**(filters or {}), "select": columns})

    def upsert(self, table, rows, on_conflict, label=None):
        t.rest_write(table, rows, on_conflict)
        return len(rows)

    def insert(self, table, row, label=None):
        t.rest_write(table, row)


q.BASE_URL, q.PAGE_DELAY_SECONDS = "http://localhost:5611", 0
q.load_env = lambda: {"QBT_API_TOKEN": "tok"}
q.supabase_client = lambda env: Client()


def python(script):
    sys.argv = [script.__name__, "--live"]
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            script.main()
        except RuntimeError:
            pass


for i in list(users)[:9]:
    t.sql("insert into public.qbt_roster values (%s, %s, %s, 'phone')", i, f"Roster {i}", i != 105)
t.sql(open(os.environ["SETUP"]).read())
KEYS = {"qbt_timesheets": "timesheet_id", "qbt_schedule_events": "event_id", "qbt_gps_days": "user_id", "qbt_users": "user_id", "qbt_jobcodes": "jobcode_id"}


def same(label, table):
    r = t.sql("select * from cloud_sync.compare(%s)", table)[0]
    n = t.one(f"select count(*) from public.{table}")
    t.check(f"{label}: {table} matches ({n} rows)", r["in_both"] == r["same"] == n and not r["only_cloud"], r)


def last_run(schema, script):
    r = t.sql(f"select status, endpoints_changed, records_upserted, records_deleted, details, error_text from {schema}.qbt_sync_runs where script_name = %s order by run_id desc limit 1", script)
    return r[0] if r else None


def both(label):
    python(sync_incremental)
    out = t.call(5613, {"job": "qbt"})
    t.check(f"{label}: cloud run finished", out.get("ok") is True, out)
    for table in KEYS:
        same(label, table)
    s, c = last_run("public", "sync_incremental"), last_run("cloud_sync_test", "sync_incremental")
    t.check(f"{label}: run log matches", s == c, (s, c))
    s, c = (t.sql(f"select watermarks, fetched_through, consecutive_failures from {x}.qbt_sync_state where script_name = 'sync_incremental'")[0] for x in ("public", "cloud_sync_test"))
    drift = [k for k in s["fetched_through"] if abs(datetime.fromisoformat(s["fetched_through"][k]) - datetime.fromisoformat(c["fetched_through"][k])) > timedelta(seconds=30)]
    t.check(f"{label}: bookmarks match", s["watermarks"] == c["watermarks"] and s["fetched_through"].keys() == c["fetched_through"].keys() and not drift, (s, c))


t.check("wrong call key is refused", t.call(5613, {"job": "qbt"}, "x" * 64) == {"http": 403})
t.check("does nothing without the QuickBooks Time key", t.call(5613, {"job": "qbt"}) == {"ok": False, "status": "no key yet"})
t.sql("select public.cloud_sync_server('keys', '{\"qbt_token\": \"tok\"}')")
try:
    t.sql("select public.cloud_sync_server('keys', '{\"other\": \"x\"}')"); t.check("unknown key name is refused", False)
except Exception:
    t.check("unknown key name is refused", True)

both("first run")
t.check("first run read everything", t.one("select count(*) from cloud_sync_test.qbt_timesheets") == 259)
both("nothing changed")
runs = t.one("select count(*) from cloud_sync_test.qbt_sync_runs")
t.check("a quiet run writes no log row", runs == 1, runs)

# edits, new records, a jobcode never seen, a deletion that moves the mark backwards
sheets[5].update(notes="changed", last_modified=tick()); add_sheet(300)
jobcodes[9001] = {**jobcodes[1001], "id": 9001, "name": "Brand new", "parent_id": 2000, "last_modified": tick()}
add_sheet(301, jobcode_id=9001); add_event(71, jobcode_id=9001); events[3].update(active=False, last_modified=tick())
d = sheets.pop(7); deleted[7] = {**d, "last_modified": tick()}
marks["timesheets"] = iso(NOW - timedelta(days=3))
both("edits and a deletion")
t.check("deleted timesheet is kept and marked", t.one("select is_deleted from cloud_sync_test.qbt_timesheets where timesheet_id = 7"))
marks["timesheets"] = iso(NOW - timedelta(days=2))
stored = t.one("select fetched_through ->> 'timesheets' from public.qbt_sync_state")
both("mark moved, nothing returned")
del marks["timesheets"]

for n in range(1000, 1030):
    add_point(n, NOW - timedelta(days=1, minutes=n - 1000), last_modified=iso(datetime.now(timezone.utc)))
both("new GPS points")
users[104].update(active=False, last_modified=iso(datetime.now(timezone.utc))); users.pop(106)
users[130] = {**users[101], "id": 130, "first_name": "New", "last_modified": iso(datetime.now(timezone.utc))}
both("someone deactivated, someone gone, someone new")
t.check("deactivated person is inactive", t.one("select active from cloud_sync_test.qbt_users where user_id = 104") is False)

before = t.sql("select watermarks, fetched_through from cloud_sync_test.qbt_sync_state")
bad_token[0] = True
out = t.call(5613, {"job": "qbt"})
t.check("an error is reported, logged, and moves no bookmark", out.get("ok") is False and last_run("cloud_sync_test", "sync_incremental")["status"] == "error"
        and t.sql("select watermarks, fetched_through from cloud_sync_test.qbt_sync_state") == before and t.one("select failures from cloud_sync.jobs where name = 'qbt'") == 1, out)
bad_token[0] = False

# ---------------------------------------------------------------- job list
def both_jobs(label, saved=None):
    python(sync_jobcodes)
    out = t.call(5613, {"job": "qbt_jobcodes"})
    t.check(f"{label}: cloud run finished", out.get("ok") is True, out)
    same(label, "qbt_jobcode_tree")
    s, c = last_run("public", "sync_jobcodes"), last_run("cloud_sync_test", "sync_jobcodes")
    t.check(f"{label}: run log matches", s["status"] == c["status"] and s["details"] == c["details"], (s, c))
    if saved is not None:
        t.check(f"{label}: saved only what changed", c["records_upserted"] == saved, c["records_upserted"])


due = lambda: t.one("select cloud_sync.jobcodes_due()")  # noqa: E731
t.call(5613, {"job": "qbt"})
t.check("job list is due at first", due())
both_jobs("job list, first run")
t.check("then not due again", not due())
jobcodes[1003].update(name="Renamed site", last_modified=tick()); jobcodes[2002].update(active=False, last_modified=tick())
jobcodes[9002] = {**jobcodes[9001], "id": 9002, "name": "Site 5", "last_modified": iso(datetime.now(timezone.utc))}
t.call(5613, {"job": "qbt"})
t.check("due when QuickBooks Time says it changed", due())
both_jobs("job list, renamed parent, archived, duplicate name", saved=4)
gone = jobcodes.pop(3005); jobcodes[2003].update(name="Bad=>name", last_modified=iso(datetime.now(timezone.utc)))
both_jobs("job list, one vanished, one unusable name", saved=2)
jobcodes[3005] = gone
both_jobs("job list, vanished one is back", saved=1)
t.sql("update cloud_sync.jobs set info = info || '{\"full_at\": \"2026-01-01T00:00:00Z\"}' where name = 'qbt_jobcodes'")
hour = t.one("select (now() at time zone 'America/Denver')::time >= '02:45'")
t.check("nightly full read is due after 2:45 AM", due() == hour)
both_jobs("job list, nightly", saved=len(jobcodes) if hour else 0)
kept = dict(jobcodes)
for i in [i for i in list(jobcodes) if i % 1000 and i < 9000 and i not in (1003, 1500)][:30]:
    jobcodes.pop(i)
n = t.one("select count(*) from cloud_sync_test.qbt_jobcode_tree where missing_since is null")
out = t.call(5613, {"job": "qbt_jobcodes"})
t.check("a partial list is refused and changes nothing", out.get("ok") is False and n == t.one("select count(*) from cloud_sync_test.qbt_jobcode_tree where missing_since is null"), out)
t.check("a failed job list waits 5 minutes", not due())
jobcodes.clear(); jobcodes.update(kept)

# ---------------------------------------------------------------- switching
go = lambda job: t.one("select cloud_sync.go_live(%s)", job)  # noqa: E731
t.check("no switch while the server is still running", "server ran" in go("qbt"), go("qbt"))
t.sql("update public.qbt_sync_state set last_run_at = now() - interval '3 minutes'")
frozen = {x: t.sql(f"select * from cloud_sync_test.{x} order by 1") for x in KEYS}
t.check("switches once the server is quiet", go("qbt") == "live")
sheets[9].update(notes="after the switch", last_modified=iso(datetime.now(timezone.utc)))
out = t.call(5613, {"job": "qbt"})
t.check("live run writes the live table from the server's bookmark", out.get("mode") == "live" and t.one("select notes from public.qbt_timesheets where timesheet_id = 9") == "after the switch"
        and out["changed"] < 60, out)
t.check("and leaves the test tables alone", all(t.sql(f"select * from cloud_sync_test.{x} order by 1") == v for x, v in frozen.items()))
t.sql("update cloud_sync.jobs set held_until = now() + interval '1 minute' where name = 'qbt'")
t.check("two runs never overlap", t.call(5613, {"job": "qbt"}).get("status") == "busy")
t.sql("update cloud_sync.jobs set held_until = null where name = 'qbt'")
t.check("stop turns it off", t.one("select cloud_sync.stop('qbt')") == "stopped" and t.call(5613, {"job": "qbt"}).get("status") == "off")
python(sync_incremental)
t.check("the server carries on after a go-back", last_run("public", "sync_incremental")["status"] in ("ok", "warning"))
print("ALL PASSED" if not t.failures else f"{len(t.failures)} FAILED")
sys.exit(bool(t.failures))
