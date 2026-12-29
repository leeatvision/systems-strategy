"""Runs the office server's overnight scripts, unchanged, on GitHub Actions.

Usage: python run.py vis,companycam,qbt      (companycam-dry and qbt-deep-dry only count what would change; check only loads the scripts)

The keys come from Supabase's vault at run time and are written to .env files that vanish with the machine. The scripts'
own output names people and customers, so it is never shown here: each script's result is in its Supabase run log.
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
URL = "https://bzhgzxctgeiyznjsxube.supabase.co"
JOBS = {
    "vis": [("vis", "vis_timeoff_sync.py", "--live"), ("vis", "vis_onestep_pull.py", "--live")],
    "companycam": [("companycam", "cc_reconcile.py", "--confirm")],
    "companycam-dry": [("companycam", "cc_reconcile.py")],
    "qbt": [("qbt", "reconcile.py", "--live"), ("qbt", "freeze_packets.py", "--live"), ("qbt", "onestep_recheck.py", "--live")],
    "qbt-deep": [("qbt", "deep_reconcile.py", "--live")],
    "qbt-deep-dry": [("qbt", "deep_reconcile.py")],
}


def ask(action):
    key = os.environ["DTOOLS_SUPABASE_KEY"].strip()
    req = urllib.request.Request(f"{URL}/rest/v1/rpc/cloud_sync_server", json.dumps({"p_action": action}).encode(),
                                 {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=60))


def hold_companycam():
    """The minute sync must wait while the full check runs, or both could create the same new customer."""
    for _ in range(20):
        if ask("companycam_hold") is True:
            return True
        time.sleep(10)
    return False


def write_keys():
    key = os.environ["DTOOLS_SUPABASE_KEY"].strip()
    k = ask("nightly_keys")
    shared = {"SUPABASE_URL": URL, "SUPABASE_SERVICE_KEY": key}
    files = {
        "qbt": ({"QBT_API_TOKEN": k["qbt_token"], "ONESTEP_API_KEY": k["onestep_api_key"]}, k["onestep_private_key"]),
        "vis": ({"VIS_QBT_API_TOKEN": k["vis_qbt_token"], "ONESTEP_API_KEY": k["vis_onestep_api_key"]}, k["vis_onestep_private_key"]),
        "companycam": ({"COMPANYCAM_API_TOKEN": k["companycam_token"]}, None),
    }
    for folder, (values, pem) in files.items():
        (HERE / folder / ".env").write_text("".join(f"{n}={v}\n" for n, v in {**shared, **values}.items()))
        if pem:
            (HERE / folder / "onestep_private_key.pem").write_text(pem)


def main(jobs):
    if jobs == ["check"]:
        for script in sorted(HERE.glob("*/scripts/*.py")):
            compile(script.read_text(encoding="utf-8"), str(script), "exec")
        print("scripts load")
        return 0
    write_keys()
    failed = 0
    for job in jobs:
        if job == "companycam" and not hold_companycam():
            print("cc_reconcile.py: skipped, the minute sync didn't pause")
            failed += 1
            continue
        for folder, script, *args in JOBS[job]:
            r = subprocess.run([sys.executable, f"scripts/{script}", *args], cwd=HERE / folder, timeout=900, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8")
            failed += r.returncode != 0
            print(f"{script}: {'ok' if r.returncode == 0 else 'FAILED, see its run log in Supabase'}")
            if job.endswith("-dry"):   # counts only
                print("\n".join(re.findall(r"(?:would create|would patch|already correct|errors|window|unexplained \(discrepancies\)|returned by QBT|stored in Supabase for window|API calls):\s+\d+", r.stdout)))
            crash = re.findall(r"^(\w+(?:Error|Exception|NotFound))\b", r.stdout, re.M)
            if r.returncode and crash:
                print("  " + crash[-1])
        if job == "companycam":
            ask("companycam_release")
    return bool(failed)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1].split(",")))
