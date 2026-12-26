// A process map as plain text, and back: an indented outline anyone can type.
//
//   Start: Customer asks for a quote
//   Log the request [Office manager] (CRM)
//   Site visit needed?
//     Yes:
//       Visit the site [Project manager]
//     No: continue
//   Prepare the quote [Estimator] (D-Tools) {document}
//   ...
//
// One line per step. [Who] is the role, (System) the system; {document}, {data}, {optional} and, on a
// branch, {exception} set the rest. A line ending in "?" (or starting "Decision:") is a decision; the
// lines indented under it are its branches, "Label: ..." each, with their steps on the same line or
// indented below. "continue" rejoins the flow after the decision, "go to <step>" jumps to a named step
// (a loop, or a rejoin further on), and "End: ..." ends. Lines starting with # are comments.
import type { MapEdge, MapNode, NodeKind } from "./processMap";

export interface TextNode { key: string; kind: NodeKind; label: string; role: string | null; system: string | null; optional: boolean }
export interface TextEdge { from: string; to: string; label: string | null; exception: boolean; order: number }
export interface Parsed { nodes: TextNode[]; edges: TextEdge[]; errors: { line: number; text: string }[] }

// ─── Map to text ─────────────────────────────────────────────────────────────

function stepLine(n: MapNode): string {
  const tags = [n.kind === "document" ? "document" : null, n.kind === "data" ? "data" : null, n.optional ? "optional" : null].filter(Boolean);
  let label = n.label.trim() || (n.kind === "decision" ? "Decision?" : "Untitled step");
  if (n.kind === "start") label = `Start: ${label}`;
  else if (n.kind === "end") label = `End: ${label}`;
  else if (n.kind === "decision" && !label.endsWith("?")) label = `Decision: ${label}`;
  return [label, n.role?.trim() ? `[${n.role.trim()}]` : "", n.system?.trim() ? `(${n.system.trim()})` : "", tags.length ? `{${tags.join(", ")}}` : ""].filter(Boolean).join(" ");
}

/** The map as an outline. Branches rejoin with "continue" where they meet again, and "go to" elsewhere. */
export function mapToText(nodes: MapNode[], edges: MapEdge[]): string {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outs = (id: string) => edges.filter((e) => e.from_node === id).sort((a, b) => a.sort_order - b.sort_order);
  const lines: string[] = [];
  const written = new Set<string>();
  const pad = (k: number) => "  ".repeat(k);
  const name = (id: string) => byId.get(id)?.label.trim() || "Untitled step";

  /** The first step every branch of a decision reaches (where they meet again), if there is one. */
  const joinOf = (d: string): string | null => {
    const dist = outs(d).map((e) => {
      const m = new Map<string, number>([[e.to_node, 0]]);
      const q = [e.to_node];
      while (q.length) { const id = q.shift()!; if (id === d) continue; for (const o of outs(id)) if (!m.has(o.to_node)) { m.set(o.to_node, m.get(id)! + 1); q.push(o.to_node); } }
      return m;
    });
    if (dist.length < 2) return null;
    let best: string | null = null, bestCost = Infinity;
    for (const [id] of dist[0]) {
      if (id === d || !dist.every((m) => m.has(id))) continue;
      const cost = Math.max(...dist.map((m) => m.get(id)!));
      if (cost < bestCost) { best = id; bestCost = cost; }
    }
    return best;
  };

  /** Write steps from `id` until `stop` (where a branch rejoins) or an end. */
  const emit = (id: string | undefined, depth: number, stop: string | null) => {
    while (id && id !== stop) {
      if (written.has(id)) { lines.push(`${pad(depth)}go to ${name(id)}`); return; }
      const n = byId.get(id);
      if (!n) return;
      written.add(id);
      lines.push(pad(depth) + stepLine(n));
      if (n.kind === "end") return;
      const o = outs(id);
      if (n.kind === "decision") {
        const join = joinOf(id);
        for (const e of o) {
          const head = `${pad(depth + 1)}${(e.label ?? "").trim() || "Branch"}${e.exception ? " {exception}" : ""}:`;
          if (e.to_node === join) { lines.push(`${head} continue`); continue; }
          if (written.has(e.to_node)) { lines.push(`${head} go to ${name(e.to_node)}`); continue; }
          lines.push(head);
          emit(e.to_node, depth + 2, join);
        }
        if (!join) return;
        id = join;
        continue;
      }
      if (o.length === 0) return;
      if (o[0].exception) { lines.push(`${pad(depth)}go to ${name(o[0].to_node)} {exception}`); return; }
      id = o[0].to_node;
    }
    if (id && id === stop) return;
  };
  const start = nodes.find((n) => n.kind === "start");
  emit(start?.id, 0, null);
  const left = nodes.filter((n) => !written.has(n.id));
  if (left.length) {
    lines.push("", "# Not connected to the flow (these are removed when the text is saved):");
    left.forEach((n) => lines.push(`# ${stepLine(n)}`));
  }
  return lines.join("\n");
}

