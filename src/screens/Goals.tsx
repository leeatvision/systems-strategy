import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import { CalendarCheck, ChevronLeft, ChevronRight, Download, GanttChart, List, Plus, Printer } from "lucide-react";
import { printPage } from "../lib/print";
import { downloadCsv } from "../lib/csv";
import { fullName, supabase } from "../lib/supabase";
import { useMe } from "../lib/session";
import {
  GOAL_STATUS, GOAL_TYPE, currentQuarter, fmtDay, isoDay, qLabel, quarterEnd, shiftQuarter, today, useMembers,
  type Quarter, type Goal, type GoalResource, type GoalStatus, type GoalType,
} from "../lib/data";
import { Avatar, Empty, Menu, Progress, Section } from "../components/ui";
import { QuarterClose } from "../components/QuarterClose";
import { DATE_OPTIONS, FilterButton, FilterPanel, FilterSummary, dateMatches, ownerMatches, ownerOptions, useFilters } from "../components/Filters";
import { w } from "../lib/terms";

const GROUPS: GoalStatus[] = ["off_track", "on_track", "done", "not_done", "canceled"];
const TYPE_GROUPS: GoalType[] = ["company", "department", "personal"];

export function Goals() {
  const { me } = useMe();
  const { byId, members } = useMembers();
  const navigate = useNavigate();
  const [q, setQ] = useState<Quarter>(currentQuarter());
  const GOAL_DEFAULTS = { owner: "all", type: "all", status: "not_done_yet", due: "any", finish: "any", sort: "status" };
  // Done Goals are hidden unless chosen in Filters; each device switches to that once, then keeps its choice.
  const filters = useFilters("goals", GOAL_DEFAULTS, { version: 2, renew: ["status"] });
  const f = filters.values;
  const [goals, setGoals] = useState<Goal[] | null>(null);
  const [steps, setSteps] = useState<Record<string, StepDot[]>>({});
  // Printing each Goal's own sheet after the summary: their resources, loaded when asked for.
  const [sheets, setSheets] = useState<Record<string, GoalResource[]> | null>(null);
  const [view, setView] = useState<"list" | "timeline">("list");
  const [closing, setClosing] = useState(false);
  const [showFilters, setShowFilters] = useState(filters.active > 0);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    setGoals(null);
    const isCurrent = q.quarter === currentQuarter().quarter && q.year === currentQuarter().year;
    // Goals without a quarter show up under the current quarter so they aren't lost.
    const inQuarter = `and(quarter.eq.${q.quarter},quarter_year.eq.${q.year})`;
    supabase.from("ss_goals").select("*").is("deleted_at", null)
      .or(isCurrent ? `${inQuarter},quarter.is.null` : inQuarter)
      .order("due_date", { nullsFirst: false }).order("title")
      .then(async ({ data }) => {
        if (!live) return;
        const list = (data ?? []) as Goal[];
        setGoals(list);
        if (!list.length) { setSteps({}); return; }
        const { data: s } = await supabase.from("ss_goal_steps").select("goal_id, due_on, completed_on, activity")
          .in("goal_id", list.map((r) => r.id)).order("sort_order");
        if (!live) return;
        const byGoal: Record<string, StepDot[]> = {};
        for (const row of (s ?? []) as (StepDot & { goal_id: string })[]) (byGoal[row.goal_id] ??= []).push(row);
        setSteps(byGoal);
      });
    return () => { live = false; };
  }, [q, reload]);

  const isOpen = (r: Goal) => r.status === "on_track" || r.status === "off_track";
  // Close-out is offered for this quarter and earlier ones, for Goals actually set to the quarter.
  const cur = currentQuarter();
  const canClose = q.year * 4 + q.quarter <= cur.year * 4 + cur.quarter;
  const toClose = (goals ?? []).filter((r) => isOpen(r) && r.quarter === q.quarter && r.quarter_year === q.year);
  // The Close out reminder shows in a quarter's last 4 weeks, or once it has ended, while its Goals are still open.
  const daysLeft = Math.round((new Date(`${quarterEnd(q)}T12:00:00`).getTime() - new Date(`${today()}T12:00:00`).getTime()) / 86400000);
  const remind = canClose && toClose.length > 0 && daysLeft <= 28;
  const whenText = daysLeft < 0 ? `${qLabel(q)} has ended` : daysLeft === 0 ? `Q${q.quarter} ends today`
    : daysLeft < 7 ? `Q${q.quarter} ends in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`
    : `Q${q.quarter} ends in ${Math.round(daysLeft / 7)} weeks`;
  const shown = (goals ?? []).filter((r) => ownerMatches(f.owner, r.owner_member_id, me.id)
    && (f.type === "all" || r.goal_type === f.type)
    && (f.status === "all" || (f.status === "not_done_yet" ? r.status !== "done" : f.status === "open" ? isOpen(r) : r.status === f.status))
    && dateMatches(f.due, r.due_date, isOpen(r))
    && (f.finish === "reached" ? !!r.finish_line_completed_on : f.finish === "any" ? true : dateMatches(f.finish, r.finish_line_due, !r.finish_line_completed_on)))
    .sort((a, b) => f.sort === "due" ? (a.due_date ?? "9").localeCompare(b.due_date ?? "9")
      : f.sort === "finish" ? (a.finish_line_due ?? "9").localeCompare(b.finish_line_due ?? "9")
      : f.sort === "owner" ? (byId(a.owner_member_id)?.first_name ?? "").localeCompare(byId(b.owner_member_id)?.first_name ?? "")
      : f.sort === "title" ? a.title.localeCompare(b.title)
      : f.sort === "type" ? GROUPS.indexOf(a.status) - GROUPS.indexOf(b.status) || (a.due_date ?? "9").localeCompare(b.due_date ?? "9") : 0);
  const fields = [
    { key: "owner", label: "Owner", options: ownerOptions(members, me.id) },
    { key: "type", label: "Type", options: [{ value: "all", label: "All types" }, ...(Object.keys(GOAL_TYPE) as GoalType[]).map((t) => ({ value: t, label: GOAL_TYPE[t] }))] },
    { key: "status", label: "Status", options: [{ value: "not_done_yet", label: "All but Done" }, { value: "all", label: "Any status, Done too" }, { value: "open", label: "On or off track" },
      ...(Object.keys(GOAL_STATUS) as GoalStatus[]).map((s) => ({ value: s, label: GOAL_STATUS[s].label }))] },
    { key: "due", label: "Due date", options: DATE_OPTIONS },
    { key: "finish", label: "Finish line", options: [...DATE_OPTIONS.map((o) => o.value === "none" ? { ...o, label: "No finish line date" } : o), { value: "reached", label: "Reached" }] },
    { key: "sort", label: "Sort by", options: [{ value: "status", label: "Status (grouped)" }, { value: "type", label: "Type (grouped)" }, { value: "due", label: "Due date" },
      { value: "finish", label: "Finish line date" }, { value: "owner", label: "Owner" }, { value: "title", label: "Name" }] },
  ];
  const row = (r: Goal) => (
    <li key={r.id} className="clickable" onClick={() => navigate(`/goals/${r.id}`)}>
      <Avatar m={byId(r.owner_member_id)} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="item-title">{r.title}</div>
        <div className="row small muted" style={{ gap: 8, flexWrap: "wrap" }}>
          <span>{GOAL_TYPE[r.goal_type]}</span>
          {r.due_date && <span className={isOpen(r) && r.due_date < today() ? "overdue" : ""}>Due {fmtDay(r.due_date)}</span>}
          {r.finish_line_due && <span>Finish {fmtDay(r.finish_line_due)}{r.finish_line_completed_on ? " ✓" : ""}</span>}
          {!r.is_live && <span className="badge badge-warn">Draft</span>}
          <Progress {...tally(r.id)} />
        </div>
      </div>
      <span className={`badge ${GOAL_STATUS[r.status].badge}`}>{GOAL_STATUS[r.status].label}</span>
    </li>
  );
  const tally = (id: string) => ({ done: (steps[id] ?? []).filter((x) => x.completed_on).length, total: (steps[id] ?? []).length });
  /** The summary, then each Goal shown (in the same order) on its own page. */
  const printWithSheets = async () => {
    const ids = shown.map((r) => r.id);
    const { data } = await supabase.from("ss_goal_resources").select("*").in("goal_id", ids).order("sort_order");
    const byGoal: Record<string, GoalResource[]> = {};
    for (const x of (data ?? []) as GoalResource[]) (byGoal[x.goal_id] ??= []).push(x);
    flushSync(() => setSheets(byGoal));
    printPage(`${w("Goals")} ${qLabel(q)} with each ${w("Goal")}`);
  };
  const exportCsv = () => downloadCsv(`goals-${qLabel(q).replace(" ", "-")}`,
    ["Title", "Owner", "Type", "Status", "Draft", "Quarter", "Due", "Steps done", "Steps", "Specific", "Measurable", "Actionable", "Reviewable", "Time-framed", "Finish line", "Description"],
    shown.map((r) => {
      const o = byId(r.owner_member_id);
      const t = tally(r.id);
      return [r.title, o ? fullName(o) : "", GOAL_TYPE[r.goal_type], GOAL_STATUS[r.status].label, r.is_live ? "" : "yes",
        r.quarter ? `Q${r.quarter} ${r.quarter_year}` : "", r.due_date, t.done, t.total, r.smart_specific, r.smart_measurable,
        r.smart_actionable, r.smart_reviewable, r.smart_time_framed, r.finish_line, r.description];
    }));

  return (
    <div className="stack">
      <div className="page-head goals-head">
        <h1>{w("Goals")}</h1>
        <span className="spacer" />
        <Link to="/goals/new" className="btn btn-primary btn-sm desktop-only"><Plus size={16} />New {w("Goal")}</Link>
      </div>
      <p className="small muted page-sub no-print">Ninety-day {w("goals")} that leadership agree are worth focusing on. Do not add or remove any {w("Goals")}. If {w("Goals")} reach "Off Track" status, create an Issue for the leadership team to solve why the {w("Goal")} is not on track.</p>
      <h2 className="print-only">{w("Goals")} · {qLabel(q)}</h2>
      <FilterSummary fields={fields} values={f} defaults={GOAL_DEFAULTS} extra={view === "timeline" ? "Timeline" : undefined} />

      <div className="toolbar no-print">
        <button className="btn btn-sm btn-ghost iconbtn" aria-label="Previous quarter" title="Previous quarter" onClick={() => setQ(shiftQuarter(q, -1))}><ChevronLeft size={18} /></button>
        <strong className="toolbar-q">{qLabel(q)}</strong>
        <button className="btn btn-sm btn-ghost iconbtn" aria-label="Next quarter" title="Next quarter" onClick={() => setQ(shiftQuarter(q, 1))}><ChevronRight size={18} /></button>
        <span className="spacer" />
        <span className="seg" role="group" aria-label="View">
          <button type="button" className={view === "list" ? "on" : ""} aria-pressed={view === "list"} aria-label="List" title="List" onClick={() => setView("list")}><List size={18} /></button>
          <button type="button" className={view === "timeline" ? "on" : ""} aria-pressed={view === "timeline"} aria-label="Timeline" title="Timeline" onClick={() => setView("timeline")}><GanttChart size={18} /></button>
        </span>
        <FilterButton open={showFilters} active={filters.active} onToggle={() => setShowFilters(!showFilters)} />
        <Menu items={[
          { label: `Close out ${qLabel(q)}`, icon: <CalendarCheck size={16} />, onSelect: () => setClosing(true), hidden: !(canClose && toClose.length > 0) },
          { label: "Print summary", icon: <Printer size={16} />, onSelect: () => { flushSync(() => setSheets(null)); printPage(`${w("Goals")} ${qLabel(q)}`); } },
          { label: `Print summary and each ${w("Goal")}`, icon: <Printer size={16} />, onSelect: printWithSheets, hidden: !shown.length },
          { label: "Export CSV", icon: <Download size={16} />, onSelect: exportCsv },
        ]} />
      </div>
      {showFilters && <FilterPanel fields={fields} values={f} defaults={GOAL_DEFAULTS}
        onChange={(k, v) => filters.set(k as keyof typeof f, v)} onReset={filters.reset} active={filters.active} shown={shown.length} total={goals?.length ?? 0} />}
      {!showFilters && f.status === "not_done_yet" && filters.active === 0 && goals && goals.some((r) => r.status === "done") && (
        <p className="small muted no-print" style={{ margin: 0 }}>{goals.filter((r) => r.status === "done").length} Done hidden · <button type="button" className="link-btn" onClick={() => filters.set("status", "all")}>Show</button></p>
      )}
      {!showFilters && filters.active > 0 && goals && (
        <p className="small muted no-print" style={{ margin: 0 }}>Showing {shown.length} of {goals.length} · <button type="button" className="link-btn" onClick={filters.reset}>Clear filters</button></p>
      )}
      {remind && (
        <div className="close-banner no-print">
          <span>{whenText} · {toClose.length} {w("Goal")}{toClose.length === 1 ? "" : "s"} still open</span>
          <button type="button" className="link-btn" onClick={() => setClosing(true)}>Close out</button>
        </div>
      )}
      {closing && <QuarterClose q={q} goals={toClose} onClose={() => setClosing(false)} onDone={() => { setClosing(false); setReload((n) => n + 1); }} />}

      {goals && shown.length > 0 && <GoalsPrint goals={shown} groupBy={f.sort === "status" || f.sort === "type" ? f.sort : null} byId={byId} tally={tally} isOpen={isOpen} />}
      {goals && sheets && printOrder(shown, f.sort).map((r) => <GoalSheet key={r.id} goal={r} q={q} steps={steps[r.id] ?? []} resources={sheets[r.id] ?? []} byId={byId} isOpen={isOpen} />)}
      <div className={view === "timeline" ? "" : "no-print"}>
      {goals === null ? <p className="muted">Loading…</p> : shown.length === 0 ? (
        <Empty>{goals.length ? w("No Goals match these filters.") : `No ${w("Goals")} for ${qLabel(q)}.`}</Empty>
      ) : view === "timeline" ? (
        <div className="card card-pad"><Timeline goals={shown} steps={steps} q={q} onOpen={(id) => navigate(`/goals/${id}`)} /></div>
      ) : f.sort === "type" ? TYPE_GROUPS.map((g) => {
        const list = shown.filter((r) => r.goal_type === g);
        if (!list.length) return null;
        return (
          <Section key={g} title={GOAL_TYPE[g]} count={list.length}>
            <ul className="card list">{list.map(row)}</ul>
          </Section>
        );
      }) : f.sort !== "status" ? (
        <ul className="card list">{shown.map(row)}</ul>
      ) : GROUPS.map((g) => {
        const list = shown.filter((r) => r.status === g);
        if (!list.length) return null;
        return (
          <Section key={g} title={GOAL_STATUS[g].label} count={list.length}>
            <ul className="card list">{list.map(row)}</ul>
          </Section>
        );
      })}
      </div>
      <div className="fab-space" aria-hidden />
      <Link to="/goals/new" className="fab no-print" aria-label={w("New Goal")}><Plus size={20} />New {w("Goal")}</Link>
    </div>
  );
}

