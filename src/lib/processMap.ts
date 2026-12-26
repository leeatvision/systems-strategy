// Process maps: shapes joined by arrows, laid out left to right (top to bottom on narrow screens)
// by ELK, with connectors routed at right angles, and checked for logic, labels and writing.
import brand from "../brand/brand.json";

export type NodeKind = "start" | "end" | "activity" | "decision" | "document" | "data";
export interface MapNode {
  id: string; process_id: string; kind: NodeKind; label: string; details: string | null;
  role: string | null; system: string | null; optional: boolean; sort_order: number;
}
export interface MapEdge {
  id: string; process_id: string; from_node: string; to_node: string; label: string | null; exception: boolean; sort_order: number;
}

export const KIND_LABEL: Record<NodeKind, string> = {
  start: "Start", end: "End", activity: "Activity", decision: "Decision", document: "Document", data: "Data or system record",
};

// ─── Writing rules (a brand turns them on in brand.json: "writingRules") ─────

export interface WritingRules { sentenceCase?: boolean; oxfordComma?: boolean; noEmDash?: boolean; noAmpersand?: boolean; noEmoji?: boolean }
export const WRITING: WritingRules = (brand as unknown as { writingRules?: WritingRules }).writingRules ?? {};

const EMOJI = /\p{Extended_Pictographic}/u;
/** Problems with one piece of text under the writing rules. */
export function writingProblems(text: string, rules: WritingRules = WRITING): string[] {
  const out: string[] = [];
  const t = text.trim();
  if (!t) return out;
  if (rules.noEmDash && /[—–]/.test(t)) out.push("uses a dash; use a comma, colon or new sentence");
  if (rules.noAmpersand && /&/.test(t)) out.push("uses &; write \"and\"");
  if (rules.noEmoji && EMOJI.test(t)) out.push("uses an emoji");
  if (rules.sentenceCase) {
    // Title Case: most longer words after the first start with a capital (acronyms like QBO are fine).
    const words = t.split(/\s+/).slice(1).filter((x) => /^[A-Za-z][a-z]{3,}$/.test(x));
    const caps = words.filter((x) => /^[A-Z]/.test(x));
    if (words.length >= 2 && caps.length >= Math.ceil(words.length * 0.6)) out.push("looks like Title Case; use sentence case");
    if (/^[a-z]/.test(t)) out.push("starts with a lowercase letter");
  }
  if (rules.oxfordComma && /\w, [^,.;:]+[^,] (and|or) \w/.test(t)) out.push("may be missing the Oxford comma");
  return out;
}

// ─── Checks ──────────────────────────────────────────────────────────────────

export interface Issue { level: "error" | "warn"; text: string; nodeId?: string; edgeId?: string }

