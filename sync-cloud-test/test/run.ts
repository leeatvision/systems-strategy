// Runs the function against pretend OneStep and QuickBooks servers and a local Postgres (stubs.sql + setup.sql).
// Checks the parts that could hurt real data: key saving, row matching, the server-is-running stop, the hand back.
import postgres from "npm:postgres@3.4.7";
import { generateKeyPairSync } from "node:crypto";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, onnotice: () => {} });
let key = "key-1", used: string[] = [], bad = 0;
const check = (name: string, ok: boolean, extra: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", name, ok ? "" : extra); };
const t = (min: number) => new Date(Date.now() - min * 60000).toISOString();
const customers = Array.from({ length: 2300 }, (_, i) => ({ Id: String(i + 1), SyncToken: "0", DisplayName: i % 5 ? `C${i}` : `LGI Homes ${i}`, FullyQualifiedName: `C${i}`, Active: true, Balance: 1.5, Job: false, Notes: "  hi ", MetaData: { CreateTime: t(9e5), LastUpdatedTime: t(i === 7 ? 5 : 9e4) } }));
const point = (id: string, dev: string, at: string, extra = {}) => ({ device_point_id: id, device_id: dev, dt_tracker: at, dt_server: at.replace("Z", "123456Z"), lat: 39.7, lng: -105, device_point_detail: { speed: { value: 10, unit: "mph" }, heading: 90, acc: true }, device_state: { drive_status: "driving" }, params: { last_known_loc: "0" }, ...extra });
Deno.serve({ port: 5601, onListen: () => {} }, async (req) => {
  const u = new URL(req.url);
  if (u.pathname === "/token") {
    const sent = new URLSearchParams(await req.text()).get("refresh_token")!; used.push(sent);
    if (sent !== key) return Response.json({ error: "invalid_grant" }, { status: 400 });
    key = `key-${used.length + 1}`; return Response.json({ access_token: "at", refresh_token: key });
  }
  if (u.pathname.startsWith("/v3/")) {
    const q = u.searchParams.get("query"); if (!q) return new Response("", { status: 401 });
    const start = Number(q.match(/STARTPOSITION (\d+)/)![1]);
    const since = q.match(/LastUpdatedTime > '([^']+)'/)?.[1];
    const list = since ? customers.filter((c) => c.MetaData.LastUpdatedTime > new Date(since).toISOString()) : customers;
    return Response.json({ QueryResponse: { Customer: list.slice(start - 1, start + 999) } });
  }
  if (req.headers.get("authorization")?.split(".").length !== 3) return new Response("", { status: 401 });
  if (u.pathname === "/device-info") return Response.json(["A", "B", "X"].map((d) => ({ device_id: d, active_state: "active" })));
  check("excluded van is never requested", !u.searchParams.getAll("device_id_list").includes("X"));
  return Response.json({ device_list: [{ result_list: [point("p1", "A", t(3)), point("p2", "A", t(2))] }, { result_list: [point("p3", "B", t(2)), point("p4", "B", t(1), { lat: 0, lng: 0 })] }] });
});
const callKey = (await sql`select sync_test.get_secret('sync_test_call_key') v`)[0].v;
const call = async (test: string, k = callKey) => { const r = await fetch("http://localhost:8000", { method: "POST", headers: { "x-sync-test-key": k }, body: JSON.stringify({ test }) }); return r.ok ? await r.json() : r.status; };
const server = async (a: string, d = {}) => (await sql`select public.sync_test_server(${a}, ${sql.json(d)}) v`)[0].v;
check("wrong password is refused", await call("qbo", "x".repeat(64)) === 403);
const sc = await call("selfcheck"); check("self check", sc.secrets.startsWith("saved") && sc.signing === "ok" && sc.writing_to_live_tables === "blocked", sc);
const q = { qbo_client_id: "i", qbo_client_secret: "s", qbo_refresh_token: "key-1", qbo_realm_id: "1" };
check("not started before it is opened", (await server("qbo_start", q)).status === "not_ready");
await sql`update sync_test.tests set phase = 'ready'`;
check("refuses while the server sync is running", (await server("qbo_start", q)).status === "server_active");
await sql`update public.qbo_sync_state set last_run_at = now() - interval '5 minutes'`;
check("starts once the server is paused", (await server("qbo_start", q)).status === "started");
check("second start does nothing", (await server("qbo_start", { ...q, qbo_refresh_token: "OLD" })).status === "running");
let r = await call("qbo"); check("full read", r.ok, r);
let [run] = await sql`select * from sync_test.runs order by id desc limit 1`;
check("full read counts", run.kind === "full" && run.fetched === 2300 && run.excluded === 460 && run.written === 1840 && run.key_changed, run);
r = await call("qbo"); [run] = await sql`select * from sync_test.runs order by id desc limit 1`;
check("catch-up finds only the changed one", r.ok && run.kind === "catch-up" && run.fetched === 1 && run.bookmark_after.toISOString() === customers[7].MetaData.LastUpdatedTime, run);
const two = await Promise.all([call("qbo"), call("qbo")]); check("two at once: one runs, one steps aside", two.filter((x) => x.skipped).length === 1, two);
check("no old key was ever reused", new Set(used).size === used.length, used);
check("live customer table untouched", Number((await sql`select count(*) n from public.qbo_customers`)[0].n) === 0);
const [c] = await sql`select * from sync_test.qbo_customers where qbo_id = '2'`; check("row values", c.notes === "hi" && Number(c.balance) === 1.5 && c.qbo_full_payload.Id === "2" && c.company_name === null, c);
await sql`update sync_test.tests set busy_until = clock_timestamp() + interval '1 minute' where name = 'qbo'`;
check("hand back waits for a run in progress", (await server("qbo_finish")).status === "wait");
await sql`update sync_test.tests set busy_until = null where name = 'qbo'`;
const back = await server("qbo_finish"); check("hands back the newest key", back.status === "ok" && back.refresh_token === key, back);
check("nothing runs after the hand back", (await call("qbo")).skipped === true);
await sql`update sync_test.tests set phase = 'running', started_at = now() - interval '1 minute' where name = 'qbo'`; await sql`update public.qbo_sync_state set last_run_at = now()`;
const n = used.length; await call("qbo"); check("stops without using the key if the server wakes up", used.length === n && (await sql`select phase from sync_test.tests where name = 'qbo'`)[0].phase === "server_active");
check("and won't hand back a stale key", (await server("qbo_finish")).status === "server_active");
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string;
check("OneStep starts", (await server("onestep_start", { onestep_api_key: "k", onestep_private_key: pem.replace(/\n/g, "\r\n") })).status === "started");
await call("onestep"); r = await call("onestep"); check("OneStep run twice", r.ok, r);
const pts = await sql`select * from sync_test.onestep_points order by 1`;
check("3 points, no duplicates, bad location skipped", pts.length === 3 && Math.abs(pts[0].speed_kmh - 16.09344) < 1e-9 && pts[0].last_known_loc === false, pts);
console.log(bad ? `${bad} FAILED` : "ALL PASSED"); Deno.exit(bad ? 1 : 0);
