// Test copies of onestep_sync.py and qbo_sync.py / qbo_reconcile.py. Reads OneStep and QuickBooks (GET only) and writes
// only to schema sync_test. Called once a minute by the database timer; never logs keys, names or locations.
import postgres from "npm:postgres@3.4.7";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { Buffer } from "node:buffer";

const env = (name: string, fallback: string) => Deno.env.get(name) ?? fallback;
const sql = postgres(env("SUPABASE_DB_URL", ""), { max: 1, prepare: false, idle_timeout: 5 });
const ONESTEP = env("SYNC_TEST_ONESTEP_URL", "https://track.onestepgps.com/v3/api/public");
const QBO = env("SYNC_TEST_QBO_URL", "https://quickbooks.api.intuit.com");
const QBO_TOKEN = env("SYNC_TEST_QBO_TOKEN_URL", "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
const OFFSET_MS = Number(env("SYNC_TEST_OFFSET_MS", "20000")); // stay clear of the server's calls at :00
const PAGE = 1000, MAX_POINTS = 5000;

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
type Result = { api_calls: number; fetched: number; excluded: number; written: number; key_changed?: boolean; bookmark: string | null; note?: string };

const secret = async (name: string): Promise<string> => {
  const [row] = await sql`select sync_test.get_secret(${"sync_test_" + name}) as v`;
  if (!row?.v) throw new Error(`secret ${name} is missing`);
  return row.v;
};

async function getJson(url: string, headers: HeadersInit, label: string): Promise<Obj> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) });
  if (!res.ok) {
    await res.body?.cancel();
    // no waiting on 429: this run stops and the next one carries on from the same bookmark
    throw new Error(`${label}: HTTP ${res.status}`);
  }
  return await res.json();
}

// Rows go in as the role that has no rights on live tables.
async function save(table: "qbo_customers" | "onestep_points", key: string, rows: Obj[]): Promise<number> {
  if (!rows.length) return 0;
  const cols = Object.keys(rows[0]);
  let n = 0;
  await sql.begin(async (tx) => {
    await tx`set local role sync_test_runner`;
    for (let i = 0; i < rows.length; i += 500) {
      const res = await tx`
        insert into ${tx("sync_test." + table)} (${tx(cols)})
        select ${tx(cols)} from jsonb_populate_recordset(null::${tx("sync_test." + table)}, ${tx.json(rows.slice(i, i + 500))})
        on conflict (${tx(key)}) do update set ${tx.unsafe(cols.filter((c) => c !== key).map((c) => `"${c}" = excluded."${c}"`).join(", "))}`;
      n += res.count;
    }
  });
  return n;
}

// ------------------------------------------------------------------ OneStep
function pemKey(text: string) {
  const m = text.match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!m) throw new Error("the OneStep private key is not in PEM form");
  const body = m[2].replace(/\\n|\s/g, "").match(/.{1,64}/g)!.join("\n");
  return createPrivateKey(`-----BEGIN ${m[1]}-----\n${body}\n-----END ${m[1]}-----\n`);
}

function signer(apiKey: string, pem: string) {
  const key = pemKey(pem);
  const ec = key.asymmetricKeyType === "ec";
  if (!ec && key.asymmetricKeyType !== "rsa") throw new Error("unsupported OneStep key type");
  const part = (o: Obj) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return () => {
    const head = `${part({ alg: ec ? "ES256" : "RS256", typ: "JWT" })}.${part({ access_token: apiKey, exp: Math.floor(Date.now() / 1000) + 120 })}`;
    const sig = cryptoSign("sha256", Buffer.from(head), ec ? { key, dsaEncoding: "ieee-p1363" } : key);
    return `${head}.${sig.toString("base64url")}`;
  };
}

const num = (v: unknown) => typeof v === "boolean" || v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const flag = (v: unknown) => typeof v === "boolean" ? v
  : typeof v === "string" && ["1", "true"].includes(v.trim().toLowerCase()) ? true
  : typeof v === "string" && ["0", "false"].includes(v.trim().toLowerCase()) ? false : null;
// Postgres rounds past 6 decimals where Python cuts them, so cut here too
const stamp = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v.replace(/(\.\d{6})\d+/, "$1") : null;
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");

export function pointRow(p: Obj, syncedAt: string): Obj | null {
  const lat = num(p.lat), lng = num(p.lng), recorded = stamp(p.dt_tracker), received = stamp(p.dt_server);
  if (!p.device_point_id || !p.device_id || !recorded || !received) return null;
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return null;
  const d = p.device_point_detail ?? {}, s = p.device_state ?? {};
  const speed = num(d.speed?.value), heading = num(d.heading) ?? num(p.angle), sats = num(d.num_satellites);
  return {
    device_point_id: p.device_point_id, device_id: p.device_id, dt_tracker: recorded, dt_server: received, lat, lng,
    speed_kmh: speed === null ? null : d.speed.unit === "km/h" ? speed : d.speed.unit === "mph" ? speed * 1.609344 : null,
    heading: heading !== null && heading >= 0 && heading <= 360 ? Math.round(heading) : null,
    altitude_m: d.altitude?.unit === "m" ? num(d.altitude.value) : null,
    ignition: typeof d.acc === "boolean" ? d.acc : null,
    drive_status: s.drive_status ?? null, drive_status_id: s.drive_status_id ?? null, hdop: num(d.hdop),
    num_satellites: sats === null ? null : Math.trunc(sats),
    last_known_loc: flag(d.last_known_loc) ?? flag(p.params?.last_known_loc),
    predicted: flag(d.predicted), historic: flag(d.historic), synced_at: syncedAt,
  };
}

