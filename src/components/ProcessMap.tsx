import { FONT, wrap, type Laid, type Point } from "../lib/processMap";

/** An orthogonal path with softly rounded corners. */
function pathOf(pts: Point[], r = 6): string {
  if (pts.length < 2) return "";
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i - 1], q = pts[i], s = pts[i + 1];
    const d1 = Math.hypot(q.x - p.x, q.y - p.y), d2 = Math.hypot(s.x - q.x, s.y - q.y);
    const k = Math.min(r, d1 / 2, d2 / 2);
    const a = { x: q.x - ((q.x - p.x) / d1) * k, y: q.y - ((q.y - p.y) / d1) * k };
    const b = { x: q.x + ((s.x - q.x) / d2) * k, y: q.y + ((s.y - q.y) / d2) * k };
    d += ` L ${a.x} ${a.y} Q ${q.x} ${q.y} ${b.x} ${b.y}`;
  }
  const last = pts[pts.length - 1];
  return `${d} L ${last.x} ${last.y}`;
}
/** The middle of an arrow's longest straight run: where its "+" goes. */
function midOf(pts: Point[]): Point | null {
  let best: Point | null = null, len = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (l > len) { len = l; best = { x: (pts[i].x + pts[i - 1].x) / 2, y: (pts[i].y + pts[i - 1].y) / 2 }; }
  }
  return len >= 30 ? best : null;
}

const V = (name: string) => `var(--pm-${name})`;

/**
 * A process map drawn from its layout. Flat and precise: thin borders, flat fills, right-angle
 * connectors with arrowheads. Colours and fonts come from the --pm-* settings (a brand sets them).
 */
