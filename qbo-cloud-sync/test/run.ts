// Runs the function against a pretend QuickBooks and a local Postgres (stubs.sql + setup.sql): the key, the lock,
// matching rows, failures, the switch and the way back. Usage: see run.sh
import postgres from "npm:postgres@3.4.7";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 2, onnotice: () => {} });
let bad = 0;
const check = (name: string, ok: unknown, extra: unknown = "") => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", name, ok ? "" : JSON.stringify(extra)); };
const t = (min: number) => new Date(Date.now() - min * 60000).toISOString().replace(/\.\d+Z/, "Z");
// deno-lint-ignore no-explicit-any
const customers: any[] = Array.from({ length: 2300 }, (_, i) => ({ Id: String(i + 1), SyncToken: "0", DisplayName: i % 5 ? `C${i}` : `LGI Homes ${i}`, FullyQualifiedName: `C${i}`, Active: true, Balance: 1.5, Job: false, Level: 1, Notes: "  hi ", MetaData: { CreateTime: t(9e5), LastUpdatedTime: t(9e4) } }));
// pretend QuickBooks: strict about keys (an old one never works again)
let key = "key-1", token = "", signIns = 0, fail = 0, wrongCount = false, slow = 0;
const used: string[] = [];
Deno.serve({ port: 5601, onListen: () => {} }, async (req) => {
  const u = new URL(req.url);
  if (u.pathname === "/token") {
    const sent = new URLSearchParams(await req.text()).get("refresh_token");
    if (!sent) return new Response("", { status: 400 });
    used.push(sent); signIns++;
    if (sent !== key) return Response.json({ error: "invalid_grant" }, { status: 400 });
    key = `key-${used.length + 1}`; token = `at-${used.length}`;
    return Response.json({ access_token: token, refresh_token: key, expires_in: 3600 });
  }
  const q = u.searchParams.get("query");
  if (!q || req.headers.get("authorization") !== `Bearer ${token}`) return new Response("", { status: 401 });
  if (slow) await new Promise((r) => setTimeout(r, slow));
  if (fail) { fail--; return new Response("", { status: 500 }); }
  if (q.includes("COUNT(*)")) return Response.json({ QueryResponse: { totalCount: customers.length + (wrongCount ? 1 : 0) } });
  const start = Number(q.match(/STARTPOSITION (\d+)/)![1]), since = q.match(/LastUpdatedTime > '([^']+)'/)?.[1];
  const list = since ? customers.filter((c) => Date.parse(c.MetaData.LastUpdatedTime) > Date.parse(since)) : customers;
  return Response.json({ QueryResponse: { Customer: list.slice(start - 1, start + 999) } });
});
const callKey = (await sql`select qbo_auth.get_secret('qbo_auth_call_key') v`)[0].v;
const call = async (body: unknown, k = callKey) => { const r = await fetch("http://localhost:8000", { method: "POST", headers: { "x-qbo-sync-key": k }, body: JSON.stringify(body) }); return r.ok ? await r.json() : r.status; };
const job = (name: string) => call({ job: name });
const server = async (a: string, d = {}) => (await sql`select public.qbo_move_server(${a}, ${sql.json(d)}) v`)[0].v;
const state = async () => (await sql`select * from qbo_auth.state`)[0];
const live = async () => Number((await sql`select count(*) n from public.qbo_customers`)[0].n);
const lastRun = async (name = "qbo_customers") => (await sql`select * from public.qbo_sync_runs where sync_name = ${name} order by id desc limit 1`)[0];
const keys = { client_id: "i", client_secret: "s", refresh_token: "key-1", realm_id: "1" };