/** Logic, labels, branches and writing. Errors break the map's meaning; warnings are worth a look. */
export function checkMap(nodes: MapNode[], edges: MapEdge[], rules: WritingRules = WRITING): Issue[] {
  const issues: Issue[] = [];
  const out = (id: string) => edges.filter((e) => e.from_node === id);
  const inn = (id: string) => edges.filter((e) => e.to_node === id);
  const article = (w: string) => (/^[aeiou]/i.test(w) ? "an" : "a");
  const kindWord = (n: MapNode) => KIND_LABEL[n.kind].toLowerCase();
  const name = (n: MapNode) => (n.label.trim() ? `"${n.label.trim()}"` : `an unnamed ${kindWord(n)}`);
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const starts = nodes.filter((n) => n.kind === "start"), ends = nodes.filter((n) => n.kind === "end");
  if (starts.length !== 1) issues.push({ level: "error", text: starts.length ? "The map has more than one start." : "The map has no start." });
  if (!ends.length) issues.push({ level: "error", text: "The map has no end." });

  // Reachable from the start, and able to reach an end.
  const from = new Set<string>(), to = new Set<string>();
  const walk = (seed: string[], next: (id: string) => string[], seen: Set<string>) => {
    const stack = [...seed];
    while (stack.length) { const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id); stack.push(...next(id)); }
  };
  walk(starts.map((n) => n.id), (id) => out(id).map((e) => e.to_node), from);
  walk(ends.map((n) => n.id), (id) => inn(id).map((e) => e.from_node), to);

  for (const n of nodes) {
    const o = out(n.id), i = inn(n.id);
    if (!n.label.trim()) issues.push({ level: "error", text: cap(`${article(kindWord(n))} ${kindWord(n)} has no label.`), nodeId: n.id });
    if (n.kind !== "start" && !from.has(n.id)) issues.push({ level: "error", text: `${name(n)} can't be reached from the start.`, nodeId: n.id });
    if (n.kind !== "end" && from.has(n.id) && !to.has(n.id)) issues.push({ level: "error", text: `${name(n)} never reaches an end (a loop with no way out?).`, nodeId: n.id });
    if (n.kind === "start" && i.length) issues.push({ level: "error", text: "An arrow points into the start; loops should return to a step.", nodeId: n.id });
    if (n.kind === "end" && o.length) issues.push({ level: "error", text: `${name(n)} is an end but has an arrow out of it.`, nodeId: n.id });
    if (n.kind === "decision") {
      if (o.length < 2) issues.push({ level: "error", text: `Decision ${name(n)} needs at least two branches.`, nodeId: n.id });
      const labels = o.map((e) => (e.label ?? "").trim().toLowerCase());
      o.forEach((e) => { if (!(e.label ?? "").trim()) issues.push({ level: "error", text: `A branch from ${name(n)} has no label (such as Yes or No).`, edgeId: e.id }); });
      if (new Set(labels.filter(Boolean)).size < labels.filter(Boolean).length) issues.push({ level: "error", text: `Two branches from ${name(n)} have the same label.`, nodeId: n.id });
      if (n.label.trim() && !n.label.trim().endsWith("?")) issues.push({ level: "warn", text: `Decision ${name(n)} reads better as a question.`, nodeId: n.id });
    } else if (n.kind !== "end") {
      if (o.length === 0) issues.push({ level: "error", text: `${name(n)} leads nowhere.`, nodeId: n.id });
      if (o.length > 1) issues.push({ level: "error", text: `${name(n)} has more than one next step; make the choice a decision.`, nodeId: n.id });
    }
    const words = n.label.trim().split(/\s+/).filter(Boolean).length;
    if (words > (n.kind === "decision" ? 10 : 8)) issues.push({ level: "warn", text: `${name(n)} is long; keep labels short and put detail in the notes.`, nodeId: n.id });
    for (const [field, text] of [["label", n.label], ["role", n.role], ["system", n.system], ["notes", n.details]] as const) {
      for (const p of writingProblems(text ?? "", rules)) issues.push({ level: "warn", text: `${name(n)}: the ${field} ${p}.`, nodeId: n.id });
    }
  }
  for (const e of edges) for (const p of writingProblems(e.label ?? "", rules)) issues.push({ level: "warn", text: `Branch "${e.label}": ${p}.`, edgeId: e.id });
  return issues.map((i) => ({ ...i, text: cap(i.text) }));
}

// ─── Sizing text ─────────────────────────────────────────────────────────────

export const FONT = { label: 13, role: 10.5, system: 10.5, edge: 11.5, lineH: 1.3 };
let ctx: CanvasRenderingContext2D | null = null;
function measure(text: string, size: number, weight: number, mono = false): number {
  ctx ??= document.createElement("canvas").getContext("2d");
  if (!ctx) return text.length * size * 0.55;
  const css = getComputedStyle(document.documentElement);
  const family = (mono ? css.getPropertyValue("--pm-mono") : css.getPropertyValue("--pm-font")).trim() || (mono ? "monospace" : "sans-serif");
  ctx.font = `${weight} ${size}px ${family}`;
  return ctx.measureText(text).width;
}
/** Words wrapped into lines no wider than `max`. */
export function wrap(text: string, max: number, size: number, weight: number, mono = false): string[] {
  const lines: string[] = [];
  for (const para of (text || " ").split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const tryLine = line ? `${line} ${word}` : word;
      if (line && measure(tryLine, size, weight, mono) > max) { lines.push(line); line = word; } else line = tryLine;
    }
    lines.push(line);
  }
  return lines;
}