export function ProcessMap({ laid, selected, editing, onNode, onEdge, onInsert, label }: {
  laid: Laid; selected?: { node?: string; edge?: string } | null; editing?: boolean; label: string;
  onNode?: (id: string) => void; onEdge?: (id: string) => void; onInsert?: (edgeId: string) => void;
}) {
  const lh = (s: number) => s * FONT.lineH;
  return (
    <svg className="pm" width={laid.width} height={laid.height} viewBox={`0 0 ${laid.width} ${laid.height}`} role="img" aria-label={label}
      xmlns="http://www.w3.org/2000/svg" style={{ fontFamily: V("font") }}>
      <defs>
        <marker id="pm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0.5 L 10 5 L 0 9.5 z" style={{ fill: V("ink") }} />
        </marker>
        <marker id="pm-arrow-ex" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
          <path d="M 0 0.5 L 10 5 L 0 9.5 z" style={{ fill: V("accent-ink") }} />
        </marker>
      </defs>
      <rect className="pm-paper" x="0" y="0" width={laid.width} height={laid.height} style={{ fill: V("paper") }} />

      {laid.lanes?.map((ln, i) => {
        const lines = wrap(ln.label, (laid.laneHeader ?? 136) - 24, FONT.label, 600);
        const lh = FONT.label * FONT.lineH;
        return (
          <g key={`lane-${i}`} className="pm-lane">
            <rect x="0" y={ln.top} width={laid.laneHeader} height={ln.height} style={{ fill: V("card") }} />
            {i > 0 && <line x1="0" x2={laid.width} y1={ln.top} y2={ln.top} style={{ stroke: V("rule"), strokeWidth: 1 }} />}
            {lines.map((t, k) => (
              <text key={k} x="14" y={ln.top + ln.height / 2 - ((lines.length - 1) * lh) / 2 + k * lh} dominantBaseline="central"
                style={{ fill: V("ink"), fontSize: FONT.label, fontWeight: 600 }}>{t}</text>
            ))}
          </g>
        );
      })}
      {laid.lanes && <line x1={laid.laneHeader} x2={laid.laneHeader} y1="0" y2={laid.height} style={{ stroke: V("rule"), strokeWidth: 1 }} />}

      {laid.edges.map((e) => {
        const sel = selected?.edge === e.id;
        return (
          <g key={e.id} data-id={e.id} className="pm-edge" onClick={onEdge ? () => onEdge(e.id) : undefined} style={{ cursor: onEdge ? "pointer" : undefined }}>
            <path d={pathOf(e.points)} fill="none" stroke="transparent" strokeWidth="12" />
            <path d={pathOf(e.points)} fill="none" markerEnd={`url(#${e.exception ? "pm-arrow-ex" : "pm-arrow"})`}
              style={{ stroke: e.exception ? V("accent-ink") : V("ink"), strokeWidth: sel ? 2.5 : e.exception ? 1.75 : 1.4 }} />
          </g>
        );
      })}

      {laid.edges.map((e) => e.labelBox && (
        <g key={`l-${e.id}`} className="pm-edge-label" onClick={onEdge ? () => onEdge(e.id) : undefined} style={{ cursor: onEdge ? "pointer" : undefined }}>
          <rect x={e.labelBox.x} y={e.labelBox.y} width={e.labelBox.w} height={e.labelBox.h} rx="3"
            style={{ fill: e.exception ? V("tint") : V("paper"), stroke: e.exception ? V("accent-ink") : "none", strokeWidth: 1 }} />
          <text x={e.labelBox.x + e.labelBox.w / 2} y={e.labelBox.y + e.labelBox.h / 2} textAnchor="middle" dominantBaseline="central"
            style={{ fill: e.exception ? V("accent-ink") : V("ink"), fontSize: FONT.edge, fontWeight: 600 }}>{e.label}</text>
        </g>
      ))}

      {laid.nodes.map((n) => {
        const sel = selected?.node === n.id;
        const cx = n.x + n.w / 2;
        const stroke = sel ? V("accent") : n.kind === "decision" ? V("accent-ink") : V("ink");
        const sw = sel ? 2.5 : n.kind === "decision" ? 1.5 : 1.25;
        let shape;
        if (n.kind === "start" || n.kind === "end") {
          shape = <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={n.h / 2} style={{ fill: V("ink"), stroke: sel ? V("accent") : V("ink"), strokeWidth: sel ? 2.5 : 1 }} />;
        } else if (n.kind === "decision") {
          shape = <polygon points={`${cx},${n.y} ${n.x + n.w},${n.y + n.h / 2} ${cx},${n.y + n.h} ${n.x},${n.y + n.h / 2}`} style={{ fill: V("tint"), stroke, strokeWidth: sw }} />;
        } else if (n.kind === "document") {
          const b = n.y + n.h - 8, q = n.w / 4;
          shape = <path d={`M ${n.x} ${n.y} H ${n.x + n.w} V ${b} Q ${n.x + n.w - q} ${b + 10} ${cx} ${b} T ${n.x} ${b} Z`}
            style={{ fill: V("card"), stroke, strokeWidth: sw, strokeDasharray: n.optional ? "5 4" : undefined }} />;
        } else if (n.kind === "data") {
          const k = 14;
          shape = <polygon points={`${n.x + k},${n.y} ${n.x + n.w},${n.y} ${n.x + n.w - k},${n.y + n.h} ${n.x},${n.y + n.h}`}
            style={{ fill: V("card"), stroke, strokeWidth: sw, strokeDasharray: n.optional ? "5 4" : undefined }} />;
        } else {
          shape = <rect x={n.x} y={n.y} width={n.w} height={n.h} rx="4" style={{ fill: V("card"), stroke, strokeWidth: sw, strokeDasharray: n.optional ? "5 4" : undefined }} />;
        }
        // Text, stacked and centred: role, label, then system and "Optional".
        const terminal = n.kind === "start" || n.kind === "end";
        const blocks: { text: string; size: number; weight: number; mono?: boolean; color: string; tag?: boolean }[] = [];
        n.roleLines.forEach((t) => blocks.push({ text: t, size: FONT.role, weight: 600, color: V("accent-ink") }));
        n.labelLines.forEach((t) => blocks.push({ text: t, size: FONT.label, weight: 600, color: terminal ? V("on-ink") : V("ink") }));
        if (n.systemLine) blocks.push({ text: n.systemLine, size: FONT.system, weight: 500, mono: true, color: V("ink"), tag: true });
        if (n.optional && !terminal && n.kind !== "decision") blocks.push({ text: "Optional", size: FONT.role, weight: 500, color: V("ink") });
        const total = blocks.reduce((s, b) => s + lh(b.size) + (b.tag ? 8 : 0), 0) + (n.roleLines.length ? 4 : 0);
        let y = n.y + (n.kind === "document" ? (n.h - 8) / 2 : n.h / 2) - total / 2;
        return (
          <g key={n.id} data-id={n.id} className="pm-node" onClick={onNode ? () => onNode(n.id) : undefined} style={{ cursor: onNode ? "pointer" : undefined }}>
            {shape}
            {blocks.map((b, i) => {
              const h = lh(b.size) + (b.tag ? 8 : 0);
              const top = y + (b.tag ? 6 : 0);
              const after = i < blocks.length - 1 && i === n.roleLines.length - 1 && n.roleLines.length ? 4 : 0;
              y += h + after;
              const textY = top + lh(b.size) / 2 + (b.tag ? 0 : 0);
              return (
                <g key={i}>
                  {b.tag && <rect x={cx - (b.text.length * b.size * 0.62) / 2 - 6} y={top - 3} width={b.text.length * b.size * 0.62 + 12} height={lh(b.size) + 6} rx="3"
                    style={{ fill: V("paper"), stroke: V("rule"), strokeWidth: 1 }} />}
                  <text x={cx} y={textY} textAnchor="middle" dominantBaseline="central"
                    style={{ fill: b.color, fontSize: b.size, fontWeight: b.weight, fontFamily: b.mono ? V("mono") : undefined }}>{b.text}</text>
                </g>
              );
            })}
          </g>
        );
      })}

      {editing && onInsert && laid.edges.map((e) => {
        const m = midOf(e.points);
        if (!m || e.labelBox && Math.abs(m.x - (e.labelBox.x + e.labelBox.w / 2)) < 30 && Math.abs(m.y - (e.labelBox.y + e.labelBox.h / 2)) < 16) return null;
        return (
          <g key={`p-${e.id}`} data-id={e.id} className="pm-insert" onClick={(ev) => { ev.stopPropagation(); onInsert(e.id); }} style={{ cursor: "pointer" }}>
            <title>Insert a step here</title>
            <circle cx={m.x} cy={m.y} r="9" style={{ fill: V("card"), stroke: V("accent-ink"), strokeWidth: 1.25 }} />
            <path d={`M ${m.x - 4} ${m.y} H ${m.x + 4} M ${m.x} ${m.y - 4} V ${m.y + 4}`} style={{ stroke: V("accent-ink"), strokeWidth: 1.5 }} />
          </g>
        );
      })}
    </svg>
  );
}