/** The printed Goals: a table with owner, type, due date, steps and status, grouped like the screen. */
function GoalsPrint({ goals, groupBy, byId, tally, isOpen }: {
  goals: Goal[]; groupBy: "status" | "type" | null; byId: ReturnType<typeof useMembers>["byId"];
  tally: (id: string) => { done: number; total: number }; isOpen: (r: Goal) => boolean;
}) {
  const table = (list: Goal[]) => (
    <table className="kn-table goals-table">
      <thead><tr>
        <th className="gt-title">{w("Goal")}</th><th>Owner</th><th>Type</th><th>Due</th><th>Steps</th><th>Status</th>
      </tr></thead>
      <tbody>
        {list.map((r) => {
          const o = byId(r.owner_member_id);
          const t = tally(r.id);
          const late = isOpen(r) && r.due_date && r.due_date < today();
          return (
            <tr key={r.id}>
              <td className="gt-title">
                <div className="gt-name">{r.title}{!r.is_live && <span className="gt-draft"> · Draft</span>}</div>
                {r.finish_line && <div className="gt-finish">Finish line: {r.finish_line}{r.finish_line_due ? ` · by ${fmtDay(r.finish_line_due)}` : ""}</div>}
              </td>
              <td>{o ? fullName(o) : "Unassigned"}</td>
              <td>{GOAL_TYPE[r.goal_type]}</td>
              <td className={late ? "gt-late" : ""}>{r.due_date ? fmtDay(r.due_date, true) : "—"}</td>
              <td>{t.total ? `${t.done} of ${t.total}` : "—"}</td>
              <td><span className={`badge ${GOAL_STATUS[r.status].badge}`}>{GOAL_STATUS[r.status].label}</span></td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
  return (
    <div className="print-block goals-print">
      {groupBy ? (groupBy === "status" ? GROUPS : TYPE_GROUPS).map((g) => {
        const list = goals.filter((r) => (groupBy === "status" ? r.status : r.goal_type) === g);
        return list.length ? (
          <section key={g} className="kn-print-section">
            <h3 className="label section-label">{groupBy === "status" ? GOAL_STATUS[g as GoalStatus].label : GOAL_TYPE[g as GoalType]} <span className="count">{list.length}</span></h3>
            {table(list)}
          </section>
        ) : null;
      }) : table(goals)}
    </div>
  );
}

interface StepDot { due_on: string | null; completed_on: string | null; activity: string }

function Timeline({ goals, steps, q, onOpen }: { goals: Goal[]; steps: Record<string, StepDot[]>; q: Quarter; onOpen: (id: string) => void }) {
  const start = isoDay(new Date(q.year, (q.quarter - 1) * 3, 1));
  const end = quarterEnd(q);
  const ms = (d: string) => new Date(`${d}T12:00:00`).getTime();
  const span = ms(end) - ms(start);
  const pos = (d: string) => `${Math.min(100, Math.max(0, ((ms(d) - ms(start)) / span) * 100))}%`;
  const now = today();
  const months = [0, 1, 2].map((i) => {
    const d = new Date(q.year, (q.quarter - 1) * 3 + i, 1);
    return { at: isoDay(d), label: d.toLocaleDateString(undefined, { month: "short" }) };
  });
  const sorted = [...goals].sort((a, b) => (a.due_date ?? "9").localeCompare(b.due_date ?? "9"));

  return (
    <div className="timeline">
      <div className="tl-axis"><span /><div className="tl-months">{months.map((m) => <span key={m.at} style={{ left: pos(m.at) }}>{m.label}</span>)}</div></div>
      {sorted.map((r) => {
        const list = steps[r.id] ?? [];
        return (
          <div key={r.id} className="tl-row" onClick={() => onOpen(r.id)} title={r.title}>
            <span className="tl-name">{r.title}</span>
            <div className="tl-track">
              {r.due_date && <span className="tl-span" style={{ left: 0, width: pos(r.due_date) }} />}
              {now >= start && now <= end && <span className="tl-today" style={{ left: pos(now) }} />}
              {list.filter((s) => s.due_on).map((s, i) => (
                <span key={i} className={`tl-step${s.completed_on ? " done" : s.due_on! < now ? " late" : ""}`}
                  style={{ left: pos(s.due_on!) }} title={`${fmtDay(s.due_on)}: ${s.activity}${s.completed_on ? " (done)" : ""}`} />
              ))}
              {r.due_date && <span className="tl-due" style={{ left: pos(r.due_date) }} title={`Due ${fmtDay(r.due_date)}`} />}
            </div>
          </div>
        );
      })}
      <p className="small muted" style={{ marginTop: 6 }}>Dots are next steps (green done, red late). The dark mark is the due date; the green line is today.</p>
    </div>
  );
}

/** Goals in the order the printed summary lists them (grouped like the screen). */
function printOrder(list: Goal[], sort: string): Goal[] {
  if (sort === "status") return GROUPS.flatMap((g) => list.filter((r) => r.status === g));
  if (sort === "type") return TYPE_GROUPS.flatMap((g) => list.filter((r) => r.goal_type === g));
  return list;
}

const SMART_PRINT: { key: keyof Goal; label: string }[] = [
  { key: "smart_specific", label: "Specific" }, { key: "smart_measurable", label: "Measurable" }, { key: "smart_actionable", label: "Actionable" },
  { key: "smart_reviewable", label: "Reviewable" }, { key: "smart_time_framed", label: "Time-framed" },
];

/** One Goal's own printed page: details, finish line, SMART plan, steps and resources. */
function GoalSheet({ goal: r, q, steps, resources, byId, isOpen }: {
  goal: Goal; q: Quarter; steps: StepDot[]; resources: GoalResource[]; byId: ReturnType<typeof useMembers>["byId"]; isOpen: (r: Goal) => boolean;
}) {
  const owner = byId(r.owner_member_id);
  const reviewer = byId(r.reviewed_by_member_id);
  const done = steps.filter((x) => x.completed_on).length;
  const now = today();
  const smart = SMART_PRINT.filter((x) => (r[x.key] as string | null)?.trim());
  return (
    <section className="print-block print-page-break goal-sheet">
      <div className="gs-kicker">{w("Goal")} · {r.quarter && r.quarter_year ? `Q${r.quarter} ${r.quarter_year}` : qLabel(q)}</div>
      <div className="gs-head">
        <h2 className="gs-title">{r.title}{!r.is_live && <span className="gt-draft"> · Draft</span>}</h2>
        <span className={`badge ${GOAL_STATUS[r.status].badge}`}>{GOAL_STATUS[r.status].label}</span>
      </div>
      <dl className="gs-meta">
        <div><dt>Owner</dt><dd>{owner ? fullName(owner) : "Unassigned"}</dd></div>
        <div><dt>Type</dt><dd>{GOAL_TYPE[r.goal_type]}</dd></div>
        <div><dt>Quarter</dt><dd>{r.quarter && r.quarter_year ? `Q${r.quarter} ${r.quarter_year}` : "—"}</dd></div>
        <div><dt>Due</dt><dd className={isOpen(r) && r.due_date && r.due_date < now ? "gt-late" : ""}>{r.due_date ? fmtDay(r.due_date, true) : "—"}</dd></div>
        <div><dt>Steps</dt><dd>{steps.length ? `${done} of ${steps.length} done` : "None"}</dd></div>
        {(reviewer || r.reviewed_by_text) && <div><dt>Reviewed by</dt><dd>{reviewer ? fullName(reviewer) : r.reviewed_by_text}</dd></div>}
      </dl>
      {r.description && <p className="gs-desc">{r.description}</p>}
      {r.finish_line && (
        <div className="gs-block">
          <h3 className="gs-label">Finish line</h3>
          <p className="gs-text">{r.finish_line}
            {r.finish_line_due && <span className="gs-note"> · by {fmtDay(r.finish_line_due, true)}</span>}
            {r.finish_line_completed_on && <span className="gs-note"> · reached {fmtDay(r.finish_line_completed_on, true)}</span>}</p>
        </div>
      )}
      {smart.length > 0 && (
        <div className="gs-block">
          <h3 className="gs-label">SMART Plan</h3>
          <dl className="gs-smart">{smart.map((x) => <div key={x.key}><dt>{x.label}</dt><dd>{r[x.key] as string}</dd></div>)}</dl>
        </div>
      )}
      <div className="gs-block">
        <h3 className="gs-label">Steps</h3>
        {steps.length === 0 ? <p className="gs-note">No steps.</p> : (
          <ol className="gs-steps">
            {steps.map((x, i) => (
              <li key={i} className={x.completed_on ? "gs-done" : ""}>
                <span className="gs-box" aria-hidden>{x.completed_on ? "✓" : ""}</span>
                <span className="gs-step">{x.activity || "Untitled step"}</span>
                <span className={`gs-when${!x.completed_on && x.due_on && x.due_on < now ? " gt-late" : ""}`}>
                  {x.completed_on ? `Done ${fmtDay(x.completed_on, true)}` : x.due_on ? `By ${fmtDay(x.due_on, true)}` : ""}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      {resources.length > 0 && (
        <div className="gs-block">
          <h3 className="gs-label">Resources</h3>
          <ul className="gs-resources">{resources.map((x) => <li key={x.id}>{x.description}</li>)}</ul>
        </div>
      )}
    </section>
  );
}
