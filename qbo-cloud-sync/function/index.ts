// QuickBooks Online customers -> public.qbo_customers. Cloud version of qbo_sync.py and qbo_reconcile.py.
// Reads QuickBooks only (GET), never deletes, and is the only code that uses the QuickBooks refresh key.
// Jobs: timer (once a minute), sync (answers once changes are saved), token (makes a fresh access token ready).
// Never logs or returns keys or customer details.
import postgres from "npm:postgres@3.4.7";

const env = (name: string, fallback: string) => Deno.env.get(name) ?? fallback;
const sql = postgres(env("SUPABASE_DB_URL", ""), { max: 3, prepare: false, idle_timeout: 5 });
const QBO = env("QBO_SYNC_API_URL", "https://quickbooks.api.intuit.com");
const TOKEN_URL = env("QBO_SYNC_TOKEN_URL", "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
const PAGE = 1000, REWIND_MS = 60_000;
const JOB_MS = Number(env("QBO_SYNC_JOB_MS", "100000")); // a job gives up before its 150-second turn runs out
const WAIT_MS = 45_000;

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const secret = async (name: string): Promise<string> => {
  const [row] = await sql`select qbo_auth.get_secret(${"qbo_auth_" + name}) as v`;
  if (!row?.v) throw new Error(`secret ${name} is missing`);
  return row.v;
};

// ------------------------------------------------------------------ one QuickBooks customer -> one row (same as transform())
const text = (v: unknown) => v == null ? null : String(v).trim() || null;
const num = (v: unknown) => v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v);
const bool = (v: unknown) => typeof v === "boolean" ? v : typeof v === "string" ? ({ true: true, false: false } as Obj)[v.trim().toLowerCase()] ?? null : null;
const isLgi = (r: Obj) => `${r.FullyQualifiedName ?? ""}\n${r.DisplayName ?? ""}`.toLowerCase().includes("lgi homes");

function customerRow(r: Obj): Obj {
  const address = (a: Obj | undefined, prefix: string) => ({
    [`${prefix}_addr_line1`]: text(a?.Line1), [`${prefix}_addr_line2`]: text(a?.Line2), [`${prefix}_addr_city`]: text(a?.City),
    [`${prefix}_addr_state`]: text(a?.CountrySubDivisionCode), [`${prefix}_addr_postal_code`]: text(a?.PostalCode),
    [`${prefix}_addr_country`]: text(a?.Country),
  });
  return {
    qbo_id: text(r.Id), sync_token: text(r.SyncToken), v4_id_pseudonym: text(r.V4IDPseudonym), display_name: text(r.DisplayName),
    given_name: text(r.GivenName), family_name: text(r.FamilyName), fully_qualified_name: text(r.FullyQualifiedName),
    company_name: text(r.CompanyName), print_on_check_name: text(r.PrintOnCheckName),
    primary_email: text(r.PrimaryEmailAddr?.Address), primary_phone: text(r.PrimaryPhone?.FreeFormNumber),
    alternate_phone: text(r.AlternatePhone?.FreeFormNumber), mobile_phone: text(r.Mobile?.FreeFormNumber),
    website_uri: text(r.WebAddr?.URI), preferred_delivery_method: text(r.PreferredDeliveryMethod),
    ...address(r.BillAddr, "bill"), ...address(r.ShipAddr, "ship"),
    balance: num(r.Balance), balance_with_jobs: num(r.BalanceWithJobs), active: bool(r.Active), taxable: bool(r.Taxable),
    job: bool(r.Job), bill_with_parent: bool(r.BillWithParent), is_project: bool(r.IsProject), level: num(r.Level),
    parent_qbo_id: text(r.ParentRef?.value), sales_term_id: text(r.SalesTermRef?.value), sales_term_name: text(r.SalesTermRef?.name),
    currency_code: text(r.CurrencyRef?.value), currency_name: text(r.CurrencyRef?.name), notes: text(r.Notes),
    domain: text(r.domain), sparse: bool(r.sparse), qbo_created_at: text(r.MetaData?.CreateTime),
    qbo_last_updated_at: text(r.MetaData?.LastUpdatedTime), qbo_full_payload: r,
  };
}

