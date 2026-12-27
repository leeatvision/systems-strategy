import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Flag, Plus, Trash2 } from "lucide-react";
import type { MapEdge, MapNode, NodeKind } from "../lib/processMap";
import { allSteps, mapToTree, newKey, numbering, treeToMap, type FBranch, type FList, type FStep, type FTree, type SaveEdge, type SaveRow } from "../lib/processSteps";

/**
 * The process as a form: a text box for each step, in order, with buttons to add a step, add a decision
 * (whose answers each hold their own steps), or end the process. Every change saves the whole map at once.
 */
export function ProcessStepsForm({ nodes, edges, canEdit, onSave }: {
  nodes: MapNode[]; edges: MapEdge[]; canEdit: boolean;
  onSave: (map: { nodes: SaveRow[]; edges: SaveEdge[] }) => Promise<boolean>;
}) {
  const saved = useMemo(() => mapToTree(nodes, edges), [nodes, edges]);
  const [tree, setTree] = useState(saved);
  // Follow the saved map, but not while this form's own saves are on their way (a reload from an
  // earlier save would undo edits made since). Once they're all in, take the saved version.
  const pending = useRef(0);
  const [settled, setSettled] = useState(0);
  useEffect(() => { if (!pending.current) setTree(saved); }, [saved, settled]);
  const [open, setOpen] = useState<string | null>(null);
  const queue = useRef(Promise.resolve(true));
  const num = useMemo(() => numbering(tree), [tree]);
  const steps = useMemo(() => allSteps(tree), [tree]);
  const roles = useMemo(() => [...new Set(nodes.map((n) => n.role?.trim()).filter(Boolean) as string[])].sort(), [nodes]);
  const systems = useMemo(() => [...new Set(nodes.map((n) => n.system?.trim()).filter(Boolean) as string[])].sort(), [nodes]);

  // Shapes not connected to the flow aren't listed here; they're kept as they are.
  const loose = useMemo(() => {
    const listed = new Set([saved.start.key, ...allSteps(saved).map((s) => s.key)]);
    return nodes.filter((n) => !listed.has(n.id));
  }, [nodes, saved]);

  const commit = (next: FTree) => {
    setTree(next);
    const map = treeToMap(next);
    const ids = new Set(map.nodes.map((n) => n.id));
    const keep = loose.filter((n) => !ids.has(n.id));
    keep.forEach((n) => { map.nodes.push({ id: n.id, kind: n.kind, label: n.label, details: n.details, role: n.role, system: n.system, optional: n.optional, sort_order: map.nodes.length }); ids.add(n.id); });
    edges.filter((e) => keep.some((n) => n.id === e.from_node) && ids.has(e.to_node))
      .forEach((e) => map.edges.push({ from_node: e.from_node, to_node: e.to_node, label: e.label, exception: e.exception, sort_order: e.sort_order }));
    // Send which shapes changed, so a shape someone else edited meanwhile isn't overwritten. Existing
    // shapes keep their order number (the flow sets the order); new ones go after.
    const loaded = new Map(nodes.map((n) => [n.id, n]));
    let top = nodes.reduce((m, n) => Math.max(m, n.sort_order), 0);
    map.nodes = map.nodes.map((r) => {
      const o = loaded.get(r.id);
      if (!o) return { ...r, sort_order: ++top, changed: true };
      const row = { ...r, sort_order: o.sort_order };
      const changed = o.kind !== row.kind || o.label !== row.label || (o.details ?? null) !== row.details || (o.role ?? null) !== row.role
        || (o.system ?? null) !== row.system || o.optional !== row.optional;
      return { ...row, changed };
    });
    pending.current++;
    // Once a save is refused (say someone else changed the map), the saves queued behind it were made
    // from the same out-of-date steps: drop them, and start afresh from the reloaded map.
    queue.current = queue.current.then((prevOk) => (prevOk ? onSave(map) : false)).catch(() => false).then((ok) => {
      if (--pending.current === 0) { queue.current = Promise.resolve(true); setSettled((n) => n + 1); }
      return ok;
    });
  };
  /** Change a copy of the steps, then save it. */
  const change = (fn: (t: FTree) => void) => { const t = structuredClone(tree); fn(t); commit(t); };
  const findList = (t: FTree, id: string): FList | null => {
    if (id === "main") return t.main;
    for (const s of allSteps(t)) for (const b of s.branches ?? []) if (b.key === id) return b;
    return null;
  };
  const findStep = (t: FTree, key: string): { list: FList; i: number } | null => {
    const look = (l: FList): { list: FList; i: number } | null => {
      for (let i = 0; i < l.steps.length; i++) {
        if (l.steps[i].key === key) return { list: l, i };
        for (const b of l.steps[i].branches ?? []) { const r = look(b); if (r) return r; }
      }
      return null;
    };
    return look(t.main);
  };
  const blank = (kind: NodeKind, label = ""): FStep => ({ key: newKey(), kind, label, details: null, role: null, system: null, optional: false });

  const ops: Ops = {
    edit: (key, fields) => change((t) => { const f = findStep(t, key); if (f) Object.assign(f.list.steps[f.i], fields); }),
    add: (listId, kind, label) => {
      const s = kind === "decision"
        ? { ...blank("decision"), branches: ["Yes", "No"].map((l) => ({ key: newKey(), label: l, exception: false, steps: [], then: { goto: null } })) }
        : blank(kind, label ?? (kind === "end" ? "End" : ""));
      change((t) => {
        const l = findList(t, listId);
        if (!l) return;
        // New steps go before the list's End, if it has one.
        const endAt = l.steps.length && l.steps[l.steps.length - 1].kind === "end" ? l.steps.length - 1 : l.steps.length;
        l.steps.splice(kind === "end" ? l.steps.length : endAt, 0, s);
      });
      if (kind === "decision" || kind === "end") setOpen(s.key);
    },
    remove: (key) => {
      const f = findStep(tree, key);
      if (!f) return;
      const s = f.list.steps[f.i];
      const inside = (s.branches ?? []).reduce((n, b) => n + allSteps({ start: tree.start, main: b, loose: 0 }).length, 0);
      const jumps = steps.flatMap((x) => x.branches ?? []).filter((b) => b.then.goto === key).length;
      const msg = [s.kind === "decision" ? `Remove this decision${inside ? ` and the ${inside} step${inside === 1 ? "" : "s"} in its answers` : ""}?` : "Remove this step?",
        jumps ? `${jumps} answer${jumps === 1 ? " goes" : "s go"} to it; ${jumps === 1 ? "it" : "they"} will carry on to the next step instead.` : ""].filter(Boolean).join(" ");
      if (!confirm(msg)) return;
      setOpen(null);
      change((t) => { const g = findStep(t, key); if (g) g.list.steps.splice(g.i, 1); });
    },
    move: (key, by) => change((t) => {
      const f = findStep(t, key);
      if (!f) return;
      const j = f.i + by;
      if (j < 0 || j >= f.list.steps.length) return;
      [f.list.steps[f.i], f.list.steps[j]] = [f.list.steps[j], f.list.steps[f.i]];
    }),
    branch: (decision, branchKey, fields) => change((t) => {
      const f = findStep(t, decision);
      const b = f?.list.steps[f.i].branches?.find((x) => x.key === branchKey);
      if (b) Object.assign(b, fields);
    }),
    addBranch: (decision) => change((t) => {
      const f = findStep(t, decision);
      f?.list.steps[f.i].branches?.push({ key: newKey(), label: "", exception: false, steps: [], then: { goto: null } });
    }),
    removeBranch: (decision, branchKey) => {
      const b = steps.find((s) => s.key === decision)?.branches?.find((x) => x.key === branchKey);
      if (b?.steps.length && !confirm(`Remove this answer and its ${b.steps.length} step${b.steps.length === 1 ? "" : "s"}?`)) return;
      change((t) => { const f = findStep(t, decision); const s = f?.list.steps[f.i]; if (s?.branches) s.branches = s.branches.filter((x) => x.key !== branchKey); });
    },
  };
  const ctx: Ctx = { canEdit, open, setOpen, num, steps, ops, roles, systems };

  return (
    <div className="stack pm-form" style={{ gap: 8 }}>
      <div className="card pm-form-start">
        <span className="small muted">Starts when</span>
        {canEdit ? (
          <input key={tree.start.key + tree.start.label} className="input" defaultValue={tree.start.label} placeholder="What starts the process, e.g. A customer asks for a quote" aria-label="What starts the process"
            onBlur={(e) => e.target.value.trim() !== tree.start.label && change((t) => { t.start.label = e.target.value.trim(); })} />
        ) : <strong>{tree.start.label || "Start"}</strong>}
      </div>
      <div className="card">
        <StepList list={tree.main} listId="main" ctx={ctx} after={null} />
      </div>
      {loose.length > 0 && (
        <p className="small muted">{loose.length} shape{loose.length === 1 ? " isn't" : "s aren't"} connected to the flow, so {loose.length === 1 ? "it isn't" : "they aren't"} listed here. Connect or remove {loose.length === 1 ? "it" : "them"} in the Visual view.</p>
      )}
      <datalist id="pm-roles">{roles.map((r) => <option key={r} value={r} />)}</datalist>
      <datalist id="pm-systems">{systems.map((r) => <option key={r} value={r} />)}</datalist>
    </div>
  );
}