export interface NodeBox {
  w: number; h: number; labelLines: string[]; roleLines: string[]; systemLine: string | null; textW: number;
}
/** How big a shape needs to be for its text. */
export function boxFor(n: MapNode): NodeBox {
  const role = n.role?.trim() ? wrap(n.role.trim(), 170, FONT.role, 500) : [];
  const system = n.system?.trim() || null;
  const lh = (s: number) => s * FONT.lineH;
  if (n.kind === "start" || n.kind === "end") {
    const lines = wrap(n.label.trim() || KIND_LABEL[n.kind], 150, FONT.label, 600);
    const tw = Math.max(...lines.map((l) => measure(l, FONT.label, 600)));
    return { w: Math.max(96, tw + 36), h: Math.max(38, lines.length * lh(FONT.label) + 18), labelLines: lines, roleLines: [], systemLine: null, textW: tw };
  }
  if (n.kind === "decision") {
    const lines = wrap(n.label.trim() || "Decision?", 120, FONT.label, 600);
    const tw = Math.max(...lines.map((l) => measure(l, FONT.label, 600)), 40);
    const th = lines.length * lh(FONT.label);
    // The text must fit inside the diamond at its top and bottom lines: width x (1 - th/h) >= text width.
    const h = Math.max(76, th * 2 + 34);
    return { w: Math.max(124, (tw + 16) / (1 - th / h)), h, labelLines: lines, roleLines: [], systemLine: null, textW: tw };
  }
  const lines = wrap(n.label.trim() || "Untitled step", 170, FONT.label, 600);
  const widths = [...lines.map((l) => measure(l, FONT.label, 600)), ...role.map((l) => measure(l, FONT.role, 500)),
    system ? measure(system, FONT.system, 500, true) + 12 : 0];
  const tw = Math.max(...widths, 60);
  let h = 20 + lines.length * lh(FONT.label) + (role.length ? role.length * lh(FONT.role) + 4 : 0) + (system ? lh(FONT.system) + 10 : 0) + (n.optional ? lh(FONT.role) + 2 : 0);
  if (n.kind === "document") h += 8;
  const skew = n.kind === "data" ? 14 : 0;
  return { w: Math.max(130, tw + 28 + skew * 2), h: Math.max(48, h), labelLines: lines, roleLines: role, systemLine: system, textW: tw };
}

// ─── Layout ──────────────────────────────────────────────────────────────────

export type Direction = "RIGHT" | "DOWN";
export interface Point { x: number; y: number }
export interface Lane { label: string; top: number; height: number }
export interface Laid {
  width: number; height: number;
  /** Swimlanes, one per role, when they're on; the lane titles sit in a column this wide. */
  lanes?: Lane[]; laneHeader?: number;
  nodes: (MapNode & NodeBox & { x: number; y: number })[];
  edges: (MapEdge & { points: Point[]; labelBox: { x: number; y: number; w: number; h: number } | null; back: boolean })[];
  crossings: number;
}

type Elk = { layout: (g: unknown) => Promise<ElkOut> };
interface ElkOut { width: number; height: number; children: { id: string; x: number; y: number }[];
  edges: { id: string; sections?: { startPoint: Point; endPoint: Point; bendPoints?: Point[] }[]; labels?: { x: number; y: number; width: number; height: number }[] }[] }
let elk: Promise<Elk> | null = null;

export interface MapOptions { lanes?: boolean; wrap?: boolean }

/**
 * Lay a map out: ELK places the shapes in layers with right-angle connectors meeting each shape at its
 * tips. With swimlanes, each role gets a horizontal lane; with wrapping, a long map breaks into rows.
 */
