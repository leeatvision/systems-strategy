// The database timer calls this, and it starts the overnight syncs, the D-Tools jobs or the alert email on GitHub Actions. It can start those three workflows and nothing else.
import postgres from "npm:postgres@3.4.7";

const REPO = Deno.env.get("START_API_URL") ?? "https://api.github.com/repos/leeatvision/vis-timecard-editor";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 1, prepare: false, idle_timeout: 5 });

Deno.serve(async (req) => {
  const [row] = await sql`select cloud_sync.get_secret('cloud_sync_call_key') as key`.catch(() => []);
  if (!row?.key || req.headers.get("x-cloud-sync-key") !== row.key) return new Response("no", { status: 403 });
  const { name, jobs, ref } = await req.json();
  const dtools = name === "dtools";
  const alert = name === "alert";
  const [file, body] = alert ? ["sync-alert.yml", { ref: "main" }] : dtools
    ? ["dtools.yml", { ref, inputs: { job: jobs } }]
    : ["nightly-syncs.yml", { ref: "claude/project-thread-hspj8n", inputs: { jobs } }];
  let status = 0, note: string | null = null;
  try {
    const res = await fetch(`${REPO}/actions/workflows/${file}/dispatches`, {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${(Deno.env.get("DTOOLS_GITHUB_TOKEN") ?? "").trim()}`, Accept: "application/vnd.github+json", "User-Agent": "start-nightly" },
      body: JSON.stringify(body),
    });
    await res.body?.cancel();
    status = res.status;
    if (!res.ok) note = `GitHub answered ${status}`;
  } catch (e) { note = String((e as Error).message).slice(0, 200); }
  if (alert) await sql`update cloud_sync.alert_timer set error = ${note} where one`;
  else if (dtools) await sql`update cloud_sync.dtools set started_at = case when ${note === null} then clock_timestamp() else started_at end, error = ${note} where one`;
  else await sql`update cloud_sync.nightly set started_at = case when ${note === null} then clock_timestamp() else started_at end, error = ${note} where name = ${name}`;
  return Response.json({ started: note === null, github_status: status });
});
