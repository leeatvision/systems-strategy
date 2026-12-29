// QuickBooks customers (public.qbo_customers) -> CompanyCam customers. Cloud version of cc_sync.py; the nightly full check stays in Python.
// Mode 'test' only reads and writes its plan to cloud_sync_test.companycam_plan. Mode 'live' creates and updates. Nothing here deletes.
import postgres from "npm:postgres@3.4.7";
import { buildTarget, currentValues, DEFAULT_EMAIL, FIELDS, type Obj, payload, txt, withoutRefused, withPlaceholder } from "./rules.ts";

const env = (name: string, fallback: string) => Deno.env.get(name) ?? fallback;
const sql = postgres(env("SUPABASE_DB_URL", ""), { max: 2, prepare: false, idle_timeout: 5 });
const API = env("CC_SYNC_API_URL", "https://app.companycam.com/public_api/v1/customers");
const JOB_MS = Number(env("CLOUD_SYNC_JOB_MS", "110000"));
const SURE_AFTER = "10 minutes"; // CompanyCam's search has surely caught up with a new record by then
const PAUSE_MS = Number(env("CC_SYNC_PAUSE_MS", "250"));
const SYNC = "companycam_customers";
const BREAKER_COUNT = 25, BREAKER_SHARE = 0.05;      // more writes than this in one run means something is wrong: write nothing
const FREEZE_AFTER = 5, FREEZE_WINDOW_MS = 24 * 3_600_000; // a record corrected more often than this is left alone until it agrees again

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secret = async (n: string): Promise<string | null> => (await sql`select cloud_sync.get_secret(${"cloud_sync_" + n}) as v`)[0]?.v ?? null;
type Item = { qbo_id: string; action: "create" | "patch" | "confirm" | "unfreeze" | "frozen" | "deactivate" | "error"; cc_id: string | null; error?: string; waiting?: boolean;
  target?: Obj; old?: Obj; changed: string[]; mapping?: Obj; row?: Obj };

class Run {
  id = crypto.randomUUID();
  started = new Date();
  end = Date.now() + JOB_MS;
  calls = 0;
  unsure = new Set<string>(); // customers whose last create got no clear answer a moment ago
  constructor(readonly live: boolean, readonly token: string) {}