function toRows(records: Obj[]): Obj[] {
  const rows = records.filter((r) => !isLgi(r)).map(customerRow), ids = new Set(rows.map((r) => r.qbo_id));
  if (ids.has(null)) throw new Error("validation failed: a customer has no id");
  if (ids.size !== rows.length) throw new Error("validation failed: a customer came back twice");
  const blank = rows.filter((r) => r.active === null).length;
  if (blank) throw new Error(`validation failed: ${blank} customer(s) have no active flag`);
  return rows;
}

// Adds new customers and updates only those that differ, so synced_to_supabase_at moves only on a real change.
async function save(tx: postgres.TransactionSql, rows: Obj[]): Promise<string[]> {
  const ids: string[] = [];
  if (!rows.length) return ids;
  const cols = Object.keys(rows[0]).map((c) => `"${c}"`), rest = cols.filter((c) => c !== '"qbo_id"');
  for (let i = 0; i < rows.length; i += 500) {
    const saved = await tx`
      insert into public.qbo_customers as t (${tx.unsafe(cols.join(", "))}, synced_to_supabase_at)
      select ${tx.unsafe(cols.join(", "))}, clock_timestamp()
        from jsonb_populate_recordset(null::public.qbo_customers, ${tx.json(rows.slice(i, i + 500))})
      on conflict (qbo_id) do update set ${tx.unsafe(rest.map((c) => `${c} = excluded.${c}`).join(", "))}, synced_to_supabase_at = excluded.synced_to_supabase_at
      where (${tx.unsafe(rest.map((c) => `t.${c}`).join(", "))}) is distinct from (${tx.unsafe(rest.map((c) => `excluded.${c}`).join(", "))})
      returning t.qbo_id`;
    ids.push(...saved.map((r) => r.qbo_id));
  }
  return ids;
}

// ------------------------------------------------------------------ one job, holding the lock
class Job {
  id = crypto.randomUUID();
  started = new Date();
  end = Date.now() + JOB_MS;
  calls = 0;
  tids: string[] = [];
  access = "";
  realm = "";
  private left = (max: number) => {
    const ms = Math.min(max, this.end - Date.now());
    if (ms <= 0) throw new Error("out of time; the next run continues");
    return AbortSignal.timeout(ms);
  };

