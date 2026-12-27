// OneStep GPS van points -> Supabase, once a minute. Cloud version of onestep_sync.py. Reads OneStep only (GET).
// Mode 'test' writes to schema cloud_sync_test, mode 'live' to public. Never touches a van's tracked/excluded setting. Never logs keys or places.
import postgres from "npm:postgres@3.4.7";
import { createPrivateKey, sign as cryptoSign } from "node:crypto";
import { Buffer } from "node:buffer";

const env = (name: string, fallback: string) => Deno.env.get(name) ?? fallback;
const sql = postgres(env("SUPABASE_DB_URL", ""), { max: 2, prepare: false, idle_timeout: 5 });
const API = env("ONESTEP_SYNC_API_URL", "https://track.onestepgps.com/v3/api/public");
const JOB_MS = Number(env("CLOUD_SYNC_JOB_MS", "110000"));
const MAX_POINTS = Number(env("ONESTEP_SYNC_MAX_POINTS", "5000")); // OneStep's own limit per van and request
const OVERLAP_MS = 120_000, FIRST_RUN_MS = 3_600_000;

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
const secret = async (n: string): Promise<string | null> => (await sql`select cloud_sync.get_secret(${"cloud_sync_" + n}) as v`)[0]?.v ?? null;

// ------------------------------------------------------------------ signing: a fresh 2-minute token for every request
function signer(apiKey: string, pem: string) {
  const m = pem.match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!m) throw new Error("the OneStep private key is not in PEM form");
  const key = createPrivateKey(`-----BEGIN ${m[1]}-----\n${m[2].replace(/\\n|\s/g, "").match(/.{1,64}/g)!.join("\n")}\n-----END ${m[1]}-----\n`);
  const ec = key.asymmetricKeyType === "ec";
  if (!ec && key.asymmetricKeyType !== "rsa") throw new Error("unsupported OneStep key type");
  const part = (o: Obj) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return () => {
    const head = `${part({ alg: ec ? "ES256" : "RS256", typ: "JWT" })}.${part({ access_token: apiKey, exp: Math.floor(Date.now() / 1000) + 120 })}`;
    return `${head}.${cryptoSign("sha256", Buffer.from(head), ec ? { key, dsaEncoding: "ieee-p1363" } : key).toString("base64url")}`;
  };
}

// ------------------------------------------------------------------ values, as onestep_common.py reads them
const num = (v: unknown) => typeof v === "boolean" || v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const flag = (v: unknown) => typeof v === "boolean" ? v : typeof v !== "string" ? null
  : ["1", "true"].includes(v.trim().toLowerCase()) ? true : ["0", "false"].includes(v.trim().toLowerCase()) ? false : null;
// Postgres rounds past 6 decimals where Python cuts them, so cut here too
const stamp = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v.replace(/(\.\d{6})\d+/, "$1") : null;
const iso = (d: Date) => d.toISOString().replace(/\.\d+Z$/, "Z");
const roundEven = (n: number) => Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n);

type Note = (reason: string, example: unknown) => void;
function pointRow(p: Obj, note: Note): Obj | null {
  const recorded = stamp(p.dt_tracker), received = stamp(p.dt_server), lat = num(p.lat), lng = num(p.lng);
  if (!p.device_point_id || !p.device_id || !recorded || !received) return note("point missing id or time - skipped", p.device_point_id ?? "None"), null;
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return note("point has no valid location - skipped", p.device_point_id), null;
  const d = p.device_point_detail || {}, s = p.device_state || {};
  const measure = (m: Obj | undefined, what: string, units: Record<string, number>) => {
    const v = num(m?.value);
    if (v === null) return null;
    if (m!.unit in units) return v * units[m!.unit];
    note(`unexpected ${what} unit '${m!.unit}' - ${what} not stored`, p.device_point_id);
    return null;
  };
  const heading = num(d.heading) ?? num(p.angle), sats = num(d.num_satellites);
  return {
    device_point_id: p.device_point_id, device_id: p.device_id, dt_tracker: recorded, dt_server: received, lat, lng,
    speed_kmh: measure(d.speed, "speed", { "km/h": 1, mph: 1.609344 }), heading: heading !== null && heading >= 0 && heading <= 360 ? roundEven(heading) : null,
    altitude_m: measure(d.altitude, "altitude", { m: 1 }), ignition: typeof d.acc === "boolean" ? d.acc : null,
    drive_status: s.drive_status ?? null, drive_status_id: s.drive_status_id ?? null, hdop: num(d.hdop), num_satellites: sats === null ? null : Math.trunc(sats),
    last_known_loc: flag(d.last_known_loc) ?? flag(p.params?.last_known_loc), predicted: flag(d.predicted), historic: flag(d.historic),
  };
}