  async api(method: string, path: string, body?: Obj): Promise<{ status: number; body: Obj; text: string }> {
    for (let attempt = 1;; attempt++) {
      const left = Math.min(30_000, this.end - Date.now());
      if (left <= 0) throw new Error("out of time; the next run continues");
      const res = await fetch(API + path, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(left),
        headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json", "Content-Type": "application/json" } });
      this.calls++;
      const text = await res.text();
      const wait = Number(res.headers.get("Retry-After") ?? 60) * 1000;
      if (res.status === 429 && attempt < 3 && wait <= 20_000 && Date.now() + wait < this.end) { await sleep(wait); continue; }
      let parsed: Obj = {};
      try { parsed = JSON.parse(text) ?? {}; } catch { if (res.ok) return { status: 0, body: {}, text: "response was not JSON" }; }
      return { status: res.status, body: parsed, text: text.slice(0, 1000) };
    }
  }

  // The record, null when CompanyCam says it doesn't exist, or an error
  async byId(id: string): Promise<{ cust?: Obj | null; error?: string }> {
    const r = await this.api("GET", `/${id}`);
    if (r.status === 404) return { cust: null };
    return r.status === 200 ? { cust: r.body.data ?? {} } : { error: `GET returned ${r.status}: ${r.text.slice(0, 300)}` };
  }

  // Before anything is created: is there already a record whose email starts with "<qbo_id>_"? Searches the bare id, the wider net.
  async byPrefix(qboId: string): Promise<{ cust?: Obj | null; error?: string }> {
    const r = await this.api("GET", `?${new URLSearchParams({ q: qboId, limit: "100" })}`);
    if (r.status !== 200) return { error: `prefix search returned ${r.status}: ${r.text.slice(0, 300)}` };
    const found = (r.body.data ?? []).filter((c: Obj) => txt(c.email).startsWith(`${qboId}_`));
    if (found.length > 1) return { error: `AMBIGUOUS: ${found.length} CompanyCam records carry the prefix ${qboId}_ (ids: ${found.map((c: Obj) => c.id).join(", ")})` };
    return { cust: found[0] ?? null };
  }

  // What should happen to one customer. Reads only. `known` is the record when the caller already has it.
  async plan(row: Obj, parent: Obj | null, mapping: Obj | undefined, known?: Obj): Promise<Item> {
    const qbo_id = txt(row.qbo_id), base = { qbo_id, mapping, row, changed: [] as string[] };
    // customers switched off in QuickBooks stay as they are in CompanyCam
    if (!row.active) return { ...base, action: mapping?.active_in_qbo ? "deactivate" : "confirm", cc_id: mapping?.companycam_id ?? null };
    let cc_id: string | null = mapping?.companycam_id ?? null, cust: Obj | null = known ?? null;
    if (!cust && cc_id) {
      const r = await this.byId(cc_id);
      if (r.error) return { ...base, action: "error", cc_id, error: r.error };
      cust = r.cust!;
    }
    if (!cust) {
      const r = await this.byPrefix(qbo_id);
      if (r.error) return { ...base, action: "error", cc_id: null, error: r.error };
      cust = r.cust!;
      cc_id = cust ? txt(cust.id) : null;
    }
    const old = currentValues(cust ?? {}), target = withoutRefused(buildTarget(row, parent, old), mapping?.email_rejected);
    if (!cust && this.unsure.has(qbo_id)) {
      return { ...base, action: "error", waiting: true, cc_id: null, error: "an earlier create got no clear answer; looking for it for 10 minutes before trying again" };
    }
    if (!cust) return { ...base, action: "create", cc_id: null, target, old, changed: FIELDS };
    const changed = FIELDS.filter((f) => old[f] !== target[f]), frozen = !!mapping?.repair_frozen_at;
    return { ...base, action: changed.length ? (frozen ? "frozen" : "patch") : frozen ? "unfreeze" : "confirm", cc_id, target, old, changed };
  }

  async planAll(rows: Obj[], known?: Map<string, Obj>): Promise<{ items: Item[]; accountSize: number }> {
    const parentIds = [...new Set(rows.map((r) => txt(r.parent_qbo_id)).filter(Boolean))];
    const parents = new Map((await sql`select * from public.qbo_customers where qbo_id = any(${parentIds})`).map((r) => [r.qbo_id, r as Obj]));
    const mappings = new Map((await sql`select * from public.companycam_customers where qbo_id = any(${rows.map((r) => txt(r.qbo_id))})`).map((r) => [r.qbo_id, r as Obj]));
    const [{ n }] = await sql`select count(*)::int as n from public.companycam_customers`;
    this.unsure = new Set((await sql`select distinct qbo_id from cloud_sync.companycam_log where action = 'create' and at > now() - ${SURE_AFTER}::interval
      and (outcome = 'STARTED' or (outcome = 'FAILED' and (http_status = 0 or http_status >= 500)))`).map((r) => r.qbo_id));
    const items: Item[] = new Array(rows.length);
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let i = next++; i < rows.length; i = next++) {
        const row = rows[i], mapping = mappings.get(txt(row.qbo_id));
        items[i] = await this.plan(row, parents.get(txt(row.parent_qbo_id)) ?? null, mapping, mapping && known?.get(mapping.companycam_id));
      }
    }));
    return { items, accountSize: n };
  }

  mine = (tx: postgres.TransactionSql | typeof sql) => tx`select cloud_sync.still_mine('companycam', ${this.id}, ${this.live ? "live" : "test"})`;

  // The state row and the run log keep the server's names and columns. Runs that changed nothing leave no log row.
  // Bookmarks travel as text: a JavaScript date would cut their microseconds.
  async record(outcome: string, state: Obj, update: Obj, log: Obj | null, mark: string | null = null) {
    const table = (t: string) => sql(`${this.live ? "public" : "cloud_sync_test"}.${t}`), now = new Date();
    await sql.begin(async (tx) => {
      await this.mine(tx);
      await tx`update ${table("companycam_sync_state")} set ${tx({ last_run_at: now, last_outcome: outcome, updated_at: now, ...update } as Obj)},
        watermark = coalesce(${mark}::text::timestamptz, watermark) where sync_name = ${SYNC}`;
      await tx`update cloud_sync.jobs set heartbeat = (select last_run_at from ${table("companycam_sync_state")} where sync_name = ${SYNC}) where name = 'companycam'`;
      if (log) {
        const row = { sync_name: SYNC, started_at: this.started, finished_at: now, outcome, api_calls: this.calls, ...log };
        await tx`with r as (insert into ${table("companycam_sync_runs")} ${tx(row as Obj)} returning id) select id from r`.then(([r]) =>
          tx`update ${table("companycam_sync_runs")} set watermark_before = ${state.mark}::text::timestamptz, watermark_after = ${mark}::text::timestamptz where id = ${r.id}`);
      }
    });
  }

  async mirror(item: Item, target: Obj, extra: Obj) {
    const now = new Date();
    const row = { qbo_id: item.qbo_id, companycam_id: item.cc_id, name: target.name, email: target.email, phone_number: target.phone_number, active_in_qbo: !!item.row!.active,
      email_is_placeholder: target.email.toLowerCase().endsWith(DEFAULT_EMAIL), last_pushed: sql.json(Object.fromEntries(FIELDS.map((f) => [f, target[f]]))),
      last_pushed_at: now, updated_at: now, ...extra } as Obj;
    await sql`insert into public.companycam_customers ${sql(row)} on conflict (qbo_id) do update set ${sql(row)}`;
  }

  // One create or update, read back to prove it. Every write is kept in cloud_sync.companycam_log with the old values.
  async write(item: Item): Promise<"verified" | "mismatched" | "failed" | "froze"> {
    // written before the request, so a run that dies half-way still leaves a trace of a create that may have gone through
    const [{ id: entry }] = await sql`insert into cloud_sync.companycam_log ${sql({ qbo_id: item.qbo_id, companycam_id: item.cc_id, action: item.action, outcome: "STARTED",
      changed: item.changed, old: sql.json(item.old!), sent: sql.json(item.target!) } as Obj)} returning id`;
    const log = (outcome: string, status: number | null, more: Obj = {}) =>
      sql`update cloud_sync.companycam_log set ${sql({ outcome, http_status: status, companycam_id: item.cc_id, sent: sql.json(item.target!), ...more } as Obj)} where id = ${entry}`;
    const send = (t: Obj) => this.api(item.action === "create" ? "POST" : "PATCH", item.action === "create" ? "" : `/${item.cc_id}`, payload(t));
    await this.mine(sql);
    let refused: string | null = null, r;
    try {
      r = await send(item.target!);
      const errors = [r.body.errors ?? r.body.error ?? []].flat();
      if (r.status === 422 && errors.some((e) => e?.field === "email_address")) { // CompanyCam won't take this email: send the placeholder, once
        refused = item.target!.email;
        item.target = withPlaceholder(item.target!);
        r = await send(item.target);
      }
    } catch (e) { r = { status: 0, body: {}, text: `network error: ${String((e as Error).message)}` }; }
    if (r.status < 200 || r.status >= 300) { await log("FAILED", r.status, { error: r.text }); return "failed"; }
    if (item.action === "create") {
      item.cc_id = txt(r.body.data?.id) || null;
      if (!item.cc_id) { await log("FAILED", r.status, { error: "create response had no id" }); return "failed"; }
    }
    await sleep(PAUSE_MS);
    const back = await this.byId(item.cc_id!).catch((e) => ({ error: String(e.message), cust: null }));
    const actual = back.cust ? currentValues(back.cust) : null;
    const wrong = actual ? FIELDS.filter((f) => actual[f] !== item.target![f]) : [];
    if (!actual || wrong.length) { await log("MISMATCH", r.status, { mismatched: wrong, error: back.error ?? null }); return "mismatched"; }
    await log("SUCCESS", r.status);

    let extra: Obj = { email_rejected: refused }, froze = false;
    if (item.action === "create") extra.created_by_run = `cloud ${this.started.toISOString()}`;
    else {
      const m = item.mapping ?? {}, now = new Date();
      const open = m.repair_window_start && now.getTime() - m.repair_window_start.getTime() <= FREEZE_WINDOW_MS;
      const count = (open ? m.repair_window_count ?? 0 : 0) + 1;
      froze = count > FREEZE_AFTER;
      extra = { ...extra, repair_window_start: open ? m.repair_window_start : now, repair_window_count: count, drift_repaired_count: (m.drift_repaired_count ?? 0) + 1, last_drift_at: now,
        ...(froze ? { repair_frozen_at: now } : {}) };
    }
    try { await this.mirror(item, item.target!, extra); }
    catch (e) { await log("TABLE_NOT_SAVED", r.status, { error: String((e as Error).message) }); return "mismatched"; } // the next run finds the record by its email prefix
    return froze ? "froze" : "verified";
  }

  async go(): Promise<Obj> {
    const [state] = await sql`select *, watermark::text as mark from ${sql(`${this.live ? "public" : "cloud_sync_test"}.companycam_sync_state`)} where sync_name = ${SYNC}`;
    if (!state) throw new Error(`no row in companycam_sync_state for '${SYNC}'`);
    const fine = { last_success_at: new Date(), last_error: null, consecutive_failures: 0 };
    try {
      // The 60-second overlap catches rows saved while the last run was reading. A row from the overlap that was
      // already found correct since it changed is skipped, or the last edited customers would be looked up every minute.
      const rows = await sql`select c.*, c.synced_to_supabase_at::text as synced_text from public.qbo_customers c left join public.companycam_customers m using (qbo_id)
        where c.synced_to_supabase_at > ${state.mark}::text::timestamptz - interval '60 seconds'
          and not (${this.live} and c.synced_to_supabase_at <= ${state.mark}::text::timestamptz and coalesce(m.last_verified_at > c.synced_to_supabase_at, false))
        order by c.synced_to_supabase_at` as Obj[];
      if (!rows.length) { await this.record("success", state, fine, null); return { looked_at: 0 }; }
      const { items, accountSize } = await this.planAll(rows);
      const of = (...a: Item["action"][]) => items.filter((i) => a.includes(i.action));
      const newest = rows.at(-1)!.synced_text;
      if (!this.live) {
        await this.savePlan(items);
        await this.record("success", state, fine, null, newest);
        return { looked_at: rows.length, planned: of("create", "patch").length };
      }
      const writes = of("create", "patch"), limit = Math.min(BREAKER_COUNT, Math.max(1, Math.trunc(accountSize * BREAKER_SHARE)));
      if (writes.length > limit) {
        const why = `${writes.length} proposed writes exceeds threshold ${limit}; nothing written`;
        await this.record("partial", state, { last_error: `circuit breaker: ${why}` }, { records_examined: rows.length, circuit_breaker_tripped: true, affected_qbo_ids: writes.map((w) => w.qbo_id), error_detail: why });
        return { looked_at: rows.length, stopped: why };
      }
      const n = { created: 0, patched: 0, verified: 0, mismatched: 0, failed: 0, froze: 0 }, touched: string[] = [];
      for (const item of writes) {
        const result = await this.write(item);
        n[result]++;
        if (result === "froze") n.verified++;
        if (result !== "failed") { n[item.action === "create" ? "created" : "patched"]++; touched.push(item.qbo_id); }
        await sleep(PAUSE_MS);
      }
      for (const item of of("confirm", "unfreeze").filter((i) => i.target)) {
        await this.mirror(item, item.target!, { last_verified_at: new Date(), ...(item.action === "unfreeze" ? { repair_frozen_at: null, repair_window_count: 0, repair_window_start: null } : {}) })
          .catch((e) => Object.assign(item, { action: "error", error: `table not saved: ${e.message}` }));
      }
      for (const item of of("deactivate")) await sql`update public.companycam_customers set active_in_qbo = false, updated_at = now() where qbo_id = ${item.qbo_id}`;

      const hold = n.failed > 0 || of("error").some((i) => i.waiting); // come back to these: the bookmark stays
      const errors = of("error").length, frozen = of("frozen").length, partial = n.failed + n.mismatched + errors + frozen + n.froze > 0;
      const detail = partial ? `failed=${n.failed} mismatched=${n.mismatched} errors=${errors} frozen=${frozen}${errors ? ` (${of("error")[0].qbo_id}: ${of("error")[0].error})` : ""}`.slice(0, 2000) : null;
      await this.record(partial ? "partial" : "success", state, {
        ...(partial ? { last_error: detail, ...(n.failed + n.mismatched + errors ? { consecutive_failures: state.consecutive_failures + 1 } : {}) } : fine),
      }, touched.length || partial ? { records_examined: rows.length, records_created: n.created, records_patched: n.patched, records_verified: n.verified,
        records_mismatched: n.mismatched, records_failed: n.failed, records_frozen: frozen + n.froze, affected_qbo_ids: touched, error_detail: detail } : null, hold ? null : newest);
      return { looked_at: rows.length, ...n };
    } catch (e) {
      const why = String((e as Error).message).slice(0, 2000);
      await this.record("failure", state, { last_error: why, consecutive_failures: state.consecutive_failures + 1 }, { error_detail: why }).catch(() => {});
      throw e;
    }
  }

  savePlan = async (items: Item[]) => {
    const rows = items.map((i) => ({ qbo_id: i.qbo_id, action: i.action, companycam_id: i.cc_id, target: i.target ? sql.json(i.target) : null, changed: i.changed, note: i.error ?? null }));
    for (let i = 0; i < rows.length; i += 500) await sql`insert into cloud_sync_test.companycam_plan ${sql(rows.slice(i, i + 500) as Obj[])}`;
  };

  // Once, before any switch: the plan for every customer. The server keeps CompanyCam correct, so this should find nothing to change.
  async previewAll(): Promise<Obj> {
    const known = new Map<string, Obj>();
    for (let after = "", page = 0; page < 200; page++) {
      const r = await this.api("GET", `?${new URLSearchParams({ limit: "100", ...(after ? { after } : {}) })}`);
      if (r.status !== 200) throw new Error(`CompanyCam returned ${r.status}: ${r.text.slice(0, 300)}`);
      for (const c of r.body.data ?? []) known.set(txt(c.id), c);
      const { has_next, next_cursor } = r.body.meta ?? {};
      if (!has_next || !next_cursor || next_cursor === after) break;
      after = next_cursor;
    }
    const rows = await sql`select * from public.qbo_customers where active` as Obj[];
    const { items } = await this.planAll(rows, known);
    await this.savePlan(items);
    const count = (f: (i: Item) => boolean) => items.filter(f).length;
    const info = { previewed_at: this.started.toISOString(), customers: items.length, agree: count((i) => i.action === "confirm"),
      would_write: count((i) => i.action === "create" || i.action === "patch"), errors: count((i) => i.action === "error"),
      same_as_server: count((i) => !!i.target && !!i.mapping?.last_pushed && FIELDS.every((f) => i.target![f] === i.mapping!.last_pushed[f])) };
    await sql`update cloud_sync.jobs set info = ${sql.json(info)} where name = 'companycam'`;
    return info;
  }
}

async function run(): Promise<Obj> {
  const token = await secret("companycam_token");
  if (!token) return { ok: false, status: "no key yet" };
  const id = crypto.randomUUID();
  const [{ got }] = await sql`select cloud_sync.claim('companycam', ${id}) as got`;
  if (got !== "test" && got !== "live") return { ok: false, status: got };
  const r = new Run(got === "live", token);
  r.id = id;
  let error: string | null = null, out: Obj = {};
  try {
    const [{ info }] = await sql`select info from cloud_sync.jobs where name = 'companycam'`;
    out = got === "test" && !info.previewed_at ? await r.previewAll() : await r.go();
  } catch (e) { error = String((e as Error).message).slice(0, 2000); }
  await sql`select cloud_sync.release('companycam', ${id}, ${error})`;
  return error ? { ok: false, error: error.slice(0, 300) } : { ok: true, mode: got, ...out, api_calls: r.calls };
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-cloud-sync-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  return Response.json(await run());
});