check("wrong password is refused", await call({ job: "sync" }, "x".repeat(64)) === 403);
const sc = await job("selfcheck"); check("self check while closed", sc.phase === "closed" && sc.secrets.startsWith("saved"), sc);
check("does nothing before the switch", (await job("timer")).status === "closed" && (await job("token")).status === "closed" && await live() === 0 && !signIns);
check("switch refused until approved", (await server("switch", keys)).status === "closed");
await sql`update qbo_auth.state set phase = 'ready'`;
await sql`update public.qbo_sync_state set last_run_at = now()`;
check("switch refused while the server is syncing", (await server("switch", keys)).status === "server_active" && !(await sql`select qbo_auth.ready() r`)[0].r);
await sql`update public.qbo_sync_state set last_run_at = now() - interval '5 minutes'`;
check("switch", (await server("switch", keys)).status === "cloud" && (await sql`select qbo_auth.ready() r`)[0].r);
check("repeating the switch can't put an old key back", (await server("switch", { ...keys, refresh_token: "OLD" })).status === "cloud" && (await sql`select qbo_auth.get_secret('qbo_auth_refresh_token') v`)[0].v === "key-1");
let st = await server("status"); check("not reported done before the first run", !st.synced && !st.checked, st);
let r = await job("timer");
check("first run: sync, then full check fills the table", r.ok && r.full_check?.ok && r.full_check.changed === 1840 && await live() === 1840, r);
st = await server("status"); check("reported done", st.synced && st.checked, st);
r = await job("timer"); check("next run changes nothing and signs in no more", r.ok && r.changed === 0 && !r.full_check && signIns === 1, [r, signIns]);
const runs = Number((await sql`select count(*) n from public.qbo_sync_runs`)[0].n);
await job("timer"); check("quiet runs add nothing to the log", Number((await sql`select count(*) n from public.qbo_sync_runs`)[0].n) === runs);

const c = customers[7], at = t(2); c.DisplayName = "New name"; c.MetaData = { ...c.MetaData, LastUpdatedTime: at };
r = await job("sync"); let run = await lastRun();
check("a change is saved once", r.changed === 1 && (await sql`select display_name d from public.qbo_customers where qbo_id = '8'`)[0].d === "New name" && run.records_upserted === 1 && run.affected_qbo_ids[0] === "8" && run.watermark_after.getTime() === Date.parse(at), [r, run]);
const stamp = (await sql`select synced_to_supabase_at s from public.qbo_customers where qbo_id = '8'`)[0].s;
await job("sync"); check("and not re-saved every minute", (await sql`select synced_to_supabase_at s from public.qbo_customers where qbo_id = '8'`)[0].s.getTime() === stamp.getTime());
c.Notes = "second edit in the same second"; r = await job("sync"); check("a second edit in the same second is caught", r.changed === 1, r);
customers[5].DisplayName = "LGI Homes new"; customers.push({ ...customers[1], Id: "9001", DisplayName: "LGI Homes z", MetaData: { CreateTime: t(1), LastUpdatedTime: t(1) } });
r = await job("sync"); check("LGI stays out but moves the bookmark", r.changed === 0 && await live() === 1840 && (await lastRun()).records_filtered >= 1, [r, await lastRun()]);

// key and token
await sql`update qbo_auth.state set access_expires_at = now() + interval '5 minutes'`;
check("a nearly used-up token isn't handed out", (await sql`select * from qbo_auth.access()`).length === 0);
r = await job("token"); let a = await sql`select * from qbo_auth.access()`;
check("token job makes a fresh one", r.ok && a[0].token === token && a[0].company === "1" && signIns === 2 && (await state()).key_changes === 2, [r, a, signIns]);
await call({ job: "token", refused: true }); check("a refusal right after a new token doesn't sign in again", signIns === 2);
await sql`update qbo_auth.state set access_saved_at = now() - interval '5 minutes'`;
await call({ job: "token", refused: true }); a = await sql`select * from qbo_auth.access()`; check("a real refusal does", signIns === 3 && a[0].token === token);
token = "revoked"; r = await job("sync"); check("a sync whose token is refused signs in and carries on", r.ok && signIns === 4, [r, signIns]);
await sql`update qbo_auth.state set access_expires_at = now()`;
const many = await Promise.all([job("sync"), job("token"), job("sync"), job("token"), job("timer")]);
check("five calls at once: one sign-in, app calls all answered", signIns === 5 && many.slice(0, 4).every((x) => x.ok), [many, signIns]);
check("no key was ever used twice", new Set(used).size === used.length, used);

// the new key can't be saved at first (the first proof-of-saving call works, the next two saves fail)
await sql.unsafe(`create sequence qbo_auth.t; alter function qbo_auth.save_tokens(text, int, text) rename to save_tokens_real;
  create function qbo_auth.save_tokens(a text, b int, c text) returns void language plpgsql as $$ begin
    perform setval('qbo_auth.t', nextval('qbo_auth.t')); if (select last_value from qbo_auth.t) < 3 then raise exception 'database busy'; end if; perform qbo_auth.save_tokens_real(a, b, c); end $$;`);
