// QuickBooks Time -> Supabase. Cloud version of sync_incremental.py (job "qbt") and sync_jobcodes.py (job "qbt_jobcodes").
// Reads QuickBooks Time only (GET). In mode 'test' it writes to schema cloud_sync_test, in mode 'live' to public.
// Table names, log names, texts and rules match the Python scripts, so the daily checks read the same things.
import postgres from "npm:postgres@3.4.7";

const env = (name: string, fallback: string) => Deno.env.get(name) ?? fallback;
const sql = postgres(env("SUPABASE_DB_URL", ""), { max: 2, prepare: false, idle_timeout: 5 });
const API = env("QBT_SYNC_API_URL", "https://rest.tsheets.com/api/v1");
const JOB_MS = Number(env("CLOUD_SYNC_JOB_MS", "110000")); // a run gives up before its 150-second turn runs out
const PAGE_DELAY_MS = Number(env("QBT_SYNC_PAGE_DELAY_MS", "250"));
const MAX_PAGES = 200, SCHEDULE_CALENDAR_ID = "62239", ZONE = "America/Denver";
const WATCHED = ["timesheets", "timesheets_deleted", "schedule_events", "geolocations", "users"];
const FIRST_RUN_DAYS: Record<string, number> = { timesheets: 21, timesheets_deleted: 21, schedule_events: 21, geolocations: 7 };
const TIME_OFF: Record<number, [string, string]> = {
  5512437: ["Holiday", "pto"], 28371986: ["Paid Time Off", "pto"], 5512435: ["Vacation", "pto"], 44709640: ["Unpaid Time Off", "unpaid_time_off"],
};

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
type Mode = "test" | "live";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ values, as qbt_common.py reads them
const orNull = (v: unknown) => v === undefined ? null : v;
const isEmpty = (v: unknown) => !v || (Array.isArray(v) ? !v.length : typeof v === "object" && !Object.keys(v!).length);
const int = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "string" ? (/^\s*[+-]?\d+\s*$/.test(v) ? Number(v) : NaN) : Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};
const time = (v: unknown): string | null => typeof v === "string" && /^\d{4}-\d\d-\d\d/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null;
// QuickBooks Time says 0000-00-00 for a date that isn't set
const date = (v: unknown): string | null => typeof v === "string" && !v.startsWith("0000") && !Number.isNaN(Date.parse(v.slice(0, 10))) ? v.slice(0, 10) : null;
const idList = (v: unknown): number[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : []).filter((x) => String(x).trim()).map(Number);
// text and lists written the way Python prints them, so log entries read as before
const py = (v: unknown) => v == null ? "None" : typeof v !== "string" ? String(v)
  : v.includes("'") && !v.includes('"') ? `"${v}"` : `'${v.replaceAll("'", "\\'")}'`;
const pyList = (v: unknown[]) => `[${v.map(py).join(", ")}]`;