async function onestep(test: Obj): Promise<Result> {
  const sign = signer(await secret("onestep_api_key"), await secret("onestep_private_key"));
  const get = (path: string, params: URLSearchParams) => getJson(`${ONESTEP}/${path}?${params}`, { Authorization: `Bearer ${sign()}` }, `OneStep ${path}`);
  const now = new Date();
  const from = test.bookmark ? new Date(test.bookmark.getTime() - 120_000) : new Date(now.getTime() - 3_600_000);
  const devices = await get("device-info", new URLSearchParams({ device_id: "1", active_state: "1" })) as unknown as Obj[];
  if (!Array.isArray(devices) || !devices.length) throw new Error("OneStep returned no devices");
  const excluded = new Set((await sql`select device_id from public.onestep_devices where tracking = 'excluded'`).map((r) => r.device_id));
  const wanted = devices.filter((d) => d.active_state === "active" && !excluded.has(d.device_id)).map((d) => d.device_id).sort();
  if (!wanted.length) throw new Error("no active tracked devices");
  const params = new URLSearchParams(wanted.map((id) => ["device_id_list", id]));
  for (const [k, v] of Object.entries({ dt_server_from: iso(from), dt_server_to: iso(now), limit: String(MAX_POINTS), sort: "dt_server" })) params.append(k, v);
  const data = await get("device-point", params);
  const lists: Obj[] = Array.isArray(data.device_list) ? data.device_list : Array.isArray(data.result_list) ? [data] : [];
  if (lists.length !== wanted.length) throw new Error(`asked for ${wanted.length} devices, got ${lists.length} lists`);
  const rows = new Map<string, Obj>();
  let fetched = 0, bookmark = iso(now), skipped = 0;
  for (const { result_list } of lists) {
    if (!Array.isArray(result_list)) throw new Error("a device has no result_list");
    fetched += result_list.length;
    for (const p of result_list) {
      if (!wanted.includes(p.device_id)) throw new Error("OneStep returned a device that was not requested");
      const row = pointRow(p, now.toISOString());
      if (row) rows.set(row.device_point_id, row); else skipped++;
    }
    if (result_list.length >= MAX_POINTS) { // more to come: continue from the last point received
      const last = result_list.at(-1).dt_server;
      if (Date.parse(last) < Date.parse(bookmark)) bookmark = last;
    }
  }
  const written = await save("onestep_points", "device_point_id", [...rows.values()]);
  return { api_calls: 2, fetched, excluded: skipped, written, bookmark };
}

// ------------------------------------------------------------------ QuickBooks Online
const text = (v: unknown) => v == null ? null : String(v).trim() || null;
const bool = (v: unknown) => typeof v === "boolean" ? v : typeof v === "string" ? ({ true: true, false: false } as Obj)[v.trim().toLowerCase()] ?? null : null;
const isLgi = (r: Obj) => `${r.FullyQualifiedName ?? ""}\n${r.DisplayName ?? ""}`.toLowerCase().includes("lgi homes");

export function customerRow(r: Obj, syncedAt: string): Obj {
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
    qbo_last_updated_at: text(r.MetaData?.LastUpdatedTime), synced_to_supabase_at: syncedAt, qbo_full_payload: r,
  };
}

// QuickBooks replaces its sign-in key as it is used, so the new one is saved and read back before anything else happens.
async function qboAccess(): Promise<{ token: string; changed: boolean }> {
  const old = await secret("qbo_refresh_token");
  await sql`select sync_test.put_secret('sync_test_qbo_refresh_token', ${old})`; // prove saving works before using the key
  const basic = btoa(`${await secret("qbo_client_id")}:${await secret("qbo_client_secret")}`);
  const res = await fetch(QBO_TOKEN, {
    method: "POST", signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: old }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`QuickBooks sign-in: HTTP ${res.status} ${String(body.error ?? "").slice(0, 60)}`);
  const changed = !!body.refresh_token && body.refresh_token !== old;
  for (let i = 1; changed; i++) {
    try {
      await sql`select sync_test.put_secret('sync_test_qbo_refresh_token', ${body.refresh_token})`;
      if (await secret("qbo_refresh_token") === body.refresh_token) break;
      throw new Error("read back a different value");
    } catch {
      if (i === 6) throw new Error("THE NEW QUICKBOOKS KEY COULD NOT BE SAVED");
      await new Promise((r) => setTimeout(r, i * 1000));
    }
  }
  return { token: body.access_token, changed };
}

