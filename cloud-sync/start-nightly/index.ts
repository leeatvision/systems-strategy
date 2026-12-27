// The database timer calls this, and it starts the overnight syncs on GitHub Actions. It can start that one workflow and nothing else.
import postgres from "npm:postgres@3.4.7";

const WORKFLOW = "https://api.github.com/repos/leeatvision/vis-timecard-editor/actions/workflows/nightly-syncs.yml/dispatches";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 5 });

Deno.serve(async (req) => {
  const [row] = await sql`select cloud_sync.get_secret('cloud_sync_call_key') as key`.catch(() => []);
  if (!row?.key || req.headers.get("x-cloud-sync-key") !== row.key) return new Response("no", { status: 403 });
  const { name, jobs } = await req.json();
  let status = 0, note: string | null = null;
  try {
    const res = await fetch(WORKFLOW, {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${(Deno.env.get("DTOOLS_GITHUB_TOKEN") ?? "").trim()}`, Accept: "application/vnd.github+json", "User-Agent": "start-nightly" },
      body: JSON.stringify({ ref: "claude/project-thread-hspj8n", inputs: { jobs } }),
    });
    await res.body?.cancel();
    status = res.status;
    if (!res.ok) note = `GitHub answered ${status}`;
  } catch (e) { note = String((e as Error).message).slice(0, 200); }
  await sql`update cloud_sync.nightly set started_at = case when ${note === null} then clock_timestamp() else started_at end, error = ${note} where name = ${name}`;
  return Response.json({ started: note === null, github_status: status });
});
