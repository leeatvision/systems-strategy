# The office server's other syncs, in the cloud

QuickBooks Online has its own folder, `../qbo-cloud-sync`. This one covers QuickBooks Time, CompanyCam, OneStep and the overnight jobs.

| Server task runs | Cloud version | Where |
|---|---|---|
| `sync_incremental.py` each minute | `qbt-sync`, job `qbt` | Supabase |
| `sync_jobcodes.py` every 2 minutes | `qbt-sync`, job `qbt_jobcodes`: only when QuickBooks Time says the list changed, plus all of it at 2:45 AM | Supabase |
| `cc_sync.py` each minute | `companycam-sync` | Supabase |
| `onestep_sync.py` each minute | `onestep-sync` | Supabase |
| `vis_timeoff_sync`, `vis_onestep_pull`, `cc_reconcile`, `reconcile`, `freeze_packets`, `onestep_recheck` | the same Python files, unchanged (`nightly/`) | GitHub Actions, started by Supabase through `start-nightly` |

Tables, log names and columns stay the same, so the daily checks and the timecard watchdog read them as before.

## Steps
1. Deploy the functions `qbt-sync` (1 file), `companycam-sync` (2 files), `onestep-sync`, `start-nightly`, all with `verify_jwt` false. They refuse every call until step 2.
2. Run `install.sql` in the SQL Editor. Every sync starts in mode `test` (OneStep: `off`) and waits for its key.
3. On the server: `cloud-keys.ps1 check`, then `copy`. Nothing on the server changes.
4. `nightly/build.sh <clones>`, then push `vis-timecard-editor`. The trial run starts at 3:20 AM Denver time, after the server's own.
5. Compare: `select * from cloud_sync.compare('qbt_timesheets')`, and the same for `qbt_schedule_events`, `qbt_gps_days`, `qbt_users`, `qbt_jobcode_tree`, `onestep_points`.
   CompanyCam: `select info from cloud_sync.jobs where name = 'companycam'`. `agree` should equal `customers`, and `would_write` should be 0.
6. Switch one sync: disable its server task (`cloud-tasks.ps1 off` does the three minute tasks of QuickBooks Time and CompanyCam), wait 3 minutes, `select cloud_sync.go_live('qbt')`. It refuses if the server ran in the last 2.5 minutes or the test copy isn't healthy.
   `go_live` first saves a copy of every table that sync writes, in schema `cloud_sync_backup` with the time in its name.
   Overnight: `select cloud_sync.save_copy('nightly')`, disable the six tasks (`cloud-tasks.ps1 off overnight` does them and OneStep), then `update cloud_sync.nightly set on_ = (name <> 'trial')`.

**Going back:** `select cloud_sync.stop('qbt')`, wait 2 minutes, enable the server task. The server carries on from the same bookmark.
CompanyCam only: if the server's task runs while the cloud one is live, the cloud one stops for good (mode `conflict`), because two copies could make duplicates.

**Undoing a CompanyCam write:** `cloud_sync.companycam_log` keeps every create and update with the old values.

## D-Tools
The two D-Tools tasks (`VIS DTC pull`, `VIS DTC cycle`) need a browser, so their Python runs on GitHub (`dtools.yml` in `vis-timecard-editor`).
`dtools.sql` (run after `install.sql`) checks each minute for work, with `dtc_cycle.py`'s own rules, and starts GitHub only then: about 5 starts a day.
- Before the switch: `cloud_sync.dtools.config` holds what `server\config.json` had (`recipients`, `report_url`), and `dtools.yml` is on `main`.
- Switch: disable both tasks (`cloud-tasks.ps1 off dtools`), check nothing in `vis_dtc_apply_queue` is `queued` or `applying`, then `update cloud_sync.dtools set mode = 'live' where one`.
- Go back: `mode = 'off'`, wait for a running D-Tools job on GitHub to finish, enable both tasks.
- See what is due: `select * from cloud_sync.dtools_due()`. What was started: `cloud_sync.dtools_starts`.

## Different from the server on purpose
- On a rate limit (429) a run stops and the next minute tries the same window, where Python waited 60 seconds.
- The job list saves only rows that changed, except at night.
- CompanyCam: a customer already found correct isn't looked up again each minute.
- A failed CompanyCam table save is reported as a mismatch and picked up on the next run.

## No duplicates in CompanyCam
CompanyCam has no unique rule of its own, so the sync protects it: one run at a time, a search for `<qbo_id>_` before every create, no second
create within 10 minutes of one that got no clear answer, a pause while the nightly check runs (the server never had one), a stop above 25
writes, and a stop for good if the server's sync wakes up. `companycam_customers` is unique on both `qbo_id` and `companycam_id`.

## Tests
`test/run.sh` runs the server's own Python beside the cloud functions against the same made-up apps and compares every row.
`test/dtools.sh` tests when D-Tools work is due and the function that starts GitHub.
`pwsh test/keys.ps1 <clones>` tests the key command. After editing `setup.sql`, run `test/make-install.sh`.

## Alerts