const denver = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "longOffset" });
// Denver time with its offset and no fractions: QuickBooks Time refuses fractions of a second
function denverIso(d: Date): string {
  const p = Object.fromEntries(denver.formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${p.timeZoneName.replace("GMT", "")}`;
}
const denverDay = (() => {
  const seen = new Map<string, string>(); // offsets change on the hour, so one lookup per hour is enough
  return (v: unknown): string | null => {
    const t = time(v);
    if (!t) return null;
    const hour = t.slice(0, 13) + t.slice(19);
    if (!seen.has(hour)) seen.set(hour, denverIso(new Date(t)).slice(0, 10));
    return seen.get(hour)!;
  };
})();
function denverMidnight(day: string, plusDays = 0): string {
  const noon = new Date(`${day}T19:00:00Z`);
  noon.setUTCDate(noon.getUTCDate() + plusDays);
  const target = noon.toISOString().slice(0, 10);
  return ["-06:00", "-07:00"].map((o) => denverIso(new Date(`${target}T00:00:00${o}`))).find((s) => s.startsWith(`${target}T00:00:00`))!;
}

// ------------------------------------------------------------------ one QuickBooks Time record -> one row
const name = (u: Obj) => `${u.first_name || ""} ${u.last_name || ""}`.trim();
const userRow = (u: Obj): Obj => ({
  user_id: u.id, first_name: orNull(u.first_name), last_name: orNull(u.last_name), display_name: name(u), group_id: int(u.group_id),
  active: !!u.active, employee_number: String(u.employee_number || "") || null, payroll_id: String(u.payroll_id || "") || null,
  hire_date: date(u.hire_date), term_date: date(u.term_date), submitted_to: date(u.submitted_to), approved_to: date(u.approved_to),
  last_active: time(u.last_active), qbt_last_modified: time(u.last_modified), raw: u,
});
const jobcodeRow = (j: Obj, parent: string | null): Obj => ({
  jobcode_id: j.id, parent_id: int(j.parent_id), name: orNull(j.name), parent_name: parent, full_path: parent ? `${parent}:${j.name}` : orNull(j.name),
  jobcode_type: orNull(j.type), active: !!j.active, has_children: !!j.has_children, short_code: orNull(j.short_code),
  qbt_last_modified: time(j.last_modified), raw: j,
});
const timesheetRow = (s: Obj, names: Map<number, string>, paths: Map<number, string>, deleted: string | null): Obj => ({
  timesheet_id: s.id, user_id: s.user_id, display_name: names.get(s.user_id) ?? null, jobcode_id: int(s.jobcode_id),
  jobcode_path: paths.get(int(s.jobcode_id)!) ?? null, work_date: date(s.date), start_at: time(s.start), end_at: time(s.end),
  start_raw: orNull(s.start), end_raw: orNull(s.end), duration_seconds: int(s.duration), timesheet_type: orNull(s.type), state: orNull(s.state),
  on_the_clock: !!s.on_the_clock, locked: int(s.locked) ?? 0, notes: orNull(s.notes), location: orNull(s.location), tz_offset: int(s.tz),
  tz_str: orNull(s.tz_str), customfields: isEmpty(s.customfields) ? {} : s.customfields, created_by_user_id: int(s.created_by_user_id),
  created_by_name: names.get(int(s.created_by_user_id)!) ?? null, is_deleted: !!deleted, deleted_detected_at: deleted,
  qbt_last_modified: time(s.last_modified), raw: s,
});
const scheduleRow = (e: Obj, names: Map<number, string>, paths: Map<number, string>): Obj => {
  const users = idList(e.assigned_user_ids), jobcode = int(e.jobcode_id);
  return {
    event_id: e.id, schedule_calendar_id: int(e.schedule_calendar_id), jobcode_id: jobcode, jobcode_path: paths.get(jobcode!) ?? null,
    assigned_user_ids: users, assigned_user_names: users.map((u) => names.get(u) || `UNKNOWN (${u})`), title: orNull(e.title), notes: orNull(e.notes),
    location: orNull(e.location), start_at: time(e.start), end_at: time(e.end), work_date: typeof e.start === "string" && e.start ? e.start.slice(0, 10) : null,
    all_day: !!e.all_day, active: !!e.active, draft: !!e.draft, is_time_off: !jobcode, event_timezone: orNull(e.timezone),
    qbt_last_modified: time(e.last_modified), raw: e,
  };
};
// One row per person per day. Needs every point of the days involved.
function gpsDayRows(points: Obj[], names: Map<number, string>): Obj[] {
  const groups = new Map<string, Obj[]>();
  for (const p of points) {
    const day = denverDay(p.created);
    if (!day) continue;
    const k = `${p.user_id} ${day}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(p);
  }
  return [...groups].map(([k, day]) => {
    const [user, work_date] = k.split(" ");
    day.sort((a, b) => a.created < b.created ? -1 : a.created > b.created ? 1 : 0);
    const times = day.map((p) => Date.parse(p.created));
    const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000);
    return { user_id: Number(user), display_name: names.get(Number(user)) ?? null, work_date, point_count: day.length,
      first_point_at: day[0].created, last_point_at: day.at(-1)!.created, max_gap_seconds: gaps.length ? Math.trunc(Math.max(...gaps)) : null, points: day };
  });
}

// ------------------------------------------------------------------ one run
class Run {
  id = crypto.randomUUID();
  started = new Date();
  end = Date.now() + JOB_MS;
  calls = 0;
  warnings: string[] = [];
  info: Obj = {};
  constructor(readonly job: string, readonly mode: Mode, readonly token: string) {}
  table = (t: string) => sql(`${this.mode === "live" ? "public" : "cloud_sync_test"}.${t}`);