async function qbo(test: Obj, full: boolean): Promise<Result> {
  const realm = await secret("qbo_realm_id");
  const { token, changed } = await qboAccess();
  const since = iso(new Date(test.bookmark.getTime() - 60_000)).replace("Z", "+00:00");
  const where = full ? "ORDERBY Metadata.CreateTime" : `AND Metadata.LastUpdatedTime > '${since}' ORDERBY Metadata.LastUpdatedTime`;
  const seen = new Set<string>();
  let calls = 0, fetched = 0, excluded = 0, written = 0, newest = test.bookmark.getTime(), bookmark: string = test.bookmark.toISOString();
  for (let start = 1;; start += PAGE) {
    const query = `SELECT * FROM Customer WHERE Active IN (true, false) ${where} STARTPOSITION ${start} MAXRESULTS ${PAGE}`;
    const data = await getJson(`${QBO}/v3/company/${realm}/query?${new URLSearchParams({ query, minorversion: "75" })}`,
      { Authorization: `Bearer ${token}`, Accept: "application/json" }, "QuickBooks customers");
    const batch: Obj[] = data.QueryResponse?.Customer ?? [];
    calls++;
    fetched += batch.length;
    const kept = batch.filter((r) => !isLgi(r));
    excluded += batch.length - kept.length;
    const now = new Date().toISOString();
    for (const r of kept) {
      if (!r.Id || seen.has(r.Id)) throw new Error("a customer has no id or came back twice");
      seen.add(r.Id);
    }
    written += await save("qbo_customers", "qbo_id", kept.map((r) => customerRow(r, now)));
    for (const r of batch) {
      const t = Date.parse(r.MetaData?.LastUpdatedTime);
      if (t > newest) { newest = t; bookmark = r.MetaData.LastUpdatedTime; }
    }
    if (batch.length < PAGE) break;
  }
  // a full read leaves the bookmark alone, so the first catch-up run still has something to find
  return { api_calls: calls + 1, fetched, excluded, written, key_changed: changed, bookmark: full ? test.bookmark.toISOString() : bookmark };
}

// ------------------------------------------------------------------ entry
async function selfCheck(): Promise<Obj> {
  const status = (url: string, init?: RequestInit) =>
    fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }).then(async (r) => (await r.body?.cancel(), r.status), (e) => String(e).slice(0, 120));
  await sql`select sync_test.put_secret('sync_test_selfcheck', 'one')`;
  await sql`select sync_test.put_secret('sync_test_selfcheck', 'two')`;
  const { privateKey } = (await import("node:crypto")).generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
  const blocked = await sql.begin(async (tx) => {
    await tx`set local role sync_test_runner`;
    await tx`update public.qbo_customers set notes = notes where false`;
  }).then(() => "NOT BLOCKED", () => "blocked");
  return {
    secrets: await secret("selfcheck") === "two" ? "saved and read back" : "FAILED",
    signing: signer("x", pem)().split(".").length === 3 ? "ok" : "FAILED",
    writing_to_live_tables: blocked,
    onestep_without_key: await status(`${ONESTEP}/device-info`),
    quickbooks_without_key: await status(`${QBO}/v3/company/0/companyinfo/0`),
    quickbooks_signin_without_key: await status(QBO_TOKEN, { method: "POST" }),
  };
}

async function run(name: "onestep" | "qbo") {
  if (name === "onestep") await new Promise((r) => setTimeout(r, OFFSET_MS));
  const [test] = await sql`select * from sync_test.claim(${name})`;
  if (!test) return { skipped: true };
  const full = name === "qbo" && !test.full_done_at && test.full_attempts < 2;
  if (full) await sql`update sync_test.tests set full_attempts = full_attempts + 1 where name = 'qbo'`;
  const [{ id }] = await sql`insert into sync_test.runs (test, kind, bookmark_before) values (${name}, ${full ? "full" : "catch-up"}, ${test.bookmark}) returning id`;
  try {
    const r = name === "qbo" ? await qbo(test, full) : await onestep(test);
    await sql`update sync_test.runs set finished_at = clock_timestamp(), ok = true, api_calls = ${r.api_calls}, fetched = ${r.fetched},
      excluded = ${r.excluded}, written = ${r.written}, key_changed = ${r.key_changed ?? null}, bookmark_after = ${r.bookmark} where id = ${id}`;
    await sql`update sync_test.tests set bookmark = ${r.bookmark}, busy_until = null,
      full_done_at = case when ${full} then clock_timestamp() else full_done_at end where name = ${name}`;
    return { ok: true };
  } catch (e) {
    const note = String((e as Error).message).slice(0, 300);
    await sql`update sync_test.runs set finished_at = clock_timestamp(), ok = false, note = ${note} where id = ${id}`;
    await sql`update sync_test.tests set busy_until = null where name = ${name}`;
    return { ok: false, note };
  }
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-sync-test-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  const { test } = await req.json();
  const out = test === "selfcheck" ? await selfCheck() : test === "qbo" || test === "onestep" ? await run(test) : { error: "unknown test" };
  return Response.json(out);
});