  // QuickBooks may answer with a new refresh key, and then the old one stops working. The new one is saved before anything else.
  async refresh() {
    const old = await secret("refresh_token");
    await sql`select qbo_auth.put_secret('qbo_auth_refresh_token', ${old})`; // prove saving works before using the key
    const res = await fetch(TOKEN_URL, {
      method: "POST", signal: this.left(30_000),
      headers: { Authorization: `Basic ${btoa(`${await secret("client_id")}:${await secret("client_secret")}`)}`,
        "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: old }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new Error(`QuickBooks sign-in failed: HTTP ${res.status} ${String(body.error ?? "").slice(0, 60)}`);
    for (let i = 1;; i++) {
      try {
        await sql`select qbo_auth.save_tokens(${body.access_token}, ${Number(body.expires_in) || 3600}, ${body.refresh_token ?? null})`;
        if (body.refresh_token && await secret("refresh_token") !== body.refresh_token) throw new Error("read back a different key");
        break;
      } catch {
        if (i === 8) throw new Error("THE NEW QUICKBOOKS KEY COULD NOT BE SAVED");
        await sleep(i * 500);
      }
    }
    this.access = body.access_token;
  }

  async signIn(refused = false) {
    this.realm = await secret("realm_id");
    const [now] = await sql`select (select token from qbo_auth.access()) as token,
      coalesce(access_saved_at > now() - interval '60 seconds', false) as fresh from qbo_auth.state`;
    // a refusal of a token that was replaced a moment ago is old news
    if (now.token && (!refused || now.fresh)) this.access = now.token;
    else await this.refresh();
  }

  async query(q: string): Promise<Obj> {
    for (let attempt = 1, renewed = false;; attempt++) {
      const url = `${QBO}/v3/company/${this.realm}/query?${new URLSearchParams({ query: q, minorversion: "75" })}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${this.access}`, Accept: "application/json" }, signal: this.left(60_000) });
      const tid = res.headers.get("intuit_tid") ?? "none";
      if (res.ok) {
        this.calls++; this.tids.push(tid);
        return (await res.json()).QueryResponse ?? {};
      }
      await res.body?.cancel();
      if (res.status === 401 && !renewed) { renewed = true; await this.refresh(); continue; }
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await sleep(2000 * attempt); continue; }
      throw new Error(`QuickBooks customers: HTTP ${res.status} (intuit_tid ${tid})`);
    }
  }

  async customers(where: string): Promise<Obj[]> {
    const all: Obj[] = [];
    for (let start = 1;; start += PAGE) {
      const batch: Obj[] = (await this.query(`SELECT * FROM Customer WHERE Active IN (true, false) ${where} STARTPOSITION ${start} MAXRESULTS ${PAGE}`)).Customer ?? [];
      all.push(...batch);
      if (batch.length < PAGE) return all;
    }
  }

  // The run log keeps the server's table, names and columns, so the daily checks read it as before.
  async logRun(tx: postgres.TransactionSql | typeof sql, name: string, r: Obj) {
    const row = { sync_name: name, source_platform: "qbo", started_at: this.started, finished_at: new Date(), api_calls: this.calls, intuit_tids: this.tids, ...r };
    await tx`with run as (insert into public.qbo_sync_runs ${tx(row as Obj)} returning id) insert into qbo_auth.own_runs select id from run`;
  }

  async sync() {
    const [state] = await sql`select watermark, watermark::text as exact from public.qbo_sync_state where sync_name = 'qbo_customers'`;
    try {
      if (!state) throw new Error("the qbo_customers row is missing from qbo_sync_state");
      await this.signIn();
      const since = new Date(state.watermark.getTime() - REWIND_MS).toISOString().replace(/\.\d+Z$/, "+00:00");
      const records = await this.customers(`AND Metadata.LastUpdatedTime > '${since}' ORDERBY Metadata.LastUpdatedTime`);
      const rows = toRows(records);
      // LGI customers count here too, or the bookmark would stick behind one
      let newest = state.watermark.getTime(), bookmark = state.exact;
      for (const r of records) {
        const t = Date.parse(r.MetaData?.LastUpdatedTime);
        if (t > newest) { newest = t; bookmark = r.MetaData.LastUpdatedTime; }
      }
      let changed: string[] = [];
      await sql.begin(async (tx) => {
        await tx`select qbo_auth.still_mine(${this.id})`;
        changed = await save(tx, rows);
        await tx`with s as (update public.qbo_sync_state set watermark = ${bookmark}::timestamptz, last_run_at = now(), last_success_at = now(),
            last_outcome = 'success', last_error = null, consecutive_failures = 0, updated_at = now() where sync_name = 'qbo_customers' returning last_run_at)
          update qbo_auth.state set heartbeat = s.last_run_at from s`;
        if (changed.length || bookmark !== state.exact) {
          await this.logRun(tx, "qbo_customers", { outcome: "success", watermark_before: state.exact, watermark_after: bookmark,
            records_fetched: records.length, records_filtered: records.length - rows.length, records_upserted: changed.length, affected_qbo_ids: changed });
        }
      });
      return { ok: true, changed: changed.length };
    } catch (e) {
      const note = String((e as Error).message).slice(0, 500);
      await sql.begin(async (tx) => {
        await tx`select qbo_auth.still_mine(${this.id})`;
        await tx`with s as (update public.qbo_sync_state set last_run_at = now(), last_outcome = 'failure', last_error = ${note},
            consecutive_failures = consecutive_failures + 1, updated_at = now() where sync_name = 'qbo_customers' returning last_run_at)
          update qbo_auth.state set heartbeat = s.last_run_at from s`;
        await this.logRun(tx, "qbo_customers", { outcome: "failure", watermark_before: state?.exact ?? null, error_detail: note });
      });
      return { ok: false, error: note };
    }
  }

  // Every customer against every row. Adds what is missing, corrects what differs, deletes nothing, leaves the bookmark alone.
  async reconcile() {
    await sql`update qbo_auth.state set reconcile_tried_at = now()`;
    try {
      await this.signIn();
      const count = (await this.query("SELECT COUNT(*) FROM Customer WHERE Active IN (true, false)")).totalCount;
      const records = await this.customers("ORDERBY Metadata.CreateTime");
      const unique = new Set(records.map((r) => r.Id)).size;
      if (count !== unique) throw new Error(`pagination mismatch: reported ${count}, fetched ${unique}`);
      const rows = toRows(records);
      let changed: string[] = [], extra = 0;
      await sql.begin(async (tx) => {
        await tx`select qbo_auth.still_mine(${this.id})`;
        changed = await save(tx, rows);
        [{ extra }] = await tx`select count(*)::int as extra from public.qbo_customers where qbo_id <> all(${rows.map((r) => r.qbo_id)})`;
        await this.logRun(tx, "qbo_customers_reconcile", { outcome: "success", records_fetched: records.length,
          records_filtered: records.length - rows.length, records_upserted: changed.length, affected_qbo_ids: changed.length ? changed.slice(0, 500) : null });
        await tx`update qbo_auth.state set reconcile_ok_at = now(), note = ${`full check: ${rows.length} customers, ${changed.length} corrected, ${extra} only in the table`}`;
      });
      return { ok: true, checked: rows.length, changed: changed.length, only_in_table: extra };
    } catch (e) {
      const note = String((e as Error).message).slice(0, 500);
      await this.logRun(sql, "qbo_customers_reconcile", { outcome: "failure", error_detail: note });
      return { ok: false, error: note };
    }
  }
}