  async get(endpoint: string, params: Obj, label: string): Promise<{ body: Obj; text: string }> {
    const left = Math.min(60_000, this.end - Date.now());
    if (left <= 0) throw new Error("out of time; the next run tries again");
    const res = await fetch(`${API}/${endpoint}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(left) });
    this.calls++;
    const text = await res.text();
    // no waiting on 429: this run stops, nothing is saved, and the next one tries the same window
    if (!res.ok) throw new Error(`[${label}] HTTP ${res.status} from ${endpoint}\n  body: ${text.slice(0, 300)}`);
    try { return { body: JSON.parse(text), text }; } catch { throw new Error(`[${label}] Non-JSON response from ${endpoint}`); }
  }

  // Every page, in the order QuickBooks Time listed the records (JavaScript would sort the numeric ids).
  async all(endpoint: string, params: Obj, label: string): Promise<Obj[]> {
    const out = new Map<string, Obj>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { body, text } = await this.get(endpoint, { ...params, supplemental_data: "no", limit: "200", page: String(page) }, `${label} p${page}`);
      const found = body.results?.[endpoint];
      if (found && typeof found === "object" && !Array.isArray(found)) {
        for (const [, id] of text.matchAll(/"(\d+)"\s*:\s*\{/g)) if (found[id]) out.set(id, found[id]);
        for (const id of Object.keys(found)) out.set(id, found[id]);
      }
      if (!body.more) return [...out.values()];
      await sleep(PAGE_DELAY_MS);
    }
    throw new Error(`[${label}] Exceeded ${MAX_PAGES} pages. Refusing to continue with partial data.`);
  }

  mine = (tx: postgres.TransactionSql) => tx`select cloud_sync.still_mine(${this.job}, ${this.id}, ${this.mode})`;

  async upsert(tx: postgres.TransactionSql, table: string, key: string[], rows: Obj[]): Promise<number> {
    for (let i = 0; i < rows.length; i += 500) {
      const cols = Object.keys(rows[0]).map((c) => `"${c}"`), sets = cols.filter((c) => !key.includes(c.slice(1, -1)));
      await tx`insert into ${this.table(table)} (${tx.unsafe(cols.join(", "))}, synced_at)
        select ${tx.unsafe(cols.join(", "))}, ${this.started} from jsonb_populate_recordset(null::${this.table(table)}, ${tx.json(rows.slice(i, i + 500))})
        on conflict (${tx(key)}) do update set ${tx.unsafe([...sets, '"synced_at"'].map((c) => `${c} = excluded.${c}`).join(", "))}`;
    }
    return rows.length;
  }

  logRun = (tx: postgres.TransactionSql | typeof sql, script: string, type: string, r: Obj) =>
    tx`insert into ${this.table("qbt_sync_runs")} ${tx({ script_name: script, run_type: type, started_at: this.started, ended_at: new Date(), api_calls: this.calls, ...r } as Obj)}`;

  // ---------------------------------------------------------------- the minute sync
  async minute() {
    const [state] = await sql`select watermarks, fetched_through from ${this.table("qbt_sync_state")} where script_name = 'sync_incremental'`;
    const stored: Obj = state?.watermarks ?? {}, through: Obj = state?.fetched_through ?? {};
    const { body } = await this.get("last_modified_timestamps", { endpoints: [...WATCHED, "jobcodes"].join(",") }, "watermarks");
    const { jobcodes = null, ...reported }: Obj = body.results?.last_modified_timestamps ?? {};
    this.info = { jobcodes_mark: jobcodes };
    // "different", never "later": a deletion can move the timesheets mark backwards
    const changed = WATCHED.filter((n) => (reported[n] ?? null) !== (stored[n] ?? null));
    const saveState = async (tx: postgres.TransactionSql, extra: Obj) => {
      const row = { script_name: "sync_incremental", watermarks: tx.json(reported), last_run_at: this.started, consecutive_failures: 0, last_error: null, updated_at: new Date(), ...extra } as Obj;
      await tx`insert into ${this.table("qbt_sync_state")} ${tx(row)} on conflict (script_name) do update set ${tx(row)}`;
    };
    if (!changed.length) {
      await sql.begin(async (tx) => { await this.mine(tx); await saveState(tx, { fetched_through: tx.json(through) }); });
      return { changed: 0 };
    }

    const since = (n: string) => through[n] || denverIso(new Date(this.started.getTime() - FIRST_RUN_DAYS[n] * 86_400_000));
    const roster = await sql`select user_id::float8 as id, display_name, in_scope from public.qbt_roster`;
    const names = new Map<number, string>((await sql`select user_id::float8 as id, display_name from ${this.table("qbt_users")}`).map((r) => [r.id, r.display_name]));
    for (const r of roster) if (r.in_scope) names.set(r.id, r.display_name);

    let users: Obj[] = [];
    if (changed.includes("users") || !state) {
      users = (await this.all("users", { active: "yes" }, "users")).map(userRow);
      users.push(...await this.droppedUsers(new Set(users.map((u) => u.user_id))));
      for (const u of users) if (!names.has(u.user_id)) names.set(u.user_id, u.display_name);
    }

    let sheets: Obj[] = [], deleted: Obj[] = [], events: Obj[] = [];
    if (changed.includes("timesheets")) {
      sheets = await this.all("timesheets", { modified_since: since("timesheets"), on_the_clock: "both", jobcode_type: "all" }, "timesheets");
      if (!sheets.length) this.warnings.push("timesheets watermark moved but returned 0 records (normal for a deletion)");
    }
    if (changed.includes("timesheets_deleted")) deleted = await this.all("timesheets_deleted", { modified_since: since("timesheets_deleted") }, "timesheets_deleted");
    if (changed.includes("schedule_events")) {
      events = await this.all("schedule_events", { schedule_calendar_ids: SCHEDULE_CALENDAR_ID, modified_since: since("schedule_events"),
        active: "both", draft: "both", team_events: "base" }, "schedule_events");
    }

    const { rows: jobcodes_new, paths } = await this.jobcodesFor([...sheets, ...deleted, ...events].map((r) => int(r.jobcode_id)));
    // a timesheet in both lists keeps the deleted version
    const sheetRows = new Map<number, Obj>();
    for (const s of sheets) sheetRows.set(s.id, timesheetRow(s, names, paths, null));
    for (const s of deleted) sheetRows.set(s.id, timesheetRow(s, names, paths, new Date().toISOString()));

    let gps: Obj[] = [];
    if (changed.includes("geolocations")) {
      // the new points only say which days changed; those days are then read whole
      const fresh = await this.all("geolocations", { modified_since: since("geolocations") }, "geolocations probe");
      const days = [...new Set(fresh.map((p) => denverDay(p.created)).filter((d) => d !== null))].sort();
      const points: Obj[] = [];
      for (const d of days) points.push(...await this.all("geolocations", { modified_since: denverMidnight(d), modified_before: denverMidnight(d, 1) }, `geo ${d}`));
      gps = gpsDayRows(points, names);
      const known = new Set(roster.map((r) => r.id));
      for (const u of [...new Set(gps.map((r) => r.user_id))].filter((u) => !known.has(u)).sort((a, b) => a - b)) {
        const n = gps.filter((r) => r.user_id === u).reduce((a, r) => a + r.point_count, 0);
        this.warnings.push(`GPS for user ${u} (${names.get(u) || "name unknown"}) who is not in qbt_roster at all - ${n} point(s). Data IS stored; add them to the roster.`);
      }
    }

    let upserted = 0;
    await sql.begin(async (tx) => {
      await this.mine(tx);
      upserted += await this.upsert(tx, "qbt_users", ["user_id"], users);
      upserted += await this.upsert(tx, "qbt_jobcodes", ["jobcode_id"], jobcodes_new);
      upserted += await this.upsert(tx, "qbt_timesheets", ["timesheet_id"], [...sheetRows.values()]);
      upserted += await this.upsert(tx, "qbt_schedule_events", ["event_id"], events.map((e) => scheduleRow(e, names, paths)));
      upserted += await this.upsert(tx, "qbt_gps_days", ["user_id", "work_date"], gps);
      const done = { ...through, ...Object.fromEntries(changed.map((n) => [n, denverIso(this.started)])) };
      await saveState(tx, { fetched_through: tx.json(done), last_change_at: this.started });
      await this.logRun(tx, "sync_incremental", "incremental", { status: this.warnings.length ? "warning" : "ok", endpoints_changed: changed,
        records_upserted: upserted, records_deleted: deleted.length, details: tx.json({ warnings: this.warnings }) });
    });
    return { changed: upserted };
  }

  // People switched off in QuickBooks Time drop out of the active list for good, so anyone missing is looked up by id.
  async droppedUsers(returned: Set<number>): Promise<Obj[]> {
    const missing = (await sql`select user_id::float8 as id from ${this.table("qbt_users")} where active`).map((r) => r.id as number)
      .filter((id) => !returned.has(id)).sort((a, b) => a - b);
    if (!missing.length) return [];
    const rows: Obj[] = [];
    for (const row of (await this.all("users", { ids: missing.join(","), active: "both" }, "users dropped")).map(userRow)) {
      const who = `${row.user_id} (${row.display_name || "name unknown"})`;
      if (!missing.includes(row.user_id)) {
        this.warnings.push(`QBT returned user ${who} when asked only for ${pyList(missing)}. Ignored; not written.`);
        continue;
      }
      if (row.active) this.warnings.push(`User ${who} was missing from QBT's active list, but QBT reports them ACTIVE when looked up by id. Row saved as QBT reports it; check this user in QBT.`);
      rows.push(row);
    }
    for (const id of missing.filter((m) => !rows.some((r) => r.user_id === m))) {
      this.warnings.push(`User ${id} is active in qbt_users but QBT returned nothing for that id (active=both). Row LEFT UNCHANGED. Check whether the user was deleted in QBT.`);
    }
    return rows;
  }