export async function layoutMap(nodes: MapNode[], edges: MapEdge[], dir: Direction, opts: MapOptions = {}): Promise<Laid> {
  if (opts.lanes) return layoutLanes(nodes, edges);
  elk ??= import("elkjs/lib/elk.bundled.js").then((m) => new (m.default as unknown as new () => Elk)());
  const engine = await elk;
  const boxes = new Map(nodes.map((n) => [n.id, boxFor(n)]));
  const across = dir === "RIGHT";
  // Order shapes by walking the flow from the start, branches in their order, so loops read as loops
  // (whenever a shape was added) and the main path comes first.
  const sortedEdges = [...edges].sort((a, b) => a.sort_order - b.sort_order);
  const flow: string[] = [], seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id); flow.push(id);
    sortedEdges.filter((e) => e.from_node === id).forEach((e) => visit(e.to_node));
  };
  nodes.filter((n) => n.kind === "start").forEach((n) => visit(n.id));
  nodes.forEach((n) => visit(n.id));
  const rank = new Map(flow.map((id, i) => [id, i]));
  nodes = [...nodes].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  // Ports: in on the leading side, out on the trailing side; a decision's extra branches leave from its other tips.
  const inSide = across ? "WEST" : "NORTH", outSide = across ? "EAST" : "SOUTH";
  const sideA = across ? "SOUTH" : "EAST", sideB = across ? "NORTH" : "WEST";
  const portPos = (side: string, b: NodeBox) =>
    side === "WEST" ? { x: 0, y: b.h / 2 } : side === "EAST" ? { x: b.w, y: b.h / 2 } : side === "NORTH" ? { x: b.w / 2, y: 0 } : { x: b.w / 2, y: b.h };
  const outPort = new Map<string, string>();
  const children = nodes.map((n) => {
    const b = boxes.get(n.id)!;
    const ports = [{ id: `${n.id}:in`, side: inSide }];
    if (n.kind === "decision") ports.push({ id: `${n.id}:o0`, side: outSide }, { id: `${n.id}:o1`, side: sideA }, { id: `${n.id}:o2`, side: sideB });
    else ports.push({ id: `${n.id}:o0`, side: outSide });
    return {
      id: n.id, width: b.w, height: b.h,
      layoutOptions: { "elk.portConstraints": "FIXED_POS" },
      ports: ports.map((p) => ({ id: p.id, width: 1, height: 1, ...portPos(p.side, b), layoutOptions: { "elk.port.side": p.side } })),
    };
  });
  const byFrom = new Map<string, MapEdge[]>();
  for (const e of [...edges].sort((a, b) => a.sort_order - b.sort_order)) (byFrom.get(e.from_node) ?? byFrom.set(e.from_node, []).get(e.from_node)!).push(e);
  for (const [id, list] of byFrom) {
    const isDecision = nodes.find((n) => n.id === id)?.kind === "decision";
    list.forEach((e, i) => outPort.set(e.id, `${id}:o${isDecision ? Math.min(i, 2) : 0}`));
  }
  const elkEdges = edges.map((e) => {
    const text = (e.label ?? "").trim();
    const labels = text ? [{ text, width: measure(text, FONT.edge, 600) + 10, height: FONT.edge * 1.3 + 4 }] : [];
    return { id: e.id, sources: [outPort.get(e.id) ?? `${e.from_node}:o0`], targets: [`${e.to_node}:in`], labels };
  });
  const base = {
    "elk.algorithm": "layered", "elk.direction": dir, "elk.edgeRouting": "ORTHOGONAL",
    "elk.layered.spacing.nodeNodeBetweenLayers": "54", "elk.spacing.nodeNode": "34", "elk.spacing.edgeNode": "18",
    "elk.spacing.edgeEdge": "14", "elk.layered.spacing.edgeNodeBetweenLayers": "18", "elk.spacing.edgeLabel": "4",
    "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF", "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
    "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES", "elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
    "elk.edgeLabels.placement": "TAIL", "elk.padding": "[top=16,left=16,bottom=16,right=16]",
  };
  // ELK changes the graph it's given, so each attempt gets a fresh copy; a stuck layout gives up after a few seconds.
  const attempt = (extra: Record<string, string>) => Promise.race([
    engine.layout(JSON.parse(JSON.stringify({ id: "root", layoutOptions: { ...base, ...extra }, children, edges: elkEdges }))),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("layout took too long")), 4000)),
  ]);
  const finish = (out: ElkOut): Laid => {
    const pos = new Map(out.children.map((c) => [c.id, c]));
    const laidEdges = edges.map((e) => {
      const o = out.edges.find((x) => x.id === e.id);
      const s = o?.sections?.[0];
      const points = s ? [s.startPoint, ...(s.bendPoints ?? []), s.endPoint] : [];
      const l = o?.labels?.[0];
      const a = pos.get(e.from_node), b = pos.get(e.to_node);
      const back = !!a && !!b && (across ? b.x < a.x : b.y < a.y) && (rank.get(e.to_node) ?? 0) < (rank.get(e.from_node) ?? 0);
      return { ...e, points, back, labelBox: l ? { x: l.x, y: l.y, w: l.width, h: l.height } : null };
    });
    return {
      width: out.width, height: out.height,
      nodes: nodes.map((n) => ({ ...n, ...boxes.get(n.id)!, x: pos.get(n.id)?.x ?? 0, y: pos.get(n.id)?.y ?? 0 })),
      edges: laidEdges,
      crossings: countCrossings(laidEdges.map((e) => e.points)),
    };
  };
  const plain = finish(await attempt({}));
  if (opts.wrap && across) return wrapRows(plain);
  return plain;
}

// ─── Shared routing helpers ──────────────────────────────────────────────────

/** Drop repeated points and points in the middle of a straight run. */
function tidy(pts: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    const q = { x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 };
    const last = out[out.length - 1];
    if (last && last.x === q.x && last.y === q.y) continue;
    const prev = out[out.length - 2];
    if (prev && last && ((prev.x === last.x && last.x === q.x) || (prev.y === last.y && last.y === q.y))) out[out.length - 1] = q;
    else out.push(q);
  }
  return out;
}
const labelSize = (text: string) => ({ w: measure(text, FONT.edge, 600) + 10, h: FONT.edge * 1.3 + 4 });
/** A branch label just past where the arrow leaves its shape. */
function labelAt(e: MapEdge, p0: Point, side: "right" | "down" | "up") {
  const text = (e.label ?? "").trim();
  if (!text) return null;
  const { w, h } = labelSize(text);
  return side === "down" ? { x: p0.x + 5, y: p0.y + 3, w, h } : side === "up" ? { x: p0.x + 5, y: p0.y - h - 3, w, h } : { x: p0.x + 6, y: p0.y - h - 2, w, h };
}

// ─── Swimlanes ───────────────────────────────────────────────────────────────

const NO_ROLE = "No role set";