`alerts.sql` (run after `dtools.sql`) keeps a list of what is wrong: a sync that is live and hasn't succeeded for 30 minutes, one that stopped
because the server ran its own copy, a nightly check or overnight job that was missed, D-Tools work that failed 3 times, the main timer itself,
or a database over 400 MB (the Free plan stops at 500).
A sync that is off or testing never counts. It has its own 5-minute timer, and starts `sync-alert.yml` in vis-timecard-editor to send the email.
GitHub also starts that workflow by itself every 6 hours, to notice a database that is down or can't reach GitHub.

- One email when it starts, one a day while it lasts, one when it is over (after 15 quiet minutes).
- Who gets it: the repository variable `SYNC_ALERT_TO` in vis-timecard-editor. Nothing is sent, and the run fails, without it.
- What is wrong now: `select * from cloud_sync.problems(now(), cloud_sync.last_tick());`
- Pause: `select cron.unschedule('cloud-sync-alerts');`, and disable the workflow "Sync alert" on GitHub.

`findings.sql` (run after `dtools.sql`, before `alerts.sql`) adds what the nightly rechecks found (records they had to correct, active customers no longer in
CompanyCam, timesheets that vanished without a deletion record) and van trackers with no GPS for a day. A finding clears after the next clean check. A quiet van
repeats weekly, the rest daily. Leave a van out: `insert into cloud_sync.vans_ignored (device_id, why) values ('...', '...');`, and delete the row to watch it again.

`record-checks.sql` (run after `dtools.sql`, before `findings.sql`) checks the records once a night, at 4:50 AM Mountain in winter: doubled or missing names, customers
that don't match between QuickBooks and CompanyCam, bad job codes, time on closed codes, clock times, missing daily records, people not on the roster, vans with no driver,
new trackers and new VIS users. It only reads. `findings.sql` passes what it finds to the emails, and each one clears after the next clean night.

- What it would say now: `select * from cloud_sync.record_checks(now());` Every record behind it: `select * from cloud_sync.record_rows(now());`
- Leave a record out: `insert into cloud_sync.record_known (chk, id, why) values ('...', '...', '...');` with `chk` and `id` as `record_rows` shows them.
- Past nights: `select * from cloud_sync.record_log order by id desc;` Stop it: `select cron.unschedule('cloud-sync-records');`
- For an existing installation, apply only the `create or replace function cloud_sync.record_checks(p_now timestamptz)` statement from `record-checks.sql` to update alert wording. The next scheduled check uses it.

**Before the weekly timecard review:** `select * from timecard_data_check('2026-12-21', '2026-12-27');` The first row is CLEAR or STOP for the whole range.
STOP rows say what is wrong, VAN rows name a person and day where the phone's GPS must stand in for the van's, NOTE rows are only information.
It is only for the server key and the read-only database user, never the web.

**Weekly recheck:** the nightly row `deep` runs `nightly/deep_reconcile.py` on Sundays at 3:00 AM: the same QuickBooks Time recheck over 90 days instead of 21.
Stop it: `update cloud_sync.nightly set on_ = false where name = 'deep';`

## Nightly cleanup

`google-takeoffs.sql` and `google-warehouse.sql` (run after `google.sql`) each add one line to the same emails: Takeoffs' and Warehouse's Drive work running late. The rules are in electrical-bid-engine.

`google.sql` (run after `alerts.sql`) watches the one Google sign-in, ops@, that Drive work from the cloud depends on. Every 10 minutes it checks that the
sign-in works and that ops@ can still add files to each folder in `cloud_sync.google_folders`; the alert emails tell after about 35 minutes. Add a row for each
folder an app needs before that app switches over. Off until ops@ has signed in: `update cloud_sync.google set on_ = true, switched_at = now() where one;`

`purge.sql` (run after `dtools.sql`, before `alerts.sql`) deletes location points older than 30 days and `qbt_sync_runs` lines older than 90 days, at 4:40 AM
Mountain in winter. In the daily records (`qbt_daily_packet`) only the raw points go; the record, its times and its point count stay.
It deletes nothing at all if a date looks wrong, a table has over 10,000 rows to delete, or the numbers don't match, and the alert says so.

- What would go now: `select * from cloud_sync.purge_preview();` What went: `select * from cloud_sync.purge_log order by id desc;`
- Stop it: `select cron.unschedule('cloud-sync-purge');`
- Don't run `freeze_packets.py` by hand for days older than 30 days: it would write a new version without GPS.

## Timecard write test (passed January 2, 2027)

Can Supabase add, change and delete a timecard entry in QuickBooks Time, as Timecard Editor does? Yes. With the key `qbt-sync` uses
(Vault `cloud_sync_qbt_token`), one made-up entry was added, changed and deleted in 2.8 seconds, each step read back. The day was empty again after,
and the minute sync recorded the deletion without a warning. Not tested: a full review's batches of 50, or a backup before deleting.
`qbt-timecard-test/steps.ts` has the steps, with the person, day, job and times fixed. The live function is now an empty stub.
Test: `node --experimental-strip-types cloud-sync/qbt-timecard-test/steps.test.ts`.