  // Job codes the synced rows mention: names for all of them, and new rows (with their parent's name) for ones not stored yet.
  async jobcodesFor(ids: (number | null)[]): Promise<{ rows: Obj[]; paths: Map<number, string> }> {
    const wanted = [...new Set(ids.filter((i): i is number => !!i))];
    if (!wanted.length) return { rows: [], paths: new Map() };
    const have = await sql`select jobcode_id::float8 as id, full_path from ${this.table("qbt_jobcodes")} where jobcode_id = any(${wanted}::bigint[])`;
    const paths = new Map<number, string>(have.map((r) => [r.id, r.full_path]));
    const missing = wanted.filter((i) => !paths.has(i)).sort((a, b) => a - b);
    if (!missing.length) return { rows: [], paths };
    const byId = (list: number[], label: string) => this.all("jobcodes", { ids: list.join(","), active: "both", type: "all" }, label);
    const found = await byId(missing, "jobcodes byid");
    const parentIds = [...new Set(found.filter((j) => j.parent_id).map((j) => Number(j.parent_id)))].sort((a, b) => a - b);
    const parents = new Map((parentIds.length ? await byId(parentIds, "jobcodes parents") : []).map((p) => [Number(p.id), p.name ?? null]));
    const rows = found.map((j) => jobcodeRow(j, parents.get(Number(j.parent_id)) ?? null));
    for (const r of rows) paths.set(r.jobcode_id, r.full_path);
    return { rows, paths };
  }

