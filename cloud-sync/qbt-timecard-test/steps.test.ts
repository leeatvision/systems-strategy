// node --experimental-strip-types steps.test.ts : the steps against a made-up QuickBooks Time
import assert from "node:assert/strict";
import { client, PLAN, run } from "./steps.ts";

// deno-lint-ignore-file no-explicit-any
function fake(o: { existing?: boolean; lostAdd?: boolean; badChange?: boolean; deleteFails?: number; approved?: string } = {}) {
  const sheets = new Map<number, any>(), writes: string[] = [];
  let fails = o.deleteFails ?? 0;
  if (o.existing) sheets.set(1, { id: 1, user_id: PLAN.user_id, notes: "real" });
  const answer = (kind: string, list: any[]) => new Response(JSON.stringify({ results: { [kind]: list.length ? Object.fromEntries(list.map((x, i) => [x.id ?? i, x])) : [] }, more: false }));
  const get = async (url: any, init: any = {}) => {
    const u = new URL(url), path = u.pathname.split("/").pop()!, m = init.method, data = init.body && JSON.parse(init.body).data[0];
    if (path === "current_user") return answer("users", [{ id: 9, first_name: "Key", last_name: "Owner", permissions: { admin: true, manage_timesheets: true } }]);
    if (path === "users") return answer("users", [{ id: PLAN.user_id, active: true, first_name: "A", last_name: "B", approved_to: o.approved ?? "2026-01-19", submitted_to: "" }]);
    if (path === "jobcodes") return answer("jobcodes", [{ id: PLAN.jobcode_id, active: true, type: "regular", name: "Test" }]);
    if (m === "GET") return answer("timesheets", [...sheets.values()]);
    writes.push(m);
    if (m === "POST") {
      sheets.set(77, { id: 77, ...data });
      if (o.lostAdd) throw new Error("connection lost");
      return answer("timesheets", [{ ...sheets.get(77), _status_code: 200 }]);
    }
    if (m === "PUT") {
      if (o.badChange) return answer("timesheets", [{ id: data.id, _status_code: 417, _status_extra: "no permission" }]);
      Object.assign(sheets.get(data.id), data);
      return answer("timesheets", [{ id: data.id, _status_code: 200 }]);
    }
    const id = Number(u.searchParams.get("ids"));
    if (fails-- > 0) return new Response("busy", { status: 503 });
    sheets.delete(id);
    return answer("timesheets", [{ id, _status_code: 200 }]);
  };
  return { go: () => run(client("t", "https://x/api/v1", get as typeof fetch), async () => {}), sheets, writes };
}
const cases: [string, Parameters<typeof fake>[0], (r: any, f: ReturnType<typeof fake>) => void][] = [
  ["all goes well", {}, (r, f) => { assert.equal(r.passed, true, JSON.stringify(r)); assert.deepEqual(f.writes, ["POST", "PUT", "DELETE"]); }],
  ["someone has time that day: nothing is written", { existing: true }, (r, f) => { assert.equal(r.wrote, false); assert.equal(f.writes.length, 0); assert.equal(f.sheets.size, 1); }],
  ["approved day: nothing is written", { approved: "2026-12-20" }, (r, f) => { assert.equal(r.wrote, false); assert.equal(f.writes.length, 0); }],
  ["the answer to the add is lost: found by its note and deleted", { lostAdd: true }, (r, f) => { assert.equal(r.passed, false); assert.equal(r.gone, true); assert.equal(f.sheets.size, 0); }],
  ["the change is refused: still deleted", { badChange: true }, (r, f) => { assert.equal(r.passed, false); assert.equal(r.gone, true); assert.equal(f.sheets.size, 0); }],
  ["delete works on the third try", { deleteFails: 2 }, (r, f) => { assert.equal(r.passed, true, JSON.stringify(r)); assert.equal(f.sheets.size, 0); }],
  ["delete never works: it says so", { deleteFails: 99 }, (r) => { assert.equal(r.gone, false); assert.match(r.problems.join(), /STILL BE THERE/); }],
];
for (const [name, o, see] of cases) { const f = fake(o); see(await f.go(), f); console.log("ok", name); }