// ─── Text to map ─────────────────────────────────────────────────────────────

interface Line { no: number; depth: number; text: string }
type Item =
  | { t: "step"; line: number; node: TextNode }
  | { t: "decision"; line: number; node: TextNode; branches: { line: number; label: string; exception: boolean; items: Item[] }[] }
  | { t: "goto"; line: number; target: string; exception: boolean }
  | { t: "continue"; line: number };

const TAGS = /\{([^}]*)\}\s*$/;
function readStep(raw: string, key: string): { node: TextNode; tags: Set<string> } {
  let text = raw.trim();
  const tags = new Set<string>();
  for (let m = text.match(TAGS); m; m = text.match(TAGS)) { m[1].split(/[,\s]+/).filter(Boolean).forEach((t) => tags.add(t.toLowerCase())); text = text.slice(0, m.index).trim(); }
  let role: string | null = null, system: string | null = null;
  for (let m = text.match(/(\[([^\]]*)\]|\(([^)]*)\))\s*$/); m; m = text.match(/(\[([^\]]*)\]|\(([^)]*)\))\s*$/)) {
    if (m[2] !== undefined) role = m[2].trim() || null; else system = (m[3] ?? "").trim() || null;
    text = text.slice(0, m.index).trim();
  }
  let kind: NodeKind = "activity";
  const pre = text.match(/^(start|end|decision|document|data)\s*:\s*/i);
  if (pre) { kind = pre[1].toLowerCase() as NodeKind; text = text.slice(pre[0].length).trim(); }
  else if (text.endsWith("?")) kind = "decision";
  if (kind === "activity" && tags.has("document")) kind = "document";
  if (kind === "activity" && tags.has("data")) kind = "data";
  return { node: { key, kind, label: text, role, system, optional: tags.has("optional") }, tags };
}