  // ---------------------------------------------------------------- the whole job list, with complete "A=>B=>C" names
  async jobcodes() {
    const [{ mark, full_at }] = await sql`select (select info ->> 'jobcodes_mark' from cloud_sync.jobs where name = 'qbt') as mark,
      (select info ->> 'full_at' from cloud_sync.jobs where name = 'qbt_jobcodes') as full_at`;
    // The nightly run saves every row again, as the server did, so the daily freshness check still works. Others save only what changed.
    const due = new Date(denverMidnight(denverIso(this.started).slice(0, 10))).getTime() + 2.75 * 3_600_000;
    const full = !full_at || (Date.parse(full_at) < due && this.started.getTime() >= due);
    const byId = new Map((await this.all("jobcodes", { parent_ids: "-1", active: "both", type: "all" }, "jobcodes all")).map((j) => [Number(j.id), j]));
    if (!byId.size) throw new Error("QBT returned zero jobcodes. Refusing to continue.");
    for (const [id, [label, type]] of Object.entries(TIME_OFF)) {
      const j = byId.get(Number(id));
      if (!j) throw new Error(`Time-off jobcode ${id} (${label}) is missing from QBT's list.`);
      if (j.type !== type) throw new Error(`Time-off jobcode ${id} has type '${j.type}', expected '${type}'.`);
    }
    const bad = [...byId].filter(([, j]) => !j.name || int(j.parent_id) === null).map(([id]) => id);
    if (bad.length) throw new Error(`${bad.length} jobcode(s) have no name or no parent_id: ${pyList(bad.slice(0, 20))}`);

    const before = new Map((await sql`select jobcode_id::float8 as id, active, full_name, missing_since, qbt_last_modified, name, parent_id::float8 as parent_id,
      jobcode_type, has_children from ${this.table("qbt_jobcode_tree")}`).map((r) => [r.id as number, r as Obj]));
    const present = [...before.values()].filter((r) => !r.missing_since).length;
    if (present && byId.size < 0.9 * present) {
      throw new Error(`QBT returned ${byId.size} jobcodes but the table holds ${present} present ones (below 90%). Possible partial response. Nothing written.`);
    }
    const vanished = [...before.values()].filter((r) => !byId.has(r.id) && !r.missing_since).sort((a, b) => a.id - b.id);
    if (vanished.length > 20) {
      throw new Error(`${vanished.length} jobcodes vanished from QBT since the last run (limit 20). Needs human review. Nothing written. First IDs: ${pyList(vanished.slice(0, 20).map((r) => r.id))}`);
    }
    const unreturned = (await sql`select jobcode_id::float8 as id from ${this.table("qbt_jobcodes")} order by 1`).map((r) => r.id as number).filter((id) => !byId.has(id));
    if (unreturned.length) this.warnings.push(`${unreturned.length} jobcode(s) in qbt_jobcodes were not in QBT's full list: ${pyList(unreturned.slice(0, 50))}`);

    const fullName = (id: number): [string, number, null] | [null, null, string] => {
      const parts: string[] = [];
      for (let i = 0, at = id; i < 20; i++) {
        const j = byId.get(at);
        if (!j) return [null, null, `parent ${at} not in QBT's list`];
        if (j.name.includes("=>")) return [null, null, `jobcode ${at} name contains '=>'`];
        parts.push(j.name);
        if (int(j.parent_id) === 0) return [parts.reverse().join("=>"), parts.length, null];
        at = int(j.parent_id)!;
      }
      return [null, null, "deeper than 20 levels (possible loop)"];
    };
    const broken: string[] = [];
    const rows = [...byId.keys()].sort((a, b) => a - b).map((id): Obj => {
      const j = byId.get(id)!, [full_name, depth, reason] = fullName(id);
      if (reason) broken.push(`${id} ${py(j.name)}: ${reason}`);
      return { jobcode_id: id, parent_id: int(j.parent_id), name: j.name, jobcode_type: j.type, active: !!j.active, has_children: !!j.has_children,
        full_name, depth, qbt_last_modified: time(j.last_modified), missing_since: null, raw: j };
    });
    if (broken.length) this.warnings.push(`${broken.length} jobcode(s) have no complete full name: ${pyList(broken.slice(0, 50))}`);
    const punchable = rows.filter((r) => r.active && r.jobcode_type === "regular" && r.full_name !== null && !(r.jobcode_id in TIME_OFF));
    const seen = new Set<string>(), twice = new Set<string>();
    for (const r of punchable) (seen.has(r.full_name) ? twice : seen).add(r.full_name);
    if (twice.size) this.warnings.push(`${twice.size} duplicate punchable full name(s): ${pyList([...twice].sort().slice(0, 50))}`);

    const label = (r: Obj): string => r.full_name || r.name;
    const lists: Record<string, string[]> = { new: [], archived: [], reactivated: [], renamed: [], reappeared: [] };
    const differs: Obj[] = [];
    for (const r of rows) {
      const old = before.get(r.jobcode_id);
      if (!old) { lists.new.push(label(r)); differs.push(r); continue; }
      if (old.active && !r.active) lists.archived.push(label(r));
      if (!old.active && r.active) lists.reactivated.push(label(r));
      if (old.full_name !== r.full_name) lists.renamed.push(`${py(old.full_name)} -> ${py(r.full_name)}`);
      if (old.missing_since) lists.reappeared.push(label(r));
      if (old.missing_since || old.full_name !== r.full_name || (old.qbt_last_modified?.getTime() ?? null) !== (r.qbt_last_modified ? Date.parse(r.qbt_last_modified) : null)
        || ["name", "active", "parent_id", "jobcode_type", "has_children"].some((c) => old[c] !== r[c])) differs.push(r);
    }
    if (vanished.length) this.warnings.push(`${vanished.length} jobcode(s) vanished from QBT and will be marked missing: ${pyList(vanished.map((r) => r.full_name))}`);
    if (lists.renamed.length) this.warnings.push(`${lists.renamed.length} full name(s) changed: ${pyList(lists.renamed.slice(0, 50))}`);
    const changes = { ...Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.length])), newly_missing: vanished.length };

    const save = full ? rows : differs;
    await sql.begin(async (tx) => {
      await this.mine(tx);
      await this.upsert(tx, "qbt_jobcode_tree", ["jobcode_id"], save);
      if (vanished.length) await tx`update ${this.table("qbt_jobcode_tree")} set missing_since = ${this.started}, synced_at = ${this.started} where jobcode_id = any(${vanished.map((r) => r.id)}::bigint[])`;
      const [{ present_after, view_rows }] = await tx`select count(*) filter (where missing_since is null)::int as present_after,
        count(*) filter (where active and jobcode_type = 'regular' and full_name is not null and missing_since is null and jobcode_id <> all(${Object.keys(TIME_OFF).map(Number)}::bigint[]))::int as view_rows
        from ${this.table("qbt_jobcode_tree")}`;
      if (present_after !== byId.size) throw new Error(`Verification failed: table shows ${present_after} present jobcodes, QBT returned ${byId.size}.`);
      if (view_rows !== punchable.length) this.warnings.push(`View qbt_jobcode_names shows ${view_rows} rows; expected ${punchable.length}.`);
      await this.logRun(tx, "sync_jobcodes", "jobcodes", { status: this.warnings.length ? "warning" : "ok", endpoints_changed: ["jobcodes"],
        records_upserted: save.length + vanished.length,
        details: tx.json({ warnings: this.warnings, qbt_jobcodes: byId.size, punchable: punchable.length, view_rows, incomplete_names: broken.length, changes,
          new_codes: lists.new.slice(0, 50), archived_codes: lists.archived.slice(0, 50), reactivated_codes: lists.reactivated.slice(0, 50), reappeared_codes: lists.reappeared.slice(0, 50) }) });
    });
    this.info = { mark, ...(full ? { full_at: this.started.toISOString() } : {}) };
    return { changed: differs.length + vanished.length, saved: save.length };
  }
}