/**
 * One horizontal lane per role, left to right. Steps keep their order along the flow (by longest path
 * from the start); start, end and decision shapes sit in the lane of the step they connect to.
 * Connectors run in the gaps between columns and in a clear strip along the top of each lane.
 */
function layoutLanes(nodes: MapNode[], edges: MapEdge[]): Laid {
  const sorted = [...edges].sort((a, b) => a.sort_order - b.sort_order);
  const outs = (id: string) => sorted.filter((e) => e.from_node === id);
  // Flow order and loops (an arrow back to a shape still being walked is a loop).
  const rank = new Map<string, number>(), back = new Set<string>(), state = new Map<string, number>();
  const walk = (id: string) => {
    state.set(id, 1); rank.set(id, rank.size);
    for (const e of outs(id)) { const st = state.get(e.to_node); if (st === 1) back.add(e.id); else if (!st) walk(e.to_node); }
    state.set(id, 2);
  };
  nodes.filter((n) => n.kind === "start").forEach((n) => walk(n.id));
  nodes.forEach((n) => { if (!state.has(n.id)) walk(n.id); });
  const fwd = sorted.filter((e) => !back.has(e.id));
  // Columns: the longest path from the start.
  const col = new Map(nodes.map((n) => [n.id, 0]));
  for (let i = 0; i < nodes.length; i++) for (const e of fwd) col.set(e.to_node, Math.max(col.get(e.to_node)!, col.get(e.from_node)! + 1));
  // Lanes: a step's own role; other shapes take the lane of a neighbour.
  const lane = new Map<string, string>();
  for (const n of nodes) if (n.role?.trim() && n.kind !== "start" && n.kind !== "end" && n.kind !== "decision") lane.set(n.id, n.role.trim());
  for (let i = 0; i < nodes.length; i++) for (const n of nodes) {
    if (lane.has(n.id)) continue;
    const before = fwd.filter((e) => e.to_node === n.id).map((e) => lane.get(e.from_node)).find(Boolean);
    const after = fwd.filter((e) => e.from_node === n.id).map((e) => lane.get(e.to_node)).find(Boolean);
    const pick = n.kind === "start" ? after ?? before : before ?? after;
    if (pick) lane.set(n.id, pick);
  }
  for (const n of nodes) if (!lane.has(n.id)) lane.set(n.id, NO_ROLE);
  const byRank = [...nodes].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  const laneNames = [...new Set(byRank.map((n) => lane.get(n.id)!))];

  const boxes = new Map(nodes.map((n) => [n.id, boxFor(n)]));
  const header = 136, colGap = 76, padTop = 34, padBottom = 30, vGap = 18;
  const cols = Math.max(...[...col.values()], 0) + 1;
  const colW = Array.from({ length: cols }, (_, c) => Math.max(60, ...nodes.filter((n) => col.get(n.id) === c).map((n) => boxes.get(n.id)!.w)));
  const colLeft: number[] = [];
  colW.forEach((_, c) => colLeft.push(c === 0 ? header + 28 : colLeft[c - 1] + colW[c - 1] + colGap));
  // Lane heights: the tallest stack of shapes in any column.
  const stack = (ln: string, c: number) => byRank.filter((n) => lane.get(n.id) === ln && col.get(n.id) === c);
  const stackH = (ln: string, c: number) => stack(ln, c).reduce((h, n, i) => h + boxes.get(n.id)!.h + (i ? vGap : 0), 0);
  const lanes: Lane[] = [];
  let top = 0;
  for (const ln of laneNames) {
    const inner = Math.max(48, ...Array.from({ length: cols }, (_, c) => stackH(ln, c)));
    lanes.push({ label: ln, top, height: padTop + inner + padBottom });
    top += padTop + inner + padBottom;
  }
  const laneOf = (id: string) => laneNames.indexOf(lane.get(id)!);
  const pos = new Map<string, { x: number; y: number }>();
  laneNames.forEach((ln, li) => {
    for (let c = 0; c < cols; c++) {
      const list = stack(ln, c);
      const inner = lanes[li].height - padTop - padBottom;
      let y = lanes[li].top + padTop + (inner - stackH(ln, c)) / 2;
      for (const n of list) {
        const b = boxes.get(n.id)!;
        pos.set(n.id, { x: colLeft[c] + (colW[c] - b.w) / 2, y });
        y += b.h + vGap;
      }
    }
  });

  // Routing: each gap and each lane's top strip hands out parallel tracks, so connectors don't overlap.
  const rightSlots = new Map<number, number>(), leftSlots = new Map<number, number>(), stripSlots = new Map<number, number>();
  const take = (m: Map<number, number>, k: number) => { const v = m.get(k) ?? 0; m.set(k, v + 1); return v; };
  const rightOf = (c: number) => colLeft[c] + colW[c] + 12 + (take(rightSlots, c) % 6) * 7;
  const leftOf = (c: number) => colLeft[c] - 12 - (take(leftSlots, c) % 6) * 7;
  const strip = (li: number) => lanes[li].top + 8 + (take(stripSlots, li) % 4) * 6;
  const bottomSlots = new Map<number, number>();
  const bottomStrip = (li: number) => lanes[li].top + lanes[li].height - 8 - (take(bottomSlots, li) % 4) * 6;
  // A decision's branches each leave from the tip facing their target: up or down to another lane,
  // straight on within the lane; extra branches take whichever tip is free.
  const sideOf = new Map<string, "right" | "down" | "up">();
  for (const n of nodes.filter((x) => x.kind === "decision")) {
    const free = new Set<"right" | "down" | "up">(["right", "down", "up"]);
    const list = outs(n.id);
    const want = (e: MapEdge) => {
      if (back.has(e.id)) return "down"; // loops leave from the bottom and come back underneath
      const d = laneOf(e.to_node) - laneOf(n.id); return d > 0 ? "down" : d < 0 ? "up" : "right";
    };
    // Branches into the very next column choose first (they can go straight there), loops last.
    const prio = (e: MapEdge) => (back.has(e.id) ? 2 : col.get(e.to_node) === col.get(n.id)! + 1 ? 0 : 1);
    const later: MapEdge[] = [];
    for (const e of [...list].sort((a, b) => prio(a) - prio(b))) { const w = want(e); if (free.has(w)) { sideOf.set(e.id, w); free.delete(w); } else later.push(e); }
    for (const e of later) { const f = [...free][0] ?? "right"; sideOf.set(e.id, f); free.delete(f); }
  }
  // Arrows into the same step share its last track, so they join rather than cross.
  const intoX = new Map<string, number>();
  const trackInto = (id: string) => intoX.get(id) ?? intoX.set(id, leftOf(col.get(id)!)).get(id)!;
  // Whether a route runs clear of every shape except its own two ends.
  const clearPath = (pts: Point[], from: string, to: string) => pts.slice(1).every((b, i) => {
    const a = pts[i];
    return nodes.every((n) => {
      if (n.id === from || n.id === to) return true;
      const p = pos.get(n.id)!, bx = boxes.get(n.id)!;
      return !(Math.max(a.x, b.x) > p.x - 6 && Math.min(a.x, b.x) < p.x + bx.w + 6 && Math.max(a.y, b.y) > p.y - 6 && Math.min(a.y, b.y) < p.y + bx.h + 6);
    });
  });

  const laidEdges = sorted.map((e) => {
    const S = { ...pos.get(e.from_node)!, ...boxes.get(e.from_node)! }, T = { ...pos.get(e.to_node)!, ...boxes.get(e.to_node)! };
    const cS = col.get(e.from_node)!, cT = col.get(e.to_node)!, lS = laneOf(e.from_node), lT = laneOf(e.to_node);
    const tIn = { x: T.x, y: T.y + T.h / 2 };
    const side = sideOf.get(e.id) ?? "right";
    const p0 = side === "right" ? { x: S.x + S.w, y: S.y + S.h / 2 } : side === "down" ? { x: S.x + S.w / 2, y: S.y + S.h } : { x: S.x + S.w / 2, y: S.y };
    const isBack = back.has(e.id);
    let pts: Point[] | null = null;
    // A branch leaving from the top or bottom tip goes straight to the target's lane where that's clear.
    if (side !== "right" && !isBack && cT > cS) {
      const direct = [p0, { x: p0.x, y: tIn.y }, tIn];
      const ahead = side === "down" ? tIn.y > p0.y + 12 : tIn.y < p0.y - 12;
      if (ahead && cT === cS + 1 && clearPath(direct, e.from_node, e.to_node)) pts = direct;
    }
    // A loop runs back along the bottom of the lower lane.
    if (!pts && isBack) {
      const by = bottomStrip(Math.max(lS, lT)), lx = trackInto(e.to_node);
      const viaTip = side === "down" ? [p0, { x: p0.x, y: by }, { x: lx, y: by }, { x: lx, y: tIn.y }, tIn] : null;
      if (viaTip && clearPath(viaTip, e.from_node, e.to_node)) pts = viaTip;
      else {
        const cx = rightOf(cS);
        const start = side === "right" ? [p0] : [p0, { x: p0.x, y: p0.y + (side === "down" ? 14 : -14) }];
        pts = [...start, { x: cx, y: start[start.length - 1].y }, { x: cx, y: by }, { x: lx, y: by }, { x: lx, y: tIn.y }, tIn];
      }
    }
    if (!pts) {
      pts = [p0];
      if (side !== "right") pts.push({ x: p0.x, y: p0.y + (side === "down" ? 14 : -14) });
      const cx = rightOf(cS);
      pts.push({ x: cx, y: pts[pts.length - 1].y });
      if (!isBack && cT === cS + 1) {
        pts.push({ x: cx, y: tIn.y });
      } else {
        // Across more than one column, or back for a loop: along the clear strip at the top of a lane.
        const sy = strip(isBack ? Math.min(lS, lT) : lT);
        const lx = trackInto(e.to_node);
        pts.push({ x: cx, y: sy }, { x: lx, y: sy }, { x: lx, y: tIn.y });
      }
      pts.push(tIn);
    }
    return { ...e, points: tidy(pts), back: isBack, labelBox: labelAt(e, p0, side) };
  });
  const width = colLeft[cols - 1] + colW[cols - 1] + 40;
  return {
    width, height: top, lanes, laneHeader: header,
    nodes: nodes.map((n) => ({ ...n, ...boxes.get(n.id)!, ...pos.get(n.id)! })),
    edges: laidEdges,
    crossings: countCrossings(laidEdges.map((e) => e.points)),
  };
}