await sql`update qbo_auth.state set access_expires_at = now()`;
r = await job("sync"); check("keeps trying until the new key is saved", r.ok && (await sql`select qbo_auth.get_secret('qbo_auth_refresh_token') v`)[0].v === key, r);
await sql.unsafe(`drop function qbo_auth.save_tokens(text, int, text); alter function qbo_auth.save_tokens_real(text, int, text) rename to save_tokens`);

// failures
fail = 1; r = await job("sync"); check("one QuickBooks error is retried", r.ok, r);
fail = 3; r = await job("sync"); let s = (await sql`select * from public.qbo_sync_state`)[0];
check("repeated errors are logged and counted, bookmark kept", !r.ok && s.last_outcome === "failure" && s.consecutive_failures === 1 && (await lastRun()).outcome === "failure" && (await state()).phase === "cloud", [r, s]);
r = await job("sync"); s = (await sql`select * from public.qbo_sync_state`)[0]; check("the next good run clears it", r.ok && s.consecutive_failures === 0 && s.last_error === null);
customers[11].Active = undefined; customers[11].MetaData = { ...customers[11].MetaData, LastUpdatedTime: t(0) };
r = await job("sync"); check("a broken record stops the save", !r.ok && r.error.includes("active"), r); customers[11].Active = true; await job("sync");
await sql`update public.qbo_customers set balance = 99 where qbo_id = '3'`; await sql`delete from public.qbo_customers where qbo_id = '4'`;
await sql`insert into public.qbo_customers (qbo_id) values ('only-here')`;
const night = () => sql`update qbo_auth.state set reconcile_ok_at = null, reconcile_tried_at = null`;
await night(); wrongCount = true; r = await job("timer"); check("a short read repairs nothing", !r.full_check.ok && (await sql`select balance b from public.qbo_customers where qbo_id = '3'`)[0].b == 99, r); wrongCount = false;
check("and is not retried for 15 minutes", !(await job("timer")).full_check);
await night(); r = await job("timer"); check("full check repairs drift, adds what is missing, deletes nothing", r.full_check.changed === 2 && r.full_check.only_in_table === 1 && (await lastRun("qbo_customers_reconcile")).records_upserted === 2, r);
check("no duplicates", (await sql`select 1 from public.qbo_customers group by qbo_id having count(*) > 1`).length === 0);
await sql`update qbo_auth.state set holder = gen_random_uuid(), held_until = clock_timestamp() + interval '2 seconds'`;
const from = Date.now(); r = await job("sync"); check("sync waits for a run in progress", r.ok && Date.now() - from > 1500, r);
await sql`update qbo_auth.state set holder = gen_random_uuid(), held_until = clock_timestamp() + interval '2 seconds'`;
check("the timer steps aside instead", (await job("timer")).status === "busy");

// the way back
check("go-back waits for a run in progress", (await server("go_back")).status === "wait");
check("nothing new starts meanwhile", (await job("sync")).status === "returning" && (await sql`select * from qbo_auth.access()`).length === 0);
await sql`update qbo_auth.state set holder = null, held_until = null`;
let b = await server("go_back"); check("hands back the newest key", b.status === "ok" && b.refresh_token === key, b);
b = await server("go_back"); check("safe to repeat", b.refresh_token === key);
const n = signIns; check("nothing runs after it", (await job("timer")).status === "returned" && (await job("token")).status === "returned" && signIns === n);
await sql`update public.qbo_sync_state set last_run_at = now()`;
check("no stale key once the server is syncing", (await server("go_back")).status === "server_active");
await sql`update qbo_auth.state set phase = 'cloud', switched_at = now() - interval '1 minute'`;
r = await job("timer"); check("stops itself if the server wakes up", r.status === "conflict" && signIns === n && !(await sql`select qbo_auth.ready() r`)[0].r, r);
await sql`update qbo_auth.state set phase = 'cloud', switched_at = clock_timestamp(), heartbeat = null`;
await sql`insert into public.qbo_sync_runs (sync_name, started_at, outcome) values ('qbo_customers_reconcile', clock_timestamp(), 'success')`;
check("also if only the server's nightly check runs", (await job("timer")).status === "conflict");
console.log(bad ? `${bad} FAILED` : "ALL PASSED"); Deno.exit(bad ? 1 : 0);