const secret = async (n: string): Promise<string | null> => (await sql`select cloud_sync.get_secret(${"cloud_sync_" + n}) as v`)[0]?.v ?? null;

async function run(job: "qbt" | "qbt_jobcodes"): Promise<Obj> {
  const token = await secret("qbt_token");
  if (!token) return { ok: false, status: "no key yet" };
  const id = crypto.randomUUID();
  const [{ got }] = await sql`select cloud_sync.claim(${job}, ${id}) as got`;
  if (got !== "test" && got !== "live") return { ok: false, status: got };
  const r = new Run(job, got, token);
  r.id = id;
  let error: string | null = null, out: Obj = {};
  try {
    out = job === "qbt" ? await r.minute() : await r.jobcodes();
    await sql`update cloud_sync.jobs set info = info || ${sql.json(r.info)}, heartbeat = ${r.started} where name = ${job} and holder = ${id}`;
  } catch (e) {
    error = String((e as Error).message).slice(0, 4000);
    await r.logRun(sql, job === "qbt" ? "sync_incremental" : "sync_jobcodes", job === "qbt" ? "incremental" : "jobcodes", { status: "error", error_text: error }).catch(() => {});
  }
  await sql`select cloud_sync.release(${job}, ${id}, ${error})`;
  return error ? { ok: false, error: error.slice(0, 300) } : { ok: true, mode: got, ...out, warnings: r.warnings.length, api_calls: r.calls };
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-cloud-sync-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  const { job } = await req.json().catch(() => ({}));
  if (job !== "qbt" && job !== "qbt_jobcodes") return Response.json({ ok: false, error: "unknown job" }, { status: 400 });
  return Response.json(await run(job));
});
