// A process map as a list of steps, for the form editor: steps in order, and decisions whose branches
// hold their own steps. Each step keeps its shape's id, so its notes and history stay with it.
import type { MapEdge, MapNode, NodeKind } from "./processMap";

export interface FStep {
  key: string; kind: NodeKind; label: string; details: string | null; role: string | null; system: string | null; optional: boolean;
  branches?: FBranch[];
}
/** What happens after a list of steps: carry on (goto null), or jump to a step (a loop, or further on). */
export interface Then { goto: string | null; exception?: boolean }
export interface FList { steps: FStep[]; then: Then }
export interface FBranch extends FList { key: string; label: string; exception: boolean }
export interface FTree { start: FStep; main: FList; /** Shapes not connected to the flow (left out of the form). */ loose: number }

const stepOf = (n: MapNode): FStep => ({ key: n.id, kind: n.kind, label: n.label, details: n.details, role: n.role, system: n.system, optional: n.optional });
let seq = 0;
export const newKey = () => (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `k${Date.now()}${seq++}`);

/** The map as steps and branches, following the flow from the start. */
export function mapToTree(nodes: MapNode[], edges: MapEdge[]): FTree {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outs = (id: string) => edges.filter((e) => e.from_node === id).sort((a, b) => a.sort_order - b.sort_order);
  const written = new Set<string>();

  /** The first step every branch of a decision reaches (where they meet again), if any. */
  const joinOf = (d: string): string | null => {
    const dist = outs(d).map((e) => {
      const m = new Map<string, number>([[e.to_node, 0]]);
      const q = [e.to_node];
      while (q.length) {
        const id = q.shift()!;
        if (id === d) continue;
        for (const o of outs(id)) if (!m.has(o.to_node)) { m.set(o.to_node, m.get(id)! + 1); q.push(o.to_node); }
      }
      return m;
    });
    if (dist.length < 2) return null;
    let best: string | null = null, cost = Infinity;
    for (const [id] of dist[0]) {
      if (id === d || !dist.every((m) => m.has(id))) continue;
      const c = Math.max(...dist.map((m) => m.get(id)!));
      if (c < cost) { best = id; cost = c; }
    }
    return best;
  };

  const list = (id: string | undefined, stop: string | null): FList => {
    const steps: FStep[] = [];
    while (id && id !== stop) {
      if (written.has(id)) return { steps, then: { goto: id } };
      const n = byId.get(id);
      if (!n) break;
      written.add(id);
      if (n.kind === "end") { steps.push(stepOf(n)); break; }
      if (n.kind === "decision") {
        // Answers stop where they meet again; with no meeting point of their own, where the
        // enclosing answers meet (carrying on there is what "the next step" means).
        const join = joinOf(id), meet = join ?? stop;
        const branches: FBranch[] = outs(id).map((e) => {
          const head = { key: e.id, label: e.label ?? "", exception: e.exception };
          if (e.to_node === meet) return { ...head, steps: [], then: { goto: null } };
          if (written.has(e.to_node)) return { ...head, steps: [], then: { goto: e.to_node } };
          return { ...head, ...list(e.to_node, meet) };
        });
        steps.push({ ...stepOf(n), branches });
        if (!join) break;
        id = join;
        continue;
      }
      steps.push(stepOf(n));
      const o = outs(id);
      if (!o.length) break;
      if (o[0].exception) return { steps, then: { goto: o[0].to_node, exception: true } };
      id = o[0].to_node;
    }
    return { steps, then: { goto: null } };
  };

  const startNode = nodes.find((n) => n.kind === "start");
  if (startNode) written.add(startNode.id);
  const start = startNode ? stepOf(startNode) : { key: newKey(), kind: "start" as const, label: "Start", details: null, role: null, system: null, optional: false };
  const main = list(startNode ? outs(startNode.id)[0]?.to_node : undefined, null);
  return { start, main, loose: nodes.filter((n) => !written.has(n.id)).length };
}

export interface SaveRow { id: string; kind: NodeKind; label: string; details: string | null; role: string | null; system: string | null; optional: boolean; sort_order: number; changed?: boolean }
export interface SaveEdge { from_node: string; to_node: string; label: string | null; exception: boolean; sort_order: number }

/** Every step in the tree, in order. */
export function allSteps(t: FTree): FStep[] {
  const out: FStep[] = [];
  const walk = (l: FList) => l.steps.forEach((s) => { out.push(s); s.branches?.forEach(walk); });
  walk(t.main);
  return out;
}

/**
 * The steps back as a map. A branch carries on to the step after its decision unless it ends or jumps;
 * the main flow ends at an End (one is added if it's missing). A jump to a step that's gone carries on.
 */
export function treeToMap(t: FTree): { nodes: SaveRow[]; edges: SaveEdge[] } {
  const nodes: SaveRow[] = [], edges: SaveEdge[] = [];
  const keys = new Set(allSteps(t).map((s) => s.key));
  const row = (s: FStep) => nodes.push({ id: s.key, kind: s.kind, label: s.label.trim(), details: s.details?.trim() || null, role: s.role?.trim() || null, system: s.system?.trim() || null, optional: s.optional, sort_order: nodes.length });
  row(t.start);
  type Next = { to: string; exception: boolean } | null;
  const order: FStep[] = [];
  const wire = (l: FList, cont: Next): Next => {
    let next: Next = l.then.goto && keys.has(l.then.goto) ? { to: l.then.goto, exception: !!l.then.exception } : cont;
    for (let i = l.steps.length - 1; i >= 0; i--) {
      const s = l.steps[i];
      if (s.kind === "decision") {
        const after = next;
        (s.branches ?? []).forEach((b, bi) => {
          const entry = wire(b, after);
          if (entry) edges.push({ from_node: s.key, to_node: entry.to, label: b.label.trim() || null, exception: b.exception || entry.exception, sort_order: bi });
        });
      } else if (s.kind !== "end" && next) {
        edges.push({ from_node: s.key, to_node: next.to, label: null, exception: next.exception, sort_order: 0 });
      }
      next = { to: s.key, exception: false };
    }
    return next;
  };
  // The main flow needs somewhere to finish: an End is added only where the flow would otherwise stop short.
  const finalEnd: FStep = { key: newKey(), kind: "end", label: "End", details: null, role: null, system: null, optional: false };
  let entry = wire(t.main, { to: finalEnd.key, exception: false });
  const needsEnd = entry?.to === finalEnd.key || edges.some((e) => e.to_node === finalEnd.key);
  // Shapes in reading order (start, the steps, then the added end).
  const walk = (l: FList) => l.steps.forEach((s) => { order.push(s); s.branches?.forEach(walk); });
  walk(t.main);
  order.forEach(row);
  if (needsEnd) row(finalEnd);
  entry ??= null;
  if (entry) edges.push({ from_node: t.start.key, to_node: entry.to, label: null, exception: entry.exception, sort_order: 0 });
  return { nodes, edges };
}

/** Step numbers for the form: 1, 2, 3; inside the branches of step 3, 3a.1, 3b.1 and so on. */
export function numbering(t: FTree): Map<string, string> {
  const m = new Map<string, string>();
  const walk = (l: FList, prefix: string) => l.steps.forEach((s, i) => {
    const n = prefix ? `${prefix}.${i + 1}` : String(i + 1);
    m.set(s.key, n);
    s.branches?.forEach((b, bi) => walk(b, `${n}${String.fromCharCode(97 + (bi % 26))}`));
  });
  walk(t.main, "");
  return m;
}