// ─── Wrapping into rows ──────────────────────────────────────────────────────

/**
 * A long left-to-right map cut into rows between its columns of shapes. Connectors inside a row keep
 * their routes; one that goes on to a later row drops into the channel under its row, runs back to
 * the left, and comes down into the next step. A loop to an earlier row goes up the left margin.
 */
function wrapRows(plain: Laid): Laid {
  // Columns: shapes whose spans overlap left to right.
  const spans = plain.nodes.map((n) => ({ a: n.x, b: n.x + n.w })).sort((p, q) => p.a - q.a);
  const columns: { a: number; b: number }[] = [];
  for (const sp of spans) {
    const last = columns[columns.length - 1];
    if (last && sp.a <= last.b + 1) last.b = Math.max(last.b, sp.b); else columns.push({ ...sp });
  }
  const target = Math.min(1300, Math.max(760, plain.width / Math.ceil(plain.width / 1150)));
  const rows: { a: number; b: number }[] = [];
  for (const c of columns) {
    const r = rows[rows.length - 1];
    if (r && c.b - r.a <= target) r.b = c.b; else rows.push({ ...c });
  }
  if (rows.length < 2) return plain;
  const rowOf = (x: number) => Math.max(0, rows.findIndex((r) => x >= r.a - 1 && x <= r.b + 1));
  const nodeRow = new Map(plain.nodes.map((n) => [n.id, rowOf(n.x)]));
  const colOf = (x: number) => columns.find((c) => x >= c.a - 1 && x <= c.b + 1) ?? { a: x, b: x };

  // How tall each row is (its shapes, and the connectors and labels that stay inside it).
  const inside = plain.edges.filter((e) => nodeRow.get(e.from_node) === nodeRow.get(e.to_node));
  const crossing = plain.edges.filter((e) => nodeRow.get(e.from_node) !== nodeRow.get(e.to_node));
  const ext = rows.map(() => ({ top: Infinity, bottom: -Infinity }));
  plain.nodes.forEach((n) => { const r = nodeRow.get(n.id)!; ext[r].top = Math.min(ext[r].top, n.y); ext[r].bottom = Math.max(ext[r].bottom, n.y + n.h); });
  inside.forEach((e) => {
    const r = nodeRow.get(e.from_node)!;
    e.points.forEach((p) => { ext[r].top = Math.min(ext[r].top, p.y); ext[r].bottom = Math.max(ext[r].bottom, p.y); });
    if (e.labelBox) { ext[r].top = Math.min(ext[r].top, e.labelBox.y); ext[r].bottom = Math.max(ext[r].bottom, e.labelBox.y + e.labelBox.h); }
  });
  // Each gap between rows gets a track per connector that runs through it.
  const below = rows.map(() => 0);
  crossing.forEach((e) => { const a = nodeRow.get(e.from_node)!, b = nodeRow.get(e.to_node)!; below[a]++; if (b < a) below[Math.max(0, b - 1)]++; });
  const anyUp = crossing.some((e) => nodeRow.get(e.to_node)! < nodeRow.get(e.from_node)!);
  const margin = 24 + (anyUp ? 8 * crossing.filter((e) => nodeRow.get(e.to_node)! < nodeRow.get(e.from_node)!).length : 0);
  const topPad = 16 + (crossing.some((e) => nodeRow.get(e.to_node) === 0 && nodeRow.get(e.from_node)! > 0) ? 24 : 0);
  const rowTop: number[] = [];
  rows.forEach((_, r) => rowTop.push(r === 0 ? topPad : rowTop[r - 1] + (ext[r - 1].bottom - ext[r - 1].top) + 36 + below[r - 1] * 8));
  const dx = rows.map((r) => margin - r.a), dy = rows.map((_, r) => rowTop[r] - ext[r].top);
  const move = (p: Point, r: number) => ({ x: p.x + dx[r], y: p.y + dy[r] });

  const nodes = plain.nodes.map((n) => { const r = nodeRow.get(n.id)!; return { ...n, x: n.x + dx[r], y: n.y + dy[r] }; });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  // In each gap, loops take the upper tracks and onward connectors the ones below, so they don't cross.
  const loopsAbove = rows.map(() => 0);
  crossing.forEach((e) => { const a = nodeRow.get(e.from_node)!, b = nodeRow.get(e.to_node)!; if (b < a && b > 0) loopsAbove[b - 1]++; });
  const used = rows.map((_, r) => loopsAbove[r]), loopUsed = rows.map(() => 0), marginUsed = { n: 0 };
  const edges = plain.edges.map((e) => {
    const a = nodeRow.get(e.from_node)!, b = nodeRow.get(e.to_node)!;
    if (a === b) {
      return { ...e, points: e.points.map((p) => move(p, a)), labelBox: e.labelBox ? { ...e.labelBox, ...move(e.labelBox, a) } : null };
    }
    const S = nodeById.get(e.from_node)!, T = nodeById.get(e.to_node)!;
    const p0 = move(e.points[0], a), pEnd = move(e.points[e.points.length - 1], b);
    const sCol = colOf(e.points[0].x - 1), tCol = colOf(e.points[e.points.length - 1].x + 1);
    const out = sCol.b + dx[a] + 12 + (used[a] % 5) * 7;
    const chan = (r: number) => rowTop[r] + (ext[r].bottom - ext[r].top) + 18 + (used[r]++) * 8;
    const into = tCol.a + dx[b] - 14 - (used[b] % 5) * 6;
    const side: "right" | "down" | "up" = Math.abs(p0.x - (S.x + S.w)) < 2 ? "right" : p0.y > S.y + S.h / 2 ? "down" : "up";
    const pts: Point[] = [p0];
    if (side !== "right") pts.push({ x: p0.x, y: p0.y + (side === "down" ? 14 : -14) });
    pts.push({ x: out, y: pts[pts.length - 1].y });
    const below0 = chan(a);
    pts.push({ x: out, y: below0 });
    if (b > a) {
      pts.push({ x: into, y: below0 });
    } else {
      // Back to an earlier row: along the left margin, then across the gap above that row.
      const mx = 10 + (marginUsed.n++) * 8;
      const above = b === 0 ? topPad - 12 : rowTop[b - 1] + (ext[b - 1].bottom - ext[b - 1].top) + 18 + (loopUsed[b - 1]++) * 8;
      pts.push({ x: mx, y: below0 }, { x: mx, y: above }, { x: into, y: above });
    }
    pts.push({ x: into, y: pEnd.y }, pEnd);
    void T;
    return { ...e, points: tidy(pts), labelBox: labelAt(e, p0, side) };
  });
  const width = Math.max(...nodes.map((n) => n.x + n.w), ...edges.flatMap((e) => e.points.map((p) => p.x))) + 24;
  const height = Math.max(...nodes.map((n) => n.y + n.h), ...edges.flatMap((e) => e.points.map((p) => p.y))) + 20;
  return { width, height, nodes, edges, crossings: countCrossings(edges.map((e) => e.points)) };
}

/** Places where two connectors cross (meeting at a shared shape doesn't count). */
export function countCrossings(paths: Point[][]): number {
  const segs = paths.map((p) => p.slice(1).map((q, i) => [p[i], q] as const));
  const cross = (a: readonly [Point, Point], b: readonly [Point, Point]) => {
    const [p1, p2] = a, [p3, p4] = b;
    const h1 = p1.y === p2.y, h2 = p3.y === p4.y;
    if (h1 === h2) return false; // parallel right-angle segments don't cross
    const [hs, vs] = h1 ? [a, b] : [b, a];
    const x = vs[0].x, y = hs[0].y;
    const inH = x > Math.min(hs[0].x, hs[1].x) + 0.5 && x < Math.max(hs[0].x, hs[1].x) - 0.5;
    const inV = y > Math.min(vs[0].y, vs[1].y) + 0.5 && y < Math.max(vs[0].y, vs[1].y) - 0.5;
    return inH && inV;
  };
  let n = 0;
  for (let i = 0; i < segs.length; i++) for (let j = i + 1; j < segs.length; j++)
    for (const s of segs[i]) for (const t of segs[j]) if (cross(s, t)) n++;
  return n;
}
