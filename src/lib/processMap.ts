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
export interface Laid {
  width: number; height: number;
  nodes: (MapNode & NodeBox & { x: number; y: number })[];
  edges: (MapEdge & { points: Point[]; labelBox: { x: number; y: number; w: number; h: number } | null; back: boolean })[];
  crossings: number;
}

type Elk = { layout: (g: unknown) => Promise<ElkOut> };
interface ElkOut { width: number; height: number; children: { id: string; x: number; y: number }[];
  edges: { id: string; sections?: { startPoint: Point; endPoint: Point; bendPoints?: Point[] }[]; labels?: { x: number; y: number; width: number; height: number }[] }[] }
let elk: Promise<Elk> | null = null;

/** Lay a map out with ELK: layered, right-angle connectors, each shape's arrows meeting at its tips. */
export async function layoutMap(nodes: MapNode[], edges: MapEdge[], dir: Direction): Promise<Laid> {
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
  // A long workflow wraps into rows rather than one very wide line, if the rows come out clean:
  // every connector inside the drawing, no new crossings, and narrower than before.
  if (across && plain.width > 1500 && nodes.length > 6) {
    const linear = !nodes.some((n) => n.kind === "decision") && nodes.every((n) => edges.filter((e) => e.to_node === n.id).length <= 1);
    try {
      const rows = finish(await attempt({
        "elk.layered.wrapping.strategy": linear ? "SINGLE_EDGE" : "MULTI_EDGE", "elk.aspectRatio": "1.6",
        "elk.layered.wrapping.additionalEdgeSpacing": "24",
      }));
      const inside = rows.edges.every((e) => e.points.length > 1 && e.points.every((p) => p.x >= -1 && p.y >= -1 && p.x <= rows.width + 1 && p.y <= rows.height + 1));
      if (inside && rows.crossings <= plain.crossings && rows.width < plain.width * 0.8) return rows;
    } catch { /* keep the single row */ }
  }
  return plain;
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
