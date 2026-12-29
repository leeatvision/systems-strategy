"""onestep_sync.py writes public.*; the cloud function writes cloud_sync_test.*. Both read one made-up OneStep account."""
import contextlib
import io
import os
import random
import sys
from datetime import datetime, timedelta, timezone

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

import common as t

sys.path.insert(0, os.path.join(os.environ["REPOS"], "qbt-supabase", "scripts"))
import onestep_common as oc  # noqa: E402
import onestep_sync  # noqa: E402
import qbt_common as q  # noqa: E402

random.seed(5)
key = rsa.generate_private_key(65537, 2048)
pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()).decode()
NOW = datetime.now(timezone.utc)
fine = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S.%f") + "789Z"  # nanoseconds, as OneStep sends  # noqa: E731
vans = {d: {"device_id": d, "display_name": f"Van {d}", "factory_id": f"f{d}", "make": "Ford", "model": None, "active_state": "inactive" if d == "D" else "active", "dt_tracker": fine(NOW)} for d in "ABCDX"}
points, state, n = {d: [] for d in "ABCDXN"}, {"status": 200, "swap": False}, [0]
pick = random.choice


def add(device, received, **kw):
    n[0] += 1
    points[device].append({"device_point_id": f"p{n[0]:05}", "device_id": device, "dt_server": fine(received), "dt_tracker": fine(received - timedelta(seconds=random.randint(1, 90))), "lat": 39.5 + n[0] / 1e5, "lng": str(-104.9),
        "angle": 12.5, "device_point_detail": {"speed": pick([{"value": 10, "unit": "km/h"}, {"value": "7.5", "unit": "mph"}, {"value": 1, "unit": "knots"}, {}, None]), "altitude": pick([{"value": 1600.5, "unit": "m"}, {"value": 1, "unit": "ft"}]),
        "heading": pick([None, 0.5, 1.5, 2.5, 359.6, 400, "88"]), "num_satellites": pick([None, 9, "11", 7.9]), "hdop": pick([0.8, "1.2", ""]), "acc": pick([True, False, None, "1"]), "last_known_loc": pick([None, True, "0"]), "predicted": pick(["1", False]),
        "historic": pick([True, None])}, "device_state": pick([{"drive_status": "driving", "drive_status_id": "7"}, {}, None]), "params": pick([{"last_known_loc": "true"}, None]), **kw})


for d in "ABCDX":
    for i in range(120):
        add(d, NOW - timedelta(minutes=70) + timedelta(seconds=35 * i))
add("A", NOW - timedelta(seconds=3), lat=0, lng=0); add("A", NOW - timedelta(seconds=2), dt_tracker=""); add("B", NOW - timedelta(seconds=1), lat=None)


def answer(method, path, p, body, headers):
    claims = jwt.decode(headers["Authorization"][7:], key.public_key(), algorithms=["RS256"])
    assert claims["access_token"] == "api", claims
    if state["status"] != 200:
        return state["status"], {"error": "x"}
    if path == "/device-info":
        return 200, list(vans.values())
    lists = []
    for d in WANTED[0]:
        got = [x for x in points[d] if p["dt_server_from"] <= x["dt_server"][:19] + "Z" and x["dt_server"][:19] + "Z" <= p["dt_server_to"]]
        lists.append({"result_list": sorted(got, key=lambda x: x["dt_server"])[:int(p["limit"])]})
    if state["swap"]:
        lists[0]["result_list"].append(points["X"][0])
    return 200, {"device_list": lists}


# parse_qs in common.py keeps the first of a repeated name, so the list of vans is worked out here
WANTED = [["A", "B", "C"]]
t.serve(5615, answer)


class Client:
    def select(self, table, columns="*", filters=None, label=None):
        return t.rest_select(table, {**(filters or {}), "select": columns})

    def upsert(self, table, rows, on_conflict, label=None):
        t.rest_write(table, rows, on_conflict)
        return len(rows)

    def insert(self, table, row, label=None):
        t.rest_write(table, row)


pem_file = os.path.join(os.environ.get("TMPDIR", "/tmp"), f"onestep-test-{os.getpid()}.pem")
open(pem_file, "w").write(pem)
oc.BASE_URL, oc.MAX_POINTS, oc.PRIVATE_KEY_PATH = "http://localhost:5615", 300, oc.Path(pem_file) if hasattr(oc, "Path") else __import__("pathlib").Path(pem_file)
q.load_env = lambda: {"ONESTEP_API_KEY": "api"}
q.supabase_client = lambda env: Client()


def python():
    sys.argv = ["onestep_sync", "--live"]
    with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
        try:
            onestep_sync.main()
        except RuntimeError:
            pass