interface Ops {
  edit: (key: string, fields: Partial<FStep>) => void;
  add: (listId: string, kind: NodeKind, label?: string) => void;
  remove: (key: string) => void;
  move: (key: string, by: -1 | 1) => void;
  branch: (decision: string, branchKey: string, fields: Partial<FBranch>) => void;
  addBranch: (decision: string) => void;
  removeBranch: (decision: string, branchKey: string) => void;
}
interface Ctx { canEdit: boolean; open: string | null; setOpen: (k: string | null) => void; num: Map<string, string>; steps: FStep[]; ops: Ops; roles: string[]; systems: string[] }

/**
 * Whether a list's flow stops within it: it ends, jumps elsewhere, or its last step is a decision whose
 * answers all do. Steps added after that point could never be reached.
 */
function finishes(l: FList): boolean {
  if (l.then.goto) return true;
  const last = l.steps[l.steps.length - 1];
  return !!last && (last.kind === "end" || (last.kind === "decision" && (last.branches ?? []).every(finishes)));
}

/** `after`: the step this list carries on to when it runs out (null: the end of the process). */
function StepList({ list, listId, ctx, inBranch, after }: { list: FList; listId: string; ctx: Ctx; inBranch?: boolean; after: string | null }) {
  const cont = list.then.goto ?? after;
  const [draft, setDraft] = useState("");
  // Inside an answer the box opens on request, to keep long processes readable.
  const [adding, setAdding] = useState(!inBranch);
  const last = list.steps[list.steps.length - 1];
  const ended = last?.kind === "end";
  // After a final decision whose answers all end or jump, there's nowhere for a new step to go.
  const closed = !ended && finishes(list);
  return (
    <>
      <ol className={`list steps process-list${inBranch ? " branch-steps" : ""}`}>
        {list.steps.map((s, i) => <StepItem key={s.key} s={s} ctx={ctx} first={i === 0} last={i === list.steps.length - 1} after={list.steps[i + 1]?.key ?? cont} />)}
      </ol>
      {ctx.canEdit && closed && (
        <p className={`small muted step-add no-print${inBranch ? " branch-add" : ""}`} style={{ margin: 0 }}>
          {last?.kind === "decision" ? "Each answer above ends the process or goes to another step, so the flow doesn't continue here. Add steps inside an answer." : "This answer goes to another step."}
        </p>
      )}
      {ctx.canEdit && !closed && (
        <form className={`step-add no-print${inBranch ? " branch-add" : ""}`} onSubmit={(e) => { e.preventDefault(); if (draft.trim()) { ctx.ops.add(listId, "activity", draft.trim()); setDraft(""); } }}>
          {adding && (
            <div className="row" style={{ gap: 8 }}>
              <input className="input" placeholder={inBranch ? "Add a step to this answer…" : "Add a step…"} value={draft} onChange={(e) => setDraft(e.target.value)}
                aria-label="New step" autoFocus={inBranch} onKeyDown={(e) => { if (e.key === "Escape" && inBranch) { setDraft(""); setAdding(false); } }} />
              <button className="btn btn-sm btn-primary" disabled={!draft.trim()}><Plus size={16} />Add</button>
            </div>
          )}
          <div className="row" style={{ gap: 14, flexWrap: "wrap" }}>
            {!adding && <button type="button" className="link-btn pm-step-add" onClick={() => setAdding(true)}><Plus size={13} style={{ verticalAlign: -2 }} /> Add a step</button>}
            <button type="button" className="link-btn if-add" onClick={() => ctx.ops.add(listId, "decision")}>◆ Add a decision</button>
            {!ended && <button type="button" className="link-btn pm-end-add" onClick={() => ctx.ops.add(listId, "end")}><Flag size={12} style={{ verticalAlign: -1 }} /> End the process here</button>}
          </div>
        </form>
      )}
    </>
  );
}

