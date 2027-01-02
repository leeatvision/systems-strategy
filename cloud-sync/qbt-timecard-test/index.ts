// Can Supabase change timecards in QuickBooks Time? A one-time test; remove the function when it's answered.
// {"do":"check"} only reads. {"do":"run","yes":"<the plan, word for word>"} writes one made-up entry and deletes it again.
// Same call key and QuickBooks Time key as qbt-sync, both read from the Vault.
import postgres from "npm:postgres@3.4.7";
import { check, client, PLAN, run } from "./steps.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL") ?? "", { max: 1, prepare: false, idle_timeout: 5 });
const secret = async (n: string): Promise<string | null> => (await sql`select cloud_sync.get_secret(${"cloud_sync_" + n}) as v`)[0]?.v ?? null;
export const YES = `${PLAN.user_id} ${PLAN.date} ${PLAN.jobcode_id}`;

Deno.serve(async (req) => {
  const given = req.headers.get("x-cloud-sync-key") ?? "";
  if (given.length !== 64 || given !== await secret("call_key").catch(() => null)) return new Response("no", { status: 403 });
  const ask = await req.json().catch(() => ({})), token = await secret("qbt_token");
  if (!token) return Response.json({ error: "no key" }, { status: 500 });
  try {
    if (ask.do === "check") return Response.json(await check(client(token)));
    if (ask.do === "run" && ask.yes === YES) return Response.json(await run(client(token)));
    return Response.json({ error: "unknown, or the plan wasn't confirmed" }, { status: 400 });
  } catch (e) { return Response.json({ error: String((e as Error).message).slice(0, 500) }, { status: 502 }); }
});
