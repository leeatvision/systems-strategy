// The timecard write test: one made-up entry is added, changed and deleted in QuickBooks Time, and nothing else.
// Everything it may touch is in PLAN. Callers can't pass in a person, a day, a job or an entry number.
// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
export const PLAN = {
  user_id: 3713162, jobcode_id: 43845122, date: "2026-12-13", // a Sunday nobody logged time on
  start: "2026-12-13T12:00:00-07:00", end: "2026-12-13T12:15:00-07:00", changed_end: "2026-12-13T12:30:00-07:00",
  notes: "TEST from Supabase - safe to delete", changed_notes: "TEST from Supabase, changed - safe to delete",
  customfields: { "72164": "Services" }, // Service Item, as Timecard Editor sends it
};
const same = (a: string, b: string) => Date.parse(a) === Date.parse(b);

export function client(token: string, api = "https://rest.tsheets.com/api/v1", get: typeof fetch = fetch) {
  // Never throws: {code 0} means QuickBooks Time gave no answer, so the outcome is unknown.
  async function call(method: string, path: string, data?: Obj): Promise<{ code: number; body: Obj | null; text: string }> {
    try {
      const r = await get(`${api}/${path}`, { method, signal: AbortSignal.timeout(20_000),
        headers: { Authorization: `Bearer ${token}`, ...(data ? { "Content-Type": "application/json" } : {}) }, ...(data ? { body: JSON.stringify({ data: [data] }) } : {}) });
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* the caller treats it as unknown */ }
      return { code: r.status, body, text: text.slice(0, 300) };
    } catch (e) { return { code: 0, body: null, text: String((e as Error).message) }; }
  }
  async function list(path: string, kind: string): Promise<Obj[]> {
    const r = await call("GET", path);
    if (r.code !== 200 || !r.body?.results || !(kind in r.body.results)) throw new Error(`Reading ${kind}: HTTP ${r.code} ${r.text}`);
    if (r.body.more) throw new Error(`Reading ${kind}: more than one page, which this test doesn't expect`);
    return Object.values(r.body.results[kind] ?? {});
  }
  // One write. ok only when QuickBooks Time says so for the entry itself.
  async function write(method: string, path: string, data?: Obj) {
    const r = await call(method, path, data), one = Object.values(r.body?.results?.timesheets ?? {})[0] as Obj | undefined, status = Number(one?._status_code ?? 0);
    return { ok: r.code === 200 && (status === 200 || status === 201), http: r.code, status, id: one?.id as number | undefined,
      said: String(one?._status_extra || one?._status_message || (one ? "" : r.text)) };
  }
  return { list, write };
}
type Client = ReturnType<typeof client>;

const day = (c: Client) => c.list(`timesheets?start_date=${PLAN.date}&end_date=${PLAN.date}&user_ids=${PLAN.user_id}&on_the_clock=both&jobcode_type=all&supplemental_data=no`, "timesheets");
const short = (t: Obj) => ({ id: t.id, user_id: t.user_id, jobcode_id: t.jobcode_id, start: t.start, end: t.end, seconds: t.duration, notes: t.notes, service_item: t.customfields?.["72164"] ?? null });

/** Reads only. `problems` empty means the test may run. */
export async function check(c: Client) {
  const [me] = await c.list("current_user?supplemental_data=no", "users"), [who] = await c.list(`users?ids=${PLAN.user_id}&active=both&supplemental_data=no`, "users");
  const [job] = await c.list(`jobcodes?ids=${PLAN.jobcode_id}&active=both&supplemental_data=no`, "jobcodes"), entries = await day(c), problems: string[] = [];
  if (!who?.active) problems.push("The person isn't active.");
  if (!job?.active || job.type !== "regular") problems.push("The job isn't active, or isn't a regular job.");
  if (entries.length) problems.push(`The person already has ${entries.length} entries that day.`);
  for (const k of ["approved_to", "submitted_to"]) if (who?.[k] >= PLAN.date) problems.push(`The person's time is already ${k.split("_")[0]} past that day.`);
  return { problems, plan: PLAN, person: who && `${who.first_name} ${who.last_name}`, job: job?.name, entries_that_day: entries.length,
    key_belongs_to: me && `${me.first_name} ${me.last_name}`, key_may: me?.permissions && { admin: me.permissions.admin, manage_timesheets: me.permissions.manage_timesheets } };
}

/** Add, change, delete, reading it back after each. Whatever goes wrong, it ends by deleting the entry and looking again. */
export async function run(c: Client, wait = (ms: number) => new Promise((r) => setTimeout(r, ms))) {
  const before = await check(c);
  if (before.problems.length) return { passed: false, wrote: false, problems: before.problems };
  const steps: Obj[] = [], problems: string[] = [], began = Date.now();
  // Only ours: the day was empty before, and the note has to match too.
  const ours = async () => (await day(c)).filter((t) => t.notes === PLAN.notes || t.notes === PLAN.changed_notes);
  const read = async (step: string, end: string, notes: string) => {
    const found = await ours(), t = found[0];
    steps.push({ step: `read after ${step}`, found: found.map(short) });
    if (found.length !== 1 || t.user_id !== PLAN.user_id || t.jobcode_id !== PLAN.jobcode_id || !same(t.start, PLAN.start) || !same(t.end, end) || t.notes !== notes || t.customfields?.["72164"] !== "Services")
      problems.push(`After ${step}, the entry isn't what was sent.`);
  };
  let id: number | undefined;
  try {
    const { user_id, jobcode_id, start, end, notes, customfields } = PLAN;
    const added = await c.write("POST", "timesheets", { user_id, type: "regular", start, end, jobcode_id, notes, customfields }); // never sent twice
    steps.push({ step: "add", ...added });
    id = added.id;
    if (!added.ok || !id) problems.push("Adding was not confirmed.");
    else {
      await read("adding", end, notes);
      const changed = await c.write("PUT", "timesheets", { id, end: PLAN.changed_end, notes: PLAN.changed_notes });
      steps.push({ step: "change", ...changed });
      if (!changed.ok) problems.push("Changing was not confirmed.");
      await read("changing", PLAN.changed_end, PLAN.changed_notes);
    }
  } catch (e) { problems.push((e as Error).message); }
  // Clean up, up to 3 times. Deleting the same entry again does no harm.
  let gone = false;
  for (let i = 0; i < 3 && !gone; i++) {
    if (i) await wait(2000);
    try {
      const ids = [...new Set([...(id && !i ? [id] : []), ...(await ours()).map((t) => t.id)])];
      for (const one of ids) steps.push({ step: "delete", entry: one, ...await c.write("DELETE", `timesheets?ids=${one}`) });
      gone = !(await ours()).length;
    } catch (e) { steps.push({ step: "delete", error: (e as Error).message }); }
  }
  const left = gone ? (await day(c)).length : null;
  if (!gone) problems.push("THE TEST ENTRY MAY STILL BE THERE. Delete it by hand in QuickBooks Time.");
  else if (left) problems.push(`The day was empty before, and now has ${left} entries that aren't ours.`);
  if (gone && id && !steps.some((s) => s.step === "delete" && s.ok)) problems.push("Deleting was not confirmed, though the entry is gone.");
  return { passed: !problems.length, wrote: true, gone, problems, steps, seconds: (Date.now() - began) / 1000 };
}