const SHAPES: { kind: NodeKind; label: string }[] = [
  { kind: "activity", label: "Step" }, { kind: "document", label: "Document" }, { kind: "data", label: "Data or system record" },
];

function StepItem({ s, ctx, first, last, after }: { s: FStep; ctx: Ctx; first: boolean; last: boolean; after: string | null }) {
  const n = ctx.num.get(s.key) ?? "";
  const isIf = s.kind === "decision", isEnd = s.kind === "end";
  const editing = ctx.canEdit && ctx.open === s.key;
  const field = (name: keyof FStep, value: string) => {
    const v = name === "label" ? value.trim() : value.trim() || null;
    if (v !== s[name]) ctx.ops.edit(s.key, { [name]: v } as Partial<FStep>);
  };
  const nameOf = (key: string) => { const t = ctx.steps.find((x) => x.key === key); return t ? `${ctx.num.get(key)} ${t.label || "Untitled step"}` : "the next step"; };

  return (
    <li data-step={s.label} className={`${editing ? "step-editing " : ""}${isIf ? "if-step " : ""}${isEnd ? "end-step" : ""}`}>
      <span className={`step-num${isIf ? " if-num" : ""}${isEnd ? " end-num" : ""}`}>{isIf ? `◆ ${n}` : isEnd ? "End" : n}</span>
      <div className="step-body">
        {editing ? (
          <div className="step-fields">
            <input className="input" autoFocus style={{ fontWeight: 600 }} defaultValue={s.label} aria-label={isIf ? "Question" : isEnd ? "How the process ends" : "Step"}
              placeholder={isIf ? "Question, e.g. Is the job over $10k?" : isEnd ? "How it ends, e.g. Job scheduled" : "What happens, e.g. Send the quote"}
              onBlur={(e) => field("label", e.target.value)} />
            {!isIf && !isEnd && (
              <div className="pm-form-grid">
                <label className="small">Who does it
                  <input className="input" list="pm-roles" defaultValue={s.role ?? ""} placeholder="e.g. Estimator" onBlur={(e) => field("role", e.target.value)} />
                </label>
                <label className="small">System used
                  <input className="input" list="pm-systems" defaultValue={s.system ?? ""} placeholder="e.g. CRM" onBlur={(e) => field("system", e.target.value)} />
                </label>
                <label className="small">Shape
                  <select className="input" value={s.kind} onChange={(e) => ctx.ops.edit(s.key, { kind: e.target.value as NodeKind })}>
                    {SHAPES.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}
                  </select>
                </label>
                <label className="row small" style={{ gap: 6, alignSelf: "end", paddingBottom: 8 }}>
                  <input type="checkbox" checked={s.optional} onChange={(e) => ctx.ops.edit(s.key, { optional: e.target.checked })} />Optional step
                </label>
              </div>
            )}
            <textarea className="input textarea" rows={2} defaultValue={s.details ?? ""} aria-label="Notes"
              placeholder={isIf ? "Notes (optional)" : "Notes: how, checklists, links…"} onBlur={(e) => field("details", e.target.value)} />
            {isIf && (
              <div className="stack" style={{ gap: 6 }}>
                <span className="small" style={{ fontWeight: 600 }}>Answers</span>
                {s.branches?.map((b, bi) => (
                  <div key={`${s.key}:${bi}`} className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    <input className="input" style={{ flex: "1 1 140px" }} defaultValue={b.label} aria-label="Answer" placeholder="Answer, e.g. Yes"
                      onBlur={(e) => e.target.value.trim() !== b.label && ctx.ops.branch(s.key, b.key, { label: e.target.value.trim() })} />
                    <label className="row small nowrap" style={{ gap: 4 }} title="An exception path, shown in the accent color">
                      <input type="checkbox" checked={b.exception} onChange={(e) => ctx.ops.branch(s.key, b.key, { exception: e.target.checked })} />Exception
                    </label>
                    <button type="button" className="btn btn-ghost btn-sm" aria-label="Remove answer" disabled={(s.branches?.length ?? 0) <= 2}
                      onClick={() => ctx.ops.removeBranch(s.key, b.key)}><Trash2 size={16} /></button>
                  </div>
                ))}
                <button type="button" className="btn btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => ctx.ops.addBranch(s.key)}><Plus size={14} />Add an answer</button>
                <p className="small muted" style={{ margin: 0 }}>Add each answer's steps under it below. An answer carries on with the next step unless it ends the process or goes to another step.</p>
              </div>
            )}
            <div className="row" style={{ gap: 4 }}>
              <button type="button" className="btn btn-ghost btn-sm btn-danger" aria-label="Remove step" onClick={() => ctx.ops.remove(s.key)}><Trash2 size={16} /></button>
              <button type="button" className="btn btn-ghost btn-sm" aria-label="Move up" disabled={first} onClick={() => ctx.ops.move(s.key, -1)}><ArrowUp size={16} /></button>
              <button type="button" className="btn btn-ghost btn-sm" aria-label="Move down" disabled={last} onClick={() => ctx.ops.move(s.key, 1)}><ArrowDown size={16} /></button>
              <span className="spacer" />
              <button type="button" className="btn btn-sm" onClick={() => ctx.setOpen(null)}>Done</button>
            </div>
          </div>
        ) : (
          <button type="button" className="step-view" disabled={!ctx.canEdit} onClick={() => ctx.setOpen(s.key)} aria-label={ctx.canEdit ? `Edit: ${s.label || "untitled"}` : undefined}>
            <span className="step-text" style={{ fontWeight: 600 }}>
              {isIf && <span className="if-tag">Decision</span>}
              {s.label || <span className="muted">{isIf ? "Question not written yet" : isEnd ? "End" : "Untitled step"}</span>}
              {s.optional && <span className="pm-form-tag">Optional</span>}
            </span>
            {(s.role || s.system) && (
              <span className="small pm-form-meta">
                {s.role && <span className="pm-form-role">{s.role}</span>}
                {s.system && <span className="pm-form-system">{s.system}</span>}
              </span>
            )}
            {s.details && <span className="small muted step-details">{s.details}</span>}
          </button>
        )}
        {isIf && s.branches?.map((b, bi) => {
          // No "Then" when the answer ends, or its last step is a decision whose answers all finish.
          const tail = b.steps[b.steps.length - 1];
          const ends = tail?.kind === "end" || (tail?.kind === "decision" && (tail.branches ?? []).every(finishes));
          return (
            <div key={`${s.key}:${bi}`} className={`branch${b.exception ? " branch-exception" : ""}`}>
              <div className="branch-head">If <strong>{b.label || "…"}</strong>:{b.exception && <span className="pm-form-tag">Exception</span>}</div>
              <StepList list={b} listId={b.key} ctx={ctx} inBranch after={after} />
              {!ends && (ctx.canEdit ? (
                <label className="small muted row branch-join" style={{ gap: 6 }}>Then
                  <select className="input input-sm" value={b.then.goto ?? ""} onChange={(e) => ctx.ops.branch(s.key, b.key, { then: { goto: e.target.value || null } })}>
                    <option value="">{after ? `carry on with ${nameOf(after)}` : "carry on to the end"}</option>
                    {ctx.steps.filter((x) => x.kind !== "end" && x.key !== s.key && !b.steps.some((y) => y.key === x.key)).map((x) => (
                      <option key={x.key} value={x.key}>go to {nameOf(x.key)}</option>
                    ))}
                  </select>
                </label>
              ) : b.then.goto ? <div className="small muted branch-join">Then go to {nameOf(b.then.goto)}</div> : null)}
            </div>
          );
        })}
      </div>
    </li>
  );
}