t.sql("insert into public.onestep_devices (device_id, tracking) values ('A', 'tracked'), ('B', 'tracked'), ('C', 'tracked'), ('D', 'tracked'), ('X', 'excluded')")
t.sql(open(os.environ["SETUP"]).read())
t.sql("select public.cloud_sync_server('keys', %s)", __import__("json").dumps({"onestep_api_key": "api", "onestep_private_key": pem.replace("\n", "\r\n")}))
cloud = lambda: t.call(5616, {"job": "onestep"})  # noqa: E731
t.check("off until it is turned on", cloud().get("status") == "off")
t.sql("update cloud_sync.jobs set mode = 'test' where name = 'onestep'")


def last(schema):
    rows = t.sql(f"select status, records_upserted, api_calls, details - 'window_from' - 'window_to' as details, error_text is not null as error from {schema}.qbt_sync_runs order by run_id desc limit 1")
    return rows[0] if rows else None


def both(label):
    python(); out = cloud()
    for table in ("onestep_points", "onestep_devices"):
        r = t.sql("select * from cloud_sync.compare(%s)", table)[0]; size = t.one(f"select count(*) from public.{table}")
        t.check(f"{label}: {table} matches ({size} rows)", r["in_both"] == r["same"] == size and not r["only_cloud"], r)
    s, c = last("public"), last("cloud_sync_test")
    t.check(f"{label}: run log matches", s == c, (s, c, out))
    s, c = (t.sql(f"select (fetched_through ->> 'dt_server')::timestamptz as b, consecutive_failures, last_error is null as fine from {x}.qbt_sync_state where script_name = 'onestep_sync'")[0] for x in ("public", "cloud_sync_test"))
    t.check(f"{label}: bookmark matches", abs(s.pop("b") - c.pop("b")) < timedelta(seconds=5) and s == c, (s, c))
    return out


both("first hour")
add("B", datetime.now(timezone.utc)); both("a new point")
vans["N"] = {**vans["A"], "device_id": "N", "display_name": "New van"}; WANTED[0] = ["A", "B", "C", "N"]; vans.pop("D")
both("a new van, and one no longer listed")
for x in ("public", "cloud_sync_test"):   # the server was off for a day
    t.sql(f"update {x}.qbt_sync_state set fetched_through = jsonb_build_object('dt_server', now() - interval '1 day')")
for i in range(700):
    points["C"].insert(0, None); points["C"].pop(0); add("C", NOW - timedelta(hours=20) + timedelta(seconds=60 * i))
both("catching up past the limit"); both("catching up, second run"); both("catching up, third run")
state["status"] = 500; both("OneStep is down"); state["status"] = 200
both("and back")
state["swap"] = True; size = t.one("select count(*) from cloud_sync_test.onestep_points"); out = cloud(); state["swap"] = False
t.check("points of another van are refused", out.get("ok") is False and size == t.one("select count(*) from cloud_sync_test.onestep_points"), out)
cloud(); t.sql("update public.qbt_sync_state set last_run_at = now() - interval '5 minutes'")
t.check("switches", t.one("select cloud_sync.go_live('onestep')") == "live")
t.sql("update public.onestep_devices set tracking = 'excluded', tracking_note = 'mine' where device_id = 'B'"); WANTED[0] = ["A", "C", "N"]
add("A", datetime.now(timezone.utc)); newest = f"p{n[0]:05}"; out = cloud()
t.check("live run saves to the live table and keeps the van settings", out.get("mode") == "live" and t.one("select count(*) from public.onestep_points where device_point_id = %s", newest) == 1
        and t.one("select tracking || tracking_note from public.onestep_devices where device_id = 'B'") == "excludedmine", out)

# ---------------------------------------------------------------- the overnight timer, which lives in the same setup
due = lambda: t.one("select cloud_sync.nightly_due(n) from cloud_sync.nightly n where name = 'trial'")  # noqa: E731
clock = lambda minutes: t.sql("update cloud_sync.nightly set run_at = (now() at time zone 'America/Denver' - %s * interval '1 minute')::time where name = 'trial'", minutes)  # noqa: E731
clock(5); t.check("overnight run is due after its time", due())
t.sql("update cloud_sync.nightly set tried_at = now()"); t.check("not twice in 5 minutes", not due())
t.sql("update cloud_sync.nightly set tried_at = null, started_at = now()"); t.check("not twice a day", not due())
t.sql("update cloud_sync.nightly set started_at = null"); clock(65); t.check("not hours late", not due())
clock(5); t.sql("select public.cloud_sync_server('keys', '{\"qbt_token\": \"x\"}')"); t.sql("select cloud_sync.tick()")
t.check("the timer starts it", t.one("select tried_at is not null from cloud_sync.nightly where name = 'trial'"))
os.unlink(pem_file)
print("ALL PASSED" if not t.failures else f"{len(t.failures)} FAILED")
sys.exit(bool(t.failures))