// Waits for a job in progress when asked to, so an answer to "sync" always covers changes made before the call.
async function withLock(wait: boolean, work: (job: Job) => Promise<Obj>): Promise<Obj> {
  const job = new Job();
  for (const until = Date.now() + (wait ? WAIT_MS : 0);;) {
    const [{ got }] = await sql`select qbo_auth.claim(${job.id}) as got`;
    if (got === "ok") break;
    if (got !== "busy") return { ok: false, status: got };
    if (Date.now() >= until) return { ok: false, status: "busy" };
    await sleep(400);
  }
  job.started = new Date();
  job.end = Date.now() + JOB_MS;
  try { return await work(job); }
  catch (e) { return { ok: false, error: String((e as Error).message).slice(0, 300) }; }
  finally { await sql`select qbo_auth.release(${job.id})`; }
}

async function selfCheck(): Promise<Obj> {
  const status = (url: string, init?: RequestInit) =>
    fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }).then(async (r) => (await r.body?.cancel(), r.status), (e) => String(e).slice(0, 120));
  await sql`select qbo_auth.put_secret('qbo_auth_selfcheck', ${crypto.randomUUID()})`;
  const value = crypto.randomUUID();
  await sql`select qbo_auth.put_secret('qbo_auth_selfcheck', ${value})`;
  const [{ phase }] = await sql`select phase from qbo_auth.state`;
  return { phase, secrets: await secret("selfcheck") === value ? "saved and read back" : "FAILED",
    quickbooks_without_key: await status(`${QBO}/v3/company/0/companyinfo/0`), signin_without_key: await status(TOKEN_URL, { method: "POST" }) };
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-qbo-sync-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  const { job, refused } = await req.json().catch(() => ({}));
  if (job === "timer") {
    return Response.json(await withLock(false, async (j) => {
      const synced = await j.sync();
      const [{ due }] = await sql`select qbo_auth.reconcile_due() as due`;
      return synced.ok && due ? { ...synced, full_check: await j.reconcile() } : synced;
    }));
  }
  if (job === "sync") return Response.json(await withLock(true, (j) => j.sync()));
  if (job === "token") {
    const [ready] = await sql`select 1 from qbo_auth.access()`;
    return Response.json(ready && !refused ? { ok: true } : await withLock(true, async (j) => (await j.signIn(!!refused), { ok: true })));
  }
  if (job === "selfcheck") return Response.json(await selfCheck());
  return Response.json({ ok: false, error: "unknown job" }, { status: 400 });
});
