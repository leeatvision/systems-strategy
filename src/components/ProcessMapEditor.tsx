import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Download, GitBranch, Pencil, Plus, Printer, Trash2 } from "lucide-react";
import { friendlyError, supabase } from "../lib/supabase";
import { useMe } from "../lib/session";
import { printPage, printsAsPdf } from "../lib/print";
import {
  KIND_LABEL, checkMap, layoutMap, writingProblems,
  type Direction, type Issue, type Laid, type MapEdge, type MapNode, type NodeKind,
} from "../lib/processMap";
import { ProcessMap, downloadPng, downloadSvg } from "./ProcessMap";
import { ProcessStepsForm } from "./ProcessStepsForm";
import type { SaveEdge, SaveRow } from "../lib/processSteps";
import { ZoomView } from "./ZoomView";
import { Sheet } from "./Sheet";
import { Menu } from "./ui";

type Sel = { node?: string; edge?: string; insert?: string } | null;

/**
 * A process as a flowchart: drawn left to right (top to bottom on a narrow screen), edited by tapping
 * shapes, arrows and the + on an arrow. Layout is automatic, so every map follows the same conventions.
 */
export function ProcessMapEditor({ processId, title, subtitle, options, onOptions, onChanged }: {
  processId: string; title: string; subtitle: string; onChanged?: () => void;
  /** Saved with the process: swimlanes by role, and wrapping a long map into rows. */
  options: { lanes: boolean; wrap: boolean }; onOptions: (change: { map_lanes?: boolean; map_wrap?: boolean }) => void;
}) {
  const { canEdit } = useMe();
  const [nodes, setNodes] = useState<MapNode[] | null>(null);
  const [edges, setEdges] = useState<MapEdge[]>([]);
  const [laid, setLaid] = useState<Laid | null>(null);
  const [dir, setDir] = useState<Direction>("RIGHT");
  const [editing, setEditing] = useState(false);
  const [sel, setSel] = useState<Sel>(null);
  const [showChecks, setShowChecks] = useState(false);
  // Visual (tap the map) or text (type an outline); remembered on this device.
  const [mode, setModeState] = useState<"visual" | "text">(() => { try { return localStorage.getItem("ss.processMode") === "text" ? "text" : "visual"; } catch { return "visual"; } });
  const setMode = (m: "visual" | "text") => { setModeState(m); setEditing(false); setSel(null); try { localStorage.setItem("ss.processMode", m); } catch { /* private mode */ } };
  const [error, setError] = useState("");
  // Someone else changed the map since this screen loaded it: their version is shown, ours wasn't saved.
  const [conflict, setConflict] = useState(false);
  // Bumped after a refused save, so the form's boxes start again from the saved map.
  const [formKey, setFormKey] = useState(0);
  const conflictBox = useRef<HTMLDivElement>(null);
  // Bring the warning into view; the change being made may be far down a long process.
  useEffect(() => { if (conflict) conflictBox.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }, [conflict, formKey]);
  // A fingerprint of the map as loaded; saves send it, and the database refuses them if the map has changed.
  const token = useRef<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);

  const load = useCallback(async () => {
    // The fingerprint first: if the map changes while loading, the next save errs on the side of warning.
    const { data: t } = await supabase.rpc("ss_process_map_token", { p_process: processId });
    token.current = typeof t === "string" ? t : null;
    const [{ data: n }, { data: e }] = await Promise.all([
      supabase.from("ss_process_nodes").select("*").eq("process_id", processId).order("sort_order").order("created_at"),
      supabase.from("ss_process_edges").select("*").eq("process_id", processId).order("sort_order").order("created_at"),
    ]);
    setNodes((n ?? []) as MapNode[]);
    setEdges((e ?? []) as MapEdge[]);
  }, [processId]);
  useEffect(() => { load(); }, [load]);

  // Left to right on wide screens; top to bottom when there isn't room.
  useEffect(() => {
    // Measured on the whole section, which is visible in both views.
    const el = section.current;
    if (!el) return;
    const fit = () => setDir(el.clientWidth < 640 ? "DOWN" : "RIGHT");
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [nodes === null]);

  useEffect(() => {
    if (!nodes?.length) { setLaid(null); return; }
    let live = true;
    // Swimlanes always run left to right; rows apply to a left-to-right map.
    (document.fonts?.ready ?? Promise.resolve())
      .then(() => layoutMap(nodes, edges, options.lanes ? "RIGHT" : dir, { lanes: options.lanes, wrap: options.wrap && !options.lanes && dir === "RIGHT" }))
      .then((l) => { if (live) setLaid(l); })
      .catch((err) => setError(`The map couldn't be laid out: ${String(err?.message ?? err)}`));
    return () => { live = false; };
  }, [nodes, edges, dir, options.lanes, options.wrap]);
  const roles = new Set((nodes ?? []).map((n) => n.role?.trim()).filter(Boolean)).size;

  const issues = useMemo(() => (nodes ? checkMap(nodes, edges) : []), [nodes, edges]);
  // Crossing connectors come from the layout, not a mistake in the process: worth a look, not a fix.
  const errors = issues.filter((i) => i.level === "error").length;
  const warnings = issues.filter((i) => i.level === "warn").length + (laid?.crossings ? 1 : 0);

  const run = async (...qs: PromiseLike<{ error: unknown }>[]) => {
    for (const q of qs) {
      const { error } = await q;
      if (error) {
        const stale = (error as { code?: string }).code === "P0409";
        if (stale) { setConflict(true); setSel(null); setFormKey((k) => k + 1); } else setError(friendlyError(error));
        await load(); return false;
      }
    }
    setError(""); await load(); onChanged?.(); return true;
  };
  /** Save the whole map at once: one database transaction, so it can't half-save. */
  const saveMap = (map: { nodes: SaveRow[]; edges: SaveEdge[] }) =>
    run(supabase.rpc("ss_save_process_map", { p_process: processId, p_nodes: map.nodes, p_edges: map.edges, p_token: token.current }));

  // Changes that touch several shapes and arrows are worked out on a copy of the map, then saved in one
  // go. Only shapes that differ are written, so a colleague's edit to another shape isn't overwritten.
  type Arrow = SaveEdge;
  const arrows = (): Arrow[] => edges.map((e) => ({ from_node: e.from_node, to_node: e.to_node, label: e.label, exception: e.exception, sort_order: e.sort_order }));
  const save = (next: MapNode[], nextArrows: Arrow[]) => {
    const loaded = new Map((nodes ?? []).map((n) => [n.id, n]));
    return saveMap({
      nodes: next.map((n) => {
        const o = loaded.get(n.id);
        const changed = !o || o.kind !== n.kind || o.label !== n.label || o.details !== n.details || o.role !== n.role || o.system !== n.system || o.optional !== n.optional || o.sort_order !== n.sort_order;
        return { id: n.id, kind: n.kind, label: n.label, details: n.details, role: n.role, system: n.system, optional: n.optional, sort_order: n.sort_order, changed };
      }),
      edges: nextArrows,
    });
  };
  const nextOrder = () => (nodes ?? []).reduce((m, n) => Math.max(m, n.sort_order), 0) + 1;
  const shape = (kind: NodeKind, label = "", order = nextOrder()): MapNode =>
    ({ id: crypto.randomUUID(), process_id: processId, kind, label, details: null, role: null, system: null, optional: false, sort_order: order });
  const arrow = (from: string, to: string, extra: Partial<Arrow> = {}): Arrow => ({ from_node: from, to_node: to, label: null, exception: false, sort_order: 0, ...extra });
  const plain = (e: MapEdge): Arrow => ({ from_node: e.from_node, to_node: e.to_node, label: e.label, exception: e.exception, sort_order: e.sort_order });
  const without = (e: MapEdge) => edges.filter((x) => x.id !== e.id).map(plain);

  /** A start and an end joined by one arrow: where every map begins. */
  const startMap = async () => {
    const st = shape("start", "Start", 0), en = shape("end", "End", 1000);
    await save([...(nodes ?? []), st, en], [...arrows(), arrow(st.id, en.id)]);
  };

  /** Put a new shape on an arrow: the arrow ends at it, and a new arrow carries on to where it went. */
  const insertOn = async (edgeId: string, kind: NodeKind) => {
    const e = edges.find((x) => x.id === edgeId);
    if (!e) return;
    const n = shape(kind);
    const into = { ...plain(e), to_node: n.id };
    let added: MapNode[] = [n], more: Arrow[];
    if (kind === "decision") {
      // A decision starts with two branches: Yes carries on; No goes through its own step and rejoins.
      const alt = shape("activity", "", n.sort_order + 1);
      added = [n, alt];
      more = [arrow(n.id, e.to_node, { label: "Yes" }), arrow(n.id, alt.id, { label: "No", sort_order: 1 }), arrow(alt.id, e.to_node)];
    } else {
      more = [arrow(n.id, e.to_node)];
    }
    if (await save([...(nodes ?? []), ...added], [...without(e), into, ...more])) setSel({ node: n.id });
  };

  const addBranch = async (decision: MapNode) => {
    const out = edges.filter((e) => e.from_node === decision.id);
    const n = shape("activity");
    const rejoin = out[0]?.to_node;
    const more = [arrow(decision.id, n.id, { label: "", sort_order: out.length }), ...(rejoin ? [arrow(n.id, rejoin)] : [])];
    if (await save([...(nodes ?? []), n], [...arrows(), ...more])) setSel({ node: n.id });
  };

  /** Remove a shape; arrows into it carry on to where it led (a decision's first branch). */
  const removeNode = async (n: MapNode) => {
    const out = edges.filter((e) => e.from_node === n.id).sort((a, b) => a.sort_order - b.sort_order);
    const ends = (nodes ?? []).filter((x) => x.kind === "end" && x.id !== n.id);
    const next = n.kind === "end" ? ends[0]?.id : out[0]?.to_node;
    if (n.kind === "start" || (n.kind === "end" && !ends.length)) return;
    if (!confirm(`Remove ${n.label.trim() ? `"${n.label.trim()}"` : "this shape"}?${n.kind === "decision" ? " Arrows into it will carry on along its first branch." : ""}`)) return;
    const kept = edges.filter((e) => e.from_node !== n.id).flatMap((e): Arrow[] => {
      if (e.to_node !== n.id) return [plain(e)];
      return next && e.from_node !== next ? [{ ...plain(e), to_node: next }] : [];
    });
    setSel(null);
    await save((nodes ?? []).filter((x) => x.id !== n.id), kept);
  };

  /** Remove shapes the flow no longer reaches, and their arrows. */
  const removeShapes = (gone: MapNode[]) => {
    const ids = new Set(gone.map((n) => n.id));
    return save((nodes ?? []).filter((n) => !ids.has(n.id)), arrows().filter((a) => !ids.has(a.from_node) && !ids.has(a.to_node)));
  };

  /** Send a branch to a new end of its own. */
  const toNewEnd = async (e: MapEdge) => {
    const n = shape("end", "End");
    if (await save([...(nodes ?? []), n], [...without(e), { ...plain(e), to_node: n.id }])) setSel({ node: n.id });
  };

  /** Shapes no longer reachable from the start (left over after a removal). */
  const orphans = useMemo(() => {
    if (!nodes) return [];
    const start = nodes.find((n) => n.kind === "start");
    const seen = new Set<string>();
    const stack = start ? [start.id] : [];
    while (stack.length) { const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id); edges.filter((e) => e.from_node === id).forEach((e) => stack.push(e.to_node)); }
    return nodes.filter((n) => !seen.has(n.id));
  }, [nodes, edges]);

  const printMap = () => {
    if (!laid) return;
    const landscape = laid.width > laid.height && !printsAsPdf();
    const page = document.createElement("style");
    page.textContent = `@media print { @page { size: letter ${landscape ? "landscape" : "portrait"}; } }`;
    document.head.appendChild(page);
    const done = () => { page.remove(); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    printPage(title);
  };
  const svgEl = () => box.current?.querySelector<SVGSVGElement>("svg.pm") ?? null;

  if (nodes === null) return <p className="muted">Loading…</p>;
  const selNode = sel?.node ? nodes.find((n) => n.id === sel.node) : undefined;
  const selEdge = sel?.edge ? edges.find((e) => e.id === sel.edge) : undefined;

  return (
    <section ref={section} className="stack pm-section" style={{ gap: 8 }}>
      <div className="row no-print" style={{ gap: 8, flexWrap: "wrap" }}>
        <h2 className="steps-head" style={{ margin: 0 }}>Process map</h2>
        {(nodes.length > 0 || canEdit) && (
          <span className="seg seg-text" role="group" aria-label="How to edit">
            <button type="button" className={mode === "visual" ? "on" : ""} aria-pressed={mode === "visual"} onClick={() => setMode("visual")}>Visual</button>
            <button type="button" className={mode === "text" ? "on" : ""} aria-pressed={mode === "text"} onClick={() => setMode("text")}>Text</button>
          </span>
        )}
        <span className="spacer" />
        {nodes.length > 0 && (
          <button type="button" className={`btn btn-sm ${errors ? "btn-danger-ghost" : "btn-ghost"}`} onClick={() => setShowChecks(!showChecks)} aria-expanded={showChecks}>
            {errors ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
            {errors ? `${errors} to fix` : warnings ? `${warnings} to review` : "Map checks pass"}
          </button>
        )}
        {nodes.length > 0 && canEdit && mode === "visual" && (
          <button type="button" className={`btn btn-sm ${editing ? "btn-primary" : ""} edit-only`} onClick={() => { setEditing(!editing); setSel(null); }}>
            {editing ? "Done editing" : <><Pencil size={16} />Edit map</>}
          </button>
        )}
        {laid && <Menu label="Map options" items={[
          { label: "Print map", icon: <Printer size={16} />, onSelect: printMap },
          { label: "Export as SVG", icon: <Download size={16} />, onSelect: () => { const s = svgEl(); if (s) downloadSvg(s, title, subtitle); } },
          { label: "Export as PNG", icon: <Download size={16} />, onSelect: () => { const s = svgEl(); if (s) downloadPng(s, title, subtitle).catch((e) => setError(String(e.message))); } },
        ]} />}
      </div>
      {nodes.length > 0 && (
        <div className="row pm-options no-print">
          <label className="pm-switch" title="A lane for each role, left to right">
            <input type="checkbox" checked={options.lanes} disabled={!canEdit} onChange={(e) => onOptions({ map_lanes: e.target.checked })} />
            <span>Swimlanes</span>
          </label>
          <label className="pm-switch" title={options.lanes ? "Rows aren't used with swimlanes" : "Break a long map into rows"}>
            <input type="checkbox" checked={options.wrap} disabled={!canEdit || options.lanes} onChange={(e) => onOptions({ map_wrap: e.target.checked })} />
            <span>Wrap into rows</span>
          </label>
          {options.lanes && roles === 0 && <span className="small muted">Set who does each step to fill the lanes.</span>}
          {options.wrap && !options.lanes && dir === "DOWN" && <span className="small muted">Rows apply on wider screens.</span>}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {conflict && (
        <div ref={conflictBox} className="pm-conflict no-print" role="alert">
          <AlertTriangle size={16} />
          <span>Someone else changed this process while you were editing, so your last change wasn't saved. The map now shows their changes; make yours again if it's still needed.</span>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => setConflict(false)}>OK</button>
        </div>
      )}

      {showChecks && (
        <div className="card card-pad pm-checks no-print">
          <ul className="pm-issues">
            {laid && (laid.crossings
              ? <li className="pm-warn"><span className="pm-dot" />{laid.crossings} connector crossing{laid.crossings === 1 ? "" : "s"}; try another layout (swimlanes or rows on or off), reordering branches, or splitting the process.</li>
              : <li className="pm-ok"><CheckCircle2 size={14} />No crossing connectors.</li>)}
            {issues.length === 0 && <li className="pm-ok"><CheckCircle2 size={14} />Logic, labels, branches and wording all check out.</li>}
            {issues.map((i, k) => (
              <li key={k} className={i.level === "error" ? "pm-err" : "pm-warn"}>
                {i.level === "error" ? <AlertTriangle size={14} /> : <span className="pm-dot" />}
                <button type="button" className="link-btn" onClick={() => { setEditing(canEdit); setSel(i.nodeId ? { node: i.nodeId } : i.edgeId ? { edge: i.edgeId } : null); }}>{i.text}</button>
              </li>
            ))}
          </ul>
          {orphans.length > 0 && canEdit && (
            <button type="button" className="btn btn-sm edit-only" onClick={() => removeShapes(orphans)}>
              <Trash2 size={14} />Remove {orphans.length} unreachable shape{orphans.length === 1 ? "" : "s"}
            </button>
          )}
        </div>
      )}

      {mode === "text" && (
        <ProcessStepsForm key={formKey} nodes={nodes} edges={edges} canEdit={canEdit} onSave={saveMap} />
      )}
      <div ref={box} className={`pm-box${mode === "text" ? " pm-hidden-on-screen" : ""}`}>
        {nodes.length === 0 ? (
          <div className="card card-pad stack" style={{ gap: 8 }}>
            <p className="small muted" style={{ margin: 0 }}>Map the process as a flowchart: a start, the steps in order, decisions with their branches, and an end.</p>
            {canEdit && <button type="button" className="btn btn-primary edit-only" style={{ alignSelf: "flex-start" }} onClick={async () => { await startMap(); setEditing(true); }}><GitBranch size={16} />Start the map</button>}
          </div>
        ) : laid ? (
          <ZoomView refitKey={`${dir}:${options.lanes}:${options.wrap}:${nodes.length}:${edges.length}:${laid.width}x${laid.height}`} minFit={0.6} snug>
            <ProcessMap laid={laid} label={`Process map: ${title}`} editing={editing} selected={sel}
              onNode={(id) => setSel({ node: id })} onEdge={(id) => setSel({ edge: id })} onInsert={(id) => setSel({ insert: id })} />
          </ZoomView>
        ) : <p className="muted">Drawing the map…</p>}
      </div>
      {editing && <p className="small muted no-print" style={{ margin: 0 }}>Tap + on an arrow to add a step or decision there. Tap a shape or an arrow to change it.</p>}

      {sel?.insert && (
        <Sheet title="Add here" onClose={() => setSel(null)}>
          <div className="pm-insert-grid">
            {(["activity", "decision", "document", "data"] as NodeKind[]).map((k) => (
              <button key={k} type="button" className="btn" onClick={() => insertOn(sel.insert!, k)}>{KIND_LABEL[k]}</button>
            ))}
          </div>
          <p className="small muted">A decision starts with Yes and No branches. Change their labels, add more, or point a branch back to an earlier step for a loop.</p>
        </Sheet>
      )}
      {selNode && <NodeSheet key={selNode.id} node={selNode} nodes={nodes} edges={edges} editable={editing && canEdit} onClose={() => setSel(null)}
        onSave={(change) => run(supabase.from("ss_process_nodes").update(change).eq("id", selNode.id))}
        onRemove={() => removeNode(selNode)} onAddBranch={() => addBranch(selNode)} onEdge={(id) => setSel({ edge: id })} />}
      {selEdge && <EdgeSheet key={selEdge.id} edge={selEdge} nodes={nodes} edges={edges} editable={editing && canEdit} onClose={() => setSel(null)}
        onSave={(change) => run(supabase.from("ss_process_edges").update(change).eq("id", selEdge.id))}
        onInsert={() => setSel({ insert: selEdge.id })}
        onRemove={() => { setSel(null); run(supabase.from("ss_process_edges").delete().eq("id", selEdge.id)); }}
        onNewEnd={() => toNewEnd(selEdge)} />}

    </section>
  );
}

/** Writing-rule notes under a field, as you type. */
function Hints({ text }: { text: string }) {
  const p = writingProblems(text);
  return p.length ? <span className="pm-hint">This {p.join("; ")}.</span> : null;
}

function NodeSheet({ node, nodes, edges, editable, onClose, onSave, onRemove, onAddBranch, onEdge }: {
  node: MapNode; nodes: MapNode[]; edges: MapEdge[]; editable: boolean; onClose: () => void;
  onSave: (c: Partial<MapNode>) => Promise<boolean>; onRemove: () => void; onAddBranch: () => void; onEdge: (id: string) => void;
}) {
  const [f, setF] = useState({ label: node.label, role: node.role ?? "", system: node.system ?? "", details: node.details ?? "" });
  const [optional, setOptional] = useState(node.optional);
  const terminal = node.kind === "start" || node.kind === "end";
  const out = edges.filter((e) => e.from_node === node.id).sort((a, b) => a.sort_order - b.sort_order);
  const nameOf = (id: string) => { const n = nodes.find((x) => x.id === id); return n ? (n.label.trim() || `Untitled ${KIND_LABEL[n.kind].toLowerCase()}`) : "?"; };
  const save = (k: keyof typeof f) => {
    const v = f[k].trim();
    const cur = k === "label" ? node.label : (node[k] ?? "");
    if (v !== cur) onSave({ [k]: k === "label" ? v : v || null } as Partial<MapNode>);
  };
  const canRemove = node.kind !== "start" && !(node.kind === "end" && nodes.filter((n) => n.kind === "end").length < 2);
  if (!editable) {
    return (
      <Sheet title={node.label.trim() || KIND_LABEL[node.kind]} onClose={onClose}>
        <dl className="pm-read">
          <div><dt>Shape</dt><dd>{KIND_LABEL[node.kind]}{node.optional ? " (optional)" : ""}</dd></div>
          {node.role && <div><dt>Who</dt><dd>{node.role}</dd></div>}
          {node.system && <div><dt>System</dt><dd className="pm-mono">{node.system}</dd></div>}
          {node.details && <div><dt>Notes</dt><dd style={{ whiteSpace: "pre-wrap" }}>{node.details}</dd></div>}
          {out.length > 0 && <div><dt>Next</dt><dd>{out.map((e) => <div key={e.id}>{e.label ? `${e.label}: ` : ""}{nameOf(e.to_node)}</div>)}</dd></div>}
        </dl>
      </Sheet>
    );
  }
  return (
    <Sheet title={KIND_LABEL[node.kind]} onClose={onClose}>
      <div className="stack" style={{ gap: 10 }}>
        {!terminal && (
          <label className="field"><span>Shape</span>
            <select className="select" value={node.kind} onChange={(e) => onSave({ kind: e.target.value as NodeKind })}>
              {(["activity", "decision", "document", "data"] as NodeKind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </label>
        )}
        <label className="field"><span>{node.kind === "decision" ? "Question" : "Label"} <span className="muted" style={{ fontWeight: 400 }}>· short, starting with a verb{node.kind === "decision" ? " or as a question" : ""}</span></span>
          <input className="input" autoFocus={!node.label} value={f.label} placeholder={node.kind === "decision" ? "Is the job over $10k?" : terminal ? (node.kind === "start" ? "Customer calls" : "Job closed") : "Send the quote"}
            onChange={(e) => setF({ ...f, label: e.target.value })} onBlur={() => save("label")} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
          <Hints text={f.label} />
        </label>
        {!terminal && node.kind !== "decision" && (
          <div className="grid-2">
            <label className="field"><span>Who does it <span className="muted" style={{ fontWeight: 400 }}>· role</span></span>
              <input className="input" value={f.role} placeholder="Project manager" onChange={(e) => setF({ ...f, role: e.target.value })} onBlur={() => save("role")} />
              <Hints text={f.role} />
            </label>
            <label className="field"><span>System <span className="muted" style={{ fontWeight: 400 }}>· if one is used</span></span>
              <input className="input pm-mono" value={f.system} placeholder="QuickBooks" onChange={(e) => setF({ ...f, system: e.target.value })} onBlur={() => save("system")} />
            </label>
          </div>
        )}
        {!terminal && (
          <label className="field"><span>Notes <span className="muted" style={{ fontWeight: 400 }}>· how-to, kept off the map</span></span>
            <textarea className="input textarea" rows={3} value={f.details} onChange={(e) => setF({ ...f, details: e.target.value })} onBlur={() => save("details")} />
            <Hints text={f.details} />
          </label>
        )}
        {!terminal && node.kind !== "decision" && (
          <label className="row small" style={{ gap: 8, cursor: "pointer" }}>
            <input type="checkbox" checked={optional} onChange={(e) => { setOptional(e.target.checked); onSave({ optional: e.target.checked }); }} />
            Optional step <span className="muted">(dashed on the map; leave off for anything required)</span>
          </label>
        )}
        {node.kind === "decision" && (
          <div className="stack" style={{ gap: 6 }}>
            <span className="small" style={{ fontWeight: 600 }}>Branches</span>
            {out.map((e) => (
              <button key={e.id} type="button" className="pm-branch" onClick={() => onEdge(e.id)}>
                <strong>{e.label?.trim() || "No label"}</strong><span className="muted"> goes to {nameOf(e.to_node)}</span>{e.exception && <span className="badge pm-ex-badge">Exception</span>}
              </button>
            ))}
            <button type="button" className="btn btn-sm" style={{ alignSelf: "flex-start" }} onClick={onAddBranch}><Plus size={14} />Add a branch</button>
          </div>
        )}
        {canRemove && <button type="button" className="btn btn-sm btn-danger-ghost" style={{ alignSelf: "flex-start" }} onClick={onRemove}><Trash2 size={14} />Remove this shape</button>}
      </div>
    </Sheet>
  );
}

function EdgeSheet({ edge, nodes, edges, editable, onClose, onSave, onInsert, onRemove, onNewEnd }: {
  edge: MapEdge; nodes: MapNode[]; edges: MapEdge[]; editable: boolean; onClose: () => void;
  onSave: (c: Partial<MapEdge>) => Promise<boolean>; onInsert: () => void; onRemove: () => void; onNewEnd: () => void;
}) {
  const from = nodes.find((n) => n.id === edge.from_node);
  const to = nodes.find((n) => n.id === edge.to_node);
  const [label, setLabel] = useState(edge.label ?? "");
  const [exception, setException] = useState(edge.exception);
  const isBranch = from?.kind === "decision";
  const siblings = edges.filter((e) => e.from_node === edge.from_node).length;
  const nameOf = (n?: MapNode) => (n ? n.label.trim() || `Untitled ${KIND_LABEL[n.kind].toLowerCase()}` : "?");
  const title = isBranch ? "Branch" : "Arrow";
  if (!editable) {
    return (
      <Sheet title={title} onClose={onClose}>
        <p>{nameOf(from)} <span className="muted">→</span> {nameOf(to)}{edge.label ? <> <span className="muted">when</span> {edge.label}</> : null}{edge.exception ? " (exception path)" : ""}</p>
      </Sheet>
    );
  }
  return (
    <Sheet title={title} onClose={onClose}>
      <div className="stack" style={{ gap: 10 }}>
        <p className="small muted" style={{ margin: 0 }}>From {nameOf(from)}</p>
        {isBranch && (
          <label className="field"><span>Branch label</span>
            <div className="row" style={{ gap: 6 }}>
              <input className="input" value={label} placeholder="Yes" autoFocus={!edge.label}
                onChange={(e) => setLabel(e.target.value)} onBlur={() => label.trim() !== (edge.label ?? "") && onSave({ label: label.trim() || null })}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
              {["Yes", "No"].map((x) => <button key={x} type="button" className="btn btn-sm btn-ghost" onClick={() => { setLabel(x); onSave({ label: x }); }}>{x}</button>)}
            </div>
            <Hints text={label} />
          </label>
        )}
        <label className="field"><span>Goes to <span className="muted" style={{ fontWeight: 400 }}>· an earlier step makes a loop; a later one rejoins the flow</span></span>
          <select className="select" value={edge.to_node} onChange={(e) => e.target.value === "__end" ? onNewEnd() : onSave({ to_node: e.target.value })}>
            {nodes.filter((n) => n.id !== edge.from_node && n.kind !== "start").map((n) => <option key={n.id} value={n.id}>{KIND_LABEL[n.kind]}: {nameOf(n)}</option>)}
            <option value="__end">A new end</option>
          </select>
        </label>
        <label className="row small" style={{ gap: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={exception} onChange={(e) => { setException(e.target.checked); onSave({ exception: e.target.checked }); }} />
          Exception path <span className="muted">(shown in green, for the path things take when they go wrong)</span>
        </label>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-sm" onClick={onInsert}><Plus size={14} />Add a step on this arrow</button>
          {isBranch && siblings > 2 && <button type="button" className="btn btn-sm btn-danger-ghost" onClick={onRemove}><Trash2 size={14} />Remove this branch</button>}
        </div>
      </div>
    </Sheet>
  );
}

export type { Issue };