async function run(): Promise<Obj> {
  const [apiKey, pem] = [await secret("onestep_api_key"), await secret("onestep_private_key")];
  if (!apiKey || !pem) return { ok: false, status: "no key yet" };
  const id = crypto.randomUUID();
  const [{ got }] = await sql`select cloud_sync.claim('onestep', ${id}) as got`;
  if (got !== "test" && got !== "live") return { ok: false, status: got };
  const live = got === "live", started = new Date(), end = Date.now() + JOB_MS, warnings: string[] = [];
  const table = (t: string) => sql(`${live ? "public" : "cloud_sync_test"}.${t}`);
  const mine = (tx: postgres.TransactionSql) => tx`select cloud_sync.still_mine('onestep', ${id}, ${got})`;
  const logRun = (tx: postgres.TransactionSql, r: Obj) => tx`insert into ${table("qbt_sync_runs")} ${tx({ script_name: "onestep_sync", run_type: "onestep_minute", started_at: started, ended_at: new Date(), api_calls: calls, ...r } as Obj)}`;
  let calls = 0, error: string | null = null, out: Obj = {};
  try {
    const sign = signer(apiKey, pem);
    const get = async (path: string, params: string[][]): Promise<Obj> => {
      const left = end - Date.now();
      if (left <= 0) throw new Error("out of time; the next run continues");
      const res = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${sign()}` }, signal: AbortSignal.timeout(left) });
      calls++;
      // no waiting on 429: this run stops and the next one carries on from the same bookmark
      if (!res.ok) { await res.body?.cancel(); throw new Error(`[${path}] HTTP ${res.status} from OneStep`); }
      return await res.json();
    };
    const [state] = await sql`select (fetched_through ->> 'dt_server')::timestamptz as bookmark from ${table("qbt_sync_state")} where script_name = 'onestep_sync'`;
    const from = state?.bookmark ? new Date(state.bookmark.getTime() - OVERLAP_MS) : new Date(started.getTime() - FIRST_RUN_MS);
    if (from >= started) throw new Error("the bookmark is not in the past. Refusing to run; nothing written.");

    const devices = await get("device-info", ["device_id", "display_name", "factory_id", "make", "model", "active_state", "dt_tracker"].map((f) => [f, "1"])) as unknown as Obj[];
    if (!Array.isArray(devices) || !devices.length) throw new Error("[device-info] OneStep returned no devices. Refusing to continue.");
    if (devices.some((d) => !d?.device_id)) throw new Error("[device-info] a device has no device_id");
    const tracking = new Map((await sql`select device_id, tracking from ${table("onestep_devices")}`).map((r) => [r.device_id as string, r.tracking as string]));
    for (const d of devices) {
      if (tracking.has(d.device_id)) continue;
      tracking.set(d.device_id, "tracked");
      warnings.push(`NEW OneStep device ${d.device_id} ('${d.display_name}', state '${d.active_state}') will be stored as TRACKED. If it is not one of our vans, mark it excluded in onestep_devices.`);
    }
    const listed = new Set(devices.map((d) => d.device_id));
    for (const gone of [...tracking.keys()].filter((d) => !listed.has(d)).sort()) warnings.push(`Device ${gone} is in onestep_devices but OneStep no longer lists it. Left unchanged.`);
    const wanted = devices.filter((d) => d.active_state === "active" && tracking.get(d.device_id) === "tracked").map((d) => d.device_id).sort();
    if (!wanted.length) warnings.push("No active tracked devices to fetch.");

    const rows = new Map<string, Obj>(), problems = new Map<string, { count: number; example: unknown }>();
    const note: Note = (reason, example) => { const p = problems.get(reason) ?? { count: 0, example }; p.count++; problems.set(reason, p); };
    const cut: string[] = []; // the last time of each van that hit the limit
    if (wanted.length) {
      const data = await get("device-point", [...wanted.map((d) => ["device_id_list", d]), ["dt_server_from", iso(from)], ["dt_server_to", iso(started)], ["limit", String(MAX_POINTS)], ["sort", "dt_server"]]);
      const lists: Obj[] = Array.isArray(data?.device_list) ? data.device_list : Array.isArray(data?.result_list) ? [data] : [];
      if (lists.length !== wanted.length) throw new Error(`[device-point] asked for ${wanted.length} device(s) but got ${lists.length} list(s). Refusing to guess which data belongs where.`);
      for (const { result_list } of lists) {
        if (!Array.isArray(result_list)) throw new Error("[device-point] an entry has no result_list");
        let previous = -Infinity;
        for (const p of result_list) {
          if (!wanted.includes(p?.device_id)) throw new Error("[device-point] OneStep returned a point for a device that was not requested. Refusing to store it.");
          const t = Date.parse(p.dt_server);
          if (t < previous) throw new Error("[device-point] points are not oldest-first. Refusing: the catch-up logic depends on this order.");
          if (!Number.isNaN(t)) previous = t;
          const row = pointRow(p, note);
          if (row) rows.set(row.device_point_id, row);
        }
        if (result_list.length >= MAX_POINTS) {
          const last = stamp(result_list.at(-1).dt_server);
          if (!last) throw new Error("[device-point] a device hit the limit and its last point has no dt_server");
          cut.push(last);
        }
      }
    }
    const bookmark = cut.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? started.toISOString();
    if (cut.length) warnings.push(`${cut.length} device(s) hit OneStep's ${MAX_POINTS}-point limit for this window. Bookmark set to ${iso(new Date(bookmark))}; the next runs will continue from there (normal after an outage).`);
    for (const [reason, p] of [...problems].sort(([a], [b]) => a < b ? -1 : 1)) warnings.push(`${reason}: ${p.count} point(s), e.g. ${p.example}`);

    await sql.begin(async (tx) => {
      await mine(tx);
      const save = async (name: string, key: string, list: Obj[], saved: string) => {
        for (let i = 0; i < list.length; i += 500) {
          const cols = Object.keys(list[0]).map((c) => `"${c}"`).join(", ");
          await tx`insert into ${table(name)} (${tx.unsafe(cols)}, ${tx(saved)}) select ${tx.unsafe(cols)}, ${started} from jsonb_populate_recordset(null::${table(name)}, ${tx.json(list.slice(i, i + 500))})
            on conflict (${tx(key)}) do update set ${tx.unsafe([...Object.keys(list[0]).filter((c) => c !== key), saved].map((c) => `"${c}" = excluded."${c}"`).join(", "))}`;
        }
      };
      await save("onestep_devices", "device_id", devices.map((d) => ({ device_id: d.device_id, display_name: d.display_name ?? null, factory_id: d.factory_id ?? null, make: d.make ?? null, model: d.model ?? null,
        active_state: d.active_state ?? null, last_point_at: stamp(d.dt_tracker) })), "updated_at");
      await save("onestep_points", "device_point_id", [...rows.values()], "synced_at");
      const row = { script_name: "onestep_sync", fetched_through: tx.json({ dt_server: bookmark }), last_run_at: started, consecutive_failures: 0, last_error: null, updated_at: new Date(), ...(rows.size ? { last_change_at: started } : {}) } as Obj;
      await tx`insert into ${table("qbt_sync_state")} ${tx(row)} on conflict (script_name) do update set ${tx(row)}`;
      if (warnings.length) await logRun(tx, { status: "warning", records_upserted: rows.size, details: tx.json({ warnings, window_from: iso(from), window_to: iso(started), devices_fetched: wanted.length }) });
      await tx`update cloud_sync.jobs set heartbeat = ${started} where name = 'onestep'`;
    });
    out = { points: rows.size, warnings: warnings.length };
  } catch (e) {
    error = String((e as Error).message).slice(0, 4000);
    await sql.begin(async (tx) => {
      await mine(tx);
      await logRun(tx, { status: "error", error_text: error });
      await tx`insert into ${table("qbt_sync_state")} as s (script_name, last_run_at, consecutive_failures, last_error) values ('onestep_sync', ${started}, 1, ${error})
        on conflict (script_name) do update set last_run_at = excluded.last_run_at, consecutive_failures = s.consecutive_failures + 1, last_error = excluded.last_error, updated_at = now()`;
    }).catch(() => {});
  }
  await sql`select cloud_sync.release('onestep', ${id}, ${error})`;
  return error ? { ok: false, error: error.slice(0, 300) } : { ok: true, mode: got, ...out, api_calls: calls };
}

Deno.serve(async (req) => {
  const given = req.headers.get("x-cloud-sync-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  return Response.json(await run());
});