/** The outline as a map, with any problems by line number. */
export function textToMap(text: string): Parsed {
  const errors: Parsed["errors"] = [];
  const lines: Line[] = [];
  text.split("\n").forEach((raw, i) => {
    const t = raw.replace(/\t/g, "  ");
    if (!t.trim() || t.trim().startsWith("#")) return;
    lines.push({ no: i + 1, depth: t.length - t.trimStart().length, text: t.trim() });
  });
  let k = 0;
  const key = () => `t${k++}`;

  /** Lines indented more than `depth`, starting at `i`. */
  const block = (i: number, depth: number) => { let j = i; while (j < lines.length && lines[j].depth > depth) j++; return j; };
  const parseSeq = (from: number, to: number): Item[] => {
    const items: Item[] = [];
    let i = from;
    while (i < to) {
      const ln = lines[i];
      const end = block(i + 1, ln.depth);
      items.push(...parseLine(ln.text, ln.no, i + 1, Math.min(end, to), ln.depth));
      i = Math.min(end, to);
    }
    return items;
  };
  /** One line (and the lines indented under it). A branch's first step can sit on the branch line. */
  const parseLine = (t: string, no: number, childFrom: number, childTo: number, depth: number): Item[] => {
    const go = t.match(/^go to\s+(.+?)\s*(\{exception\})?$/i);
    if (go) return [{ t: "goto", line: no, target: go[1].trim(), exception: !!go[2] }];
    if (/^continue$/i.test(t)) return [{ t: "continue", line: no }];
    const { node } = readStep(t, key());
    if (!node.label) errors.push({ line: no, text: "This step has no label." });
    if (node.kind !== "decision") {
      if (childTo > childFrom) errors.push({ line: lines[childFrom].no, text: "Only a decision's branches are indented; line this step up with the one above." });
      return [{ t: "step", line: no, node }];
    }
    const branches: Extract<Item, { t: "decision" }>["branches"] = [];
    let i = childFrom;
    while (i < childTo) {
      const bl = lines[i];
      const end = Math.min(block(i + 1, bl.depth), childTo);
      const m = bl.text.match(/^([^:]+?)\s*(\{exception\})?\s*:\s*(.*)$/);
      if (!m) { errors.push({ line: bl.no, text: `A branch needs a label and a colon, such as "Yes: ..." or "No: continue".` }); i = end; continue; }
      const items: Item[] = [];
      const inline = m[3].trim();
      // A branch's first step can sit on its line; if that step is a decision, the lines below are its branches.
      if (inline && readStep(inline, "probe").node.kind === "decision" && !/^go to\s/i.test(inline)) {
        items.push(...parseLine(inline, bl.no, i + 1, end, bl.depth));
      } else {
        if (inline) items.push(...parseLine(inline, bl.no, end, end, bl.depth));
        items.push(...parseSeq(i + 1, end));
      }
      branches.push({ line: bl.no, label: m[1].trim(), exception: !!m[2], items });
      i = end;
    }
    if (branches.length < 2) errors.push({ line: no, text: `Decision "${node.label}" needs at least two branches indented under it.` });
    void depth;
    return [{ t: "decision", line: no, node, branches }];
  };
  const items = parseSeq(0, lines.length);

  // Build the graph: each item leads to the next; a branch with nowhere else to go rejoins after its decision.
  const nodes: TextNode[] = [], edges: TextEdge[] = [], jumps: { from: string; target: string; line: number; label: string | null; exception: boolean; order: number }[] = [];
  const link = (from: string, to: string | null, label: string | null = null, exception = false, order = 0) => { if (to) edges.push({ from, to, label, exception, order }); };
  /** Wire a sequence so it carries on to `cont`; returns where it starts (a node key, or a jump). */
  type Entry = { key: string } | { jump: string; line: number; exception: boolean } | null;
  const seq = (list: Item[], cont: Entry): Entry => {
    let next: Entry = cont;
    for (let i = list.length - 1; i >= 0; i--) {
      const it = list[i];
      if (it.t === "continue") { next = cont; continue; }
      if (it.t === "goto") { next = { jump: it.target, line: it.line, exception: it.exception }; continue; }
      nodes.push(it.node);
      const from = it.node.key;
      if (it.t === "step") {
        if (it.node.kind !== "end") connect(from, next, null, false, 0, it.line);
      } else {
        it.branches.forEach((b, bi) => connect(from, seq(b.items, next), b.label, b.exception, bi, b.line));
      }
      next = { key: from };
    }
    return next;
  };
  const connect = (from: string, to: Entry, label: string | null, exception: boolean, order: number, line: number) => {
    if (!to) return;
    if ("key" in to) link(from, to.key, label, exception, order);
    else jumps.push({ from, target: to.jump, line: to.line ?? line, label, exception: exception || to.exception, order });
  };

  // An implicit start and end when they're left out.
  const hasStart = items[0] && "node" in items[0] && items[0].node.kind === "start";
  const finalEnd: TextNode = { key: key(), kind: "end", label: "End", role: null, system: null, optional: false };
  let usedFinal = false;
  const tailNeedsEnd = (list: Item[]): boolean => {
    const last = list[list.length - 1];
    return !last || last.t === "continue" || (last.t === "step" && last.node.kind !== "end") || (last.t === "decision");
  };
  const cont: Entry = tailNeedsEnd(items) ? (usedFinal = true, { key: finalEnd.key }) : null;
  const first = seq(items, cont);
  if (usedFinal) nodes.push(finalEnd);
  if (!hasStart) {
    const s: TextNode = { key: key(), kind: "start", label: "Start", role: null, system: null, optional: false };
    nodes.push(s);
    if (first && "key" in first) link(s.key, first.key);
  }
  for (const j of jumps) {
    const t = nodes.find((n) => n.label.trim().toLowerCase() === j.target.toLowerCase());
    if (!t) errors.push({ line: j.line, text: `"go to ${j.target}": no step has that label.` });
    else link(j.from, t.key, j.label, j.exception, j.order);
  }
  const labels = nodes.map((n) => n.label.trim().toLowerCase()).filter(Boolean);
  const dup = labels.find((l, i) => labels.indexOf(l) !== i && jumps.some((j) => j.target.toLowerCase() === l));
  if (dup) errors.push({ line: 0, text: `More than one step is called "${dup}", so "go to" can't tell which one you mean.` });
  // Drop an end nobody reaches (a sequence that ended in its own End).
  if (usedFinal && !edges.some((e) => e.to === finalEnd.key)) { nodes.splice(nodes.indexOf(finalEnd), 1); }
  return { nodes, edges, errors };
}

/** The parsed text as map rows, for previewing before it's saved. */
export function previewRows(p: Parsed, processId: string): { nodes: MapNode[]; edges: MapEdge[] } {
  return {
    nodes: p.nodes.map((n, i) => ({ id: n.key, process_id: processId, kind: n.kind, label: n.label, details: null, role: n.role, system: n.system, optional: n.optional, sort_order: i })),
    edges: p.edges.map((e, i) => ({ id: `e${i}`, process_id: processId, from_node: e.from, to_node: e.to, label: e.label, exception: e.exception, sort_order: e.order })),
  };
}