// ─── Export: a standalone file with the brand's colours, fonts and logomark built in ──

const toDataUrl = (blob: Blob) => new Promise<string>((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = rej; r.readAsDataURL(blob); });

/** The page's web fonts as embedded @font-face rules (Latin only), so an exported file looks the same anywhere. */
async function embeddedFonts(): Promise<string> {
  const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
  if (!link) return "";
  try {
    const css = await (await fetch(link.href)).text();
    const blocks = css.split("@font-face").slice(1).filter((b) => /U\+0000-00FF/.test(b));
    const out: string[] = [];
    for (const b of blocks) {
      const url = b.match(/url\((https:[^)]+)\)/)?.[1];
      if (!url) continue;
      const data = await toDataUrl(await (await fetch(url)).blob());
      out.push(`@font-face${b.replace(url, data).replace(/\}\s*$/, "}")}`);
    }
    return out.join("\n");
  } catch { return ""; }
}

/** The map as a standalone SVG: a header with the logomark and title, then the map. */
export async function mapSvgFile(svg: SVGSVGElement, title: string, subtitle: string): Promise<{ text: string; width: number; height: number }> {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.querySelectorAll(".pm-insert").forEach((x) => x.remove());
  const w = Number(svg.getAttribute("width")), h = Number(svg.getAttribute("height"));
  const head = 64, W = Math.max(w, 420), H = h + head;
  const css = getComputedStyle(svg);
  let logo = "";
  try { logo = await toDataUrl(await (await fetch(`${import.meta.env.BASE_URL}icons/logo-mark.png`)).blob()); } catch { /* no logomark */ }
  const fonts = await embeddedFonts();
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  let body = new XMLSerializer().serializeToString(clone);
  // Resolve the colour and font settings to their values.
  body = body.replace(/var\((--pm-[a-z-]+)\)/g, (_, v) => (css.getPropertyValue(v).trim() || "#000").replace(/"/g, "'")).replace(/&quot;/g, "'");
  body = body.replace("<svg", `<svg x="${(W - w) / 2}" y="${head}"`);
  const text = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<style>${fonts}</style>
<rect width="${W}" height="${H}" fill="${css.getPropertyValue("--pm-paper").trim() || "#fff"}"/>
${logo ? `<image href="${logo}" x="16" y="13" width="64" height="36"/>` : ""}
<text x="${logo ? 92 : 16}" y="30" font-family="${css.getPropertyValue("--pm-font").trim().replace(/"/g, "'")}" font-size="17" font-weight="700" fill="${css.getPropertyValue("--pm-ink").trim()}">${esc(title)}</text>
<text x="${logo ? 92 : 16}" y="48" font-family="${css.getPropertyValue("--pm-font").trim().replace(/"/g, "'")}" font-size="11.5" fill="${css.getPropertyValue("--pm-muted").trim()}">${esc(subtitle)}</text>
<line x1="16" y1="${head - 6}" x2="${W - 16}" y2="${head - 6}" stroke="${css.getPropertyValue("--pm-accent").trim()}" stroke-width="2"/>
${body}
</svg>`;
  return { text, width: W, height: H };
}

function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const fileName = (title: string, ext: string) => `${title.trim().replace(/[^\w-]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "process"}.${ext}`;

export async function downloadSvg(svg: SVGSVGElement, title: string, subtitle: string) {
  const f = await mapSvgFile(svg, title, subtitle);
  download(new Blob([f.text], { type: "image/svg+xml" }), fileName(title, "svg"));
}

/** A PNG at twice the size, for pasting into documents and slides. */
export async function downloadPng(svg: SVGSVGElement, title: string, subtitle: string) {
  const f = await mapSvgFile(svg, title, subtitle);
  const img = new Image();
  const url = URL.createObjectURL(new Blob([f.text], { type: "image/svg+xml" }));
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error("Couldn't draw the map")); img.src = url; });
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = f.width * scale; c.height = f.height * scale;
  const g = c.getContext("2d")!;
  g.scale(scale, scale);
  g.drawImage(img, 0, 0);
  URL.revokeObjectURL(url);
  await new Promise<void>((res) => c.toBlob((b) => { if (b) download(b, fileName(title, "png")); res(); }, "image/png"));
}
