import { createHash } from "node:crypto";
import { z } from "zod";
import { normalizeChartSeries, type CardInput } from "./cards.ts";

const shortText = z.string().trim().min(1).max(160);
const mediumText = z.string().trim().min(1).max(500);
const longText = z.string().trim().min(1).max(1_500);

export function sanitizeHttpUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

const safeHttpUrl = z.string().trim().min(1).max(1_000)
  .refine((value) => sanitizeHttpUrl(value) !== null, "URL must use http or https");

const detailItem = z.strictObject({
  title: shortText,
  subtitle: mediumText.optional(),
  meta: z.string().trim().min(1).max(80).optional(),
  url: safeHttpUrl.optional(),
});

const detailSection = z.strictObject({
  heading: z.string().trim().min(1).max(100),
  body: longText.optional(),
  items: z.array(detailItem).max(25).optional(),
});

const detailTable = z.strictObject({
  columns: z.array(z.string().trim().min(1).max(60)).min(1).max(8),
  rows: z.array(z.array(z.string().trim().max(240)).min(1).max(8)).max(50),
}).superRefine((table, ctx) => {
  for (let i = 0; i < table.rows.length; i++) {
    if (table.rows[i].length !== table.columns.length) {
      ctx.addIssue({ code: "custom", path: ["rows", i], message: "Row cell count must match column count." });
    }
  }
});

export const spaceDetailSchema = z.strictObject({
  summary: longText.optional(),
  sections: z.array(detailSection).max(8).optional(),
  table: detailTable.optional(),
});

export type SpaceDetail = z.infer<typeof spaceDetailSchema>;

export function spaceAppId(spaceId: string): string {
  return "a_" + spaceId.slice(2);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value: number, opts?: { format?: string; unit?: string; currency?: string }): string {
  if (!Number.isFinite(value)) return "—";
  const style = opts?.format;
  const unit = opts?.unit;
  if (style === "percent" || unit === "%") {
    const rounded = Math.abs(value - Math.round(value)) < 0.05 ? String(Math.round(value)) : value.toFixed(1);
    return `${rounded}%`;
  }
  if (style === "currency") {
    const code = opts?.currency ?? "USD";
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: code, maximumFractionDigits: 2 }).format(value);
    } catch {
      return `${code} ${value.toFixed(2)}`;
    }
  }
  if (style === "integer") {
    const text = Math.round(value).toLocaleString("en-US");
    return unit ? `${text} ${unit}` : text;
  }
  const text = Math.abs(value - Math.round(value)) < 0.005
    ? Math.round(value).toLocaleString("en-US")
    : value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return unit ? `${text} ${unit}` : text;
}

const PALETTE: Record<string, string> = {
  accent: "#0A84FF",
  positive: "#30D158",
  warning: "#FF9F0A",
  negative: "#FF453A",
  secondary: "#8E8E93",
  primary: "#5E5CE6",
  neutral: "#64D2FF",
};
const FALLBACK_COLORS = ["#0A84FF", "#30D158", "#FF9F0A", "#BF5AF2", "#FF375F", "#64D2FF"];

function seriesColor(semantic: string | undefined, index: number): string {
  if (semantic && PALETTE[semantic]) return PALETTE[semantic];
  return FALLBACK_COLORS[index % FALLBACK_COLORS.length];
}

function renderChartSvg(card: Extract<CardInput, { kind: "chart" }>): string {
  const seriesList = normalizeChartSeries(card);
  const kind = card.chart_kind ?? (seriesList.length > 1 ? "bar" : "line");
  const categories: string[] = [];
  for (const s of seriesList) {
    for (const p of s.points) {
      if (!categories.includes(p.label)) categories.push(p.label);
    }
  }
  if (categories.length === 0) return "";
  const allValues = seriesList.flatMap((s) => s.points.map((p) => p.value));
  const isPercent = card.y_format === "percent" || card.y_unit === "%" || seriesList.some((s) => s.label.includes("%"));
  const dataMin = Math.min(...allValues);
  const dataMax = Math.max(...allValues);
  let yMin = card.y_min ?? (isPercent && dataMin >= 0 && dataMax <= 100 ? 0 : (kind === "bar" && dataMin >= 0 ? 0 : Math.floor(dataMin)));
  let yMax = card.y_max ?? (isPercent && dataMin >= 0 && dataMax <= 100 ? 100 : Math.ceil(dataMax));
  if (yMax <= yMin) yMax = yMin + 1;
  const ticks = yMin === 0 && yMax === 100
    ? [0, 25, 50, 75, 100]
    : [0, 0.25, 0.5, 0.75, 1].map((t) => yMin + (yMax - yMin) * t);

  const width = 620;
  const height = 240;
  const padLeft = 56;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 46;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const yPos = (v: number) => padTop + plotH - ((Math.max(yMin, Math.min(yMax, v)) - yMin) / (yMax - yMin)) * plotH;

  const yFmt = { format: card.y_format ?? (isPercent ? "percent" : undefined), unit: card.y_unit, currency: card.y_currency };
  const gridAndTicks = ticks.map((t) => {
    const y = yPos(t).toFixed(1);
    return `<line x1="${padLeft}" y1="${y}" x2="${width - padRight}" y2="${y}" class="grid-line" />`
      + `<text x="${padLeft - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" class="axis-label">${escapeHtml(formatNumber(t, yFmt))}</text>`;
  }).join("");

  const slotW = plotW / Math.max(categories.length, 1);
  let marks = "";
  if (kind === "bar") {
    const groupW = Math.min(slotW * 0.72, 64);
    const barW = Math.max(6, (groupW - (seriesList.length - 1) * 4) / seriesList.length);
    const baseY = yPos(Math.max(yMin, Math.min(yMax, 0)));
    marks = seriesList.map((s, si) => {
      const color = seriesColor(s.semantic, si);
      const map = new Map(s.points.map((p) => [p.label, p.value]));
      return categories.map((cat, ci) => {
        const val = map.get(cat);
        if (val === undefined) return "";
        const centerX = padLeft + slotW * (ci + 0.5);
        const startX = centerX - groupW / 2 + si * (barW + 4);
        const topY = yPos(val);
        const barH = Math.max(2, Math.abs(baseY - topY));
        const y = Math.min(topY, baseY);
        return `<rect x="${startX.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="3" fill="${color}" />`;
      }).join("");
    }).join("");
  } else {
    marks = seriesList.map((s, si) => {
      const color = seriesColor(s.semantic, si);
      const map = new Map(s.points.map((p) => [p.label, p.value]));
      const coords = categories.flatMap((cat, ci) => {
        const val = map.get(cat);
        if (val === undefined) return [];
        const x = categories.length === 1 ? padLeft + plotW / 2 : padLeft + (ci / (categories.length - 1)) * plotW;
        return [{ x, y: yPos(val) }];
      });
      if (coords.length === 0) return "";
      const lineD = coords.map((c, idx) => `${idx === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
      let area = "";
      if (kind === "area" && coords.length >= 2) {
        const bottomY = yPos(yMin).toFixed(1);
        area = `<path d="${lineD} L${coords.at(-1)!.x.toFixed(1)},${bottomY} L${coords[0].x.toFixed(1)},${bottomY} Z" fill="${color}" fill-opacity="0.16" />`;
      }
      const dots = coords.length <= 16
        ? coords.map((c) => `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="${color}" />`).join("")
        : "";
      return `${area}<path d="${lineD}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />${dots}`;
    }).join("");
  }

  const maxLabels = 6;
  const step = Math.max(1, Math.ceil(categories.length / maxLabels));
  const xLabels = categories.map((cat, ci) => {
    const isLast = ci === categories.length - 1;
    if (ci % step !== 0 && !isLast) return "";
    if (isLast && ci > 0 && ci % step !== 0 && categories.length - 1 - Math.floor((categories.length - 1) / step) * step < step / 2) {
      return "";
    }
    const x = kind === "bar"
      ? padLeft + slotW * (ci + 0.5)
      : (categories.length === 1 ? padLeft + plotW / 2 : padLeft + (ci / (categories.length - 1)) * plotW);
    const shortCat = cat.length > 14 ? cat.slice(0, 13) + "…" : cat;
    return `<text x="${x.toFixed(1)}" y="${height - 20}" text-anchor="middle" class="axis-label">${escapeHtml(shortCat)}</text>`;
  }).join("");

  const legend = seriesList.length > 1 || seriesList[0]?.label
    ? `<div class="legend">${seriesList.map((s, si) =>
      `<span class="legend-item"><span class="swatch" style="background:${seriesColor(s.semantic, si)}"></span>${escapeHtml(s.label)}</span>`
    ).join("")}</div>`
    : "";

  const axisTitles = [
    card.y_title ? `<span class="axis-meta">Y: ${escapeHtml(card.y_title)}</span>` : "",
    card.x_title ? `<span class="axis-meta">X: ${escapeHtml(card.x_title)}</span>` : "",
  ].filter(Boolean).join("");

  return `<section class="panel">`
    + `${legend}`
    + `<svg viewBox="0 0 ${width} ${height}" class="chart-svg" role="img" aria-label="${escapeHtml(card.spoken_summary)}">`
    + `${gridAndTicks}`
    + `<line x1="${padLeft}" y1="${padTop}" x2="${padLeft}" y2="${padTop + plotH}" class="axis-line" />`
    + `<line x1="${padLeft}" y1="${padTop + plotH}" x2="${width - padRight}" y2="${padTop + plotH}" class="axis-line" />`
    + `${marks}${xLabels}`
    + `</svg>`
    + (axisTitles ? `<div class="axis-titles">${axisTitles}</div>` : "")
    + `</section>`;
}

function renderCardOverview(card: CardInput): string {
  switch (card.kind) {
    case "chart":
      return renderChartSvg(card);
    case "summary":
      return `<section class="panel"><ul class="plain-list">${card.highlights.map((h) => `<li>${escapeHtml(h)}</li>`).join("")}</ul></section>`;
    case "schedule":
      return `<section class="panel"><div class="table-wrap"><table><thead><tr><th>Time</th><th>Event</th></tr></thead><tbody>`
        + card.entries.map((e) => `<tr><td class="mono">${escapeHtml(e.time)}</td><td>${escapeHtml(e.event)}</td></tr>`).join("")
        + `</tbody></table></div></section>`;
    case "table":
      return `<section class="panel"><div class="table-wrap"><table><thead><tr>`
        + card.columns.map((c) => `<th>${escapeHtml(c.label)}</th>`).join("")
        + `</tr></thead><tbody>`
        + card.rows.map((row) => `<tr>${row.map((cell, ci) => {
          const col = card.columns[ci];
          const text = typeof cell === "number" ? formatNumber(cell, col) : cell;
          return `<td${typeof cell === "number" ? " class=\"mono\"" : ""}>${escapeHtml(text)}</td>`;
        }).join("")}</tr>`).join("")
        + `</tbody></table></div></section>`;
    case "list":
      return `<section class="panel">${card.items.length === 0
        ? `<p class="muted">${escapeHtml(card.empty_text ?? "Nothing yet")}</p>`
        : `<ul class="item-list">${card.items.map((item) =>
          `<li><div class="item-row"><div class="item-main"><div class="item-title">${escapeHtml(item.title)}</div>`
          + (item.subtitle ? `<div class="item-sub">${escapeHtml(item.subtitle)}</div>` : "")
          + `</div>`
          + (item.badge ? `<span class="pill">${escapeHtml(item.badge)}</span>` : "")
          + `</div></li>`
        ).join("")}</ul>`
      }</section>`;
    case "metrics":
      return `<section class="metric-grid">${card.items.map((item) => {
        const value = typeof item.value === "number" ? formatNumber(item.value, item) : item.value;
        const trend = item.trend !== undefined
          ? (typeof item.trend === "number" ? formatNumber(item.trend, { format: item.trend_format }) : item.trend)
          : null;
        return `<div class="metric-tile"><div class="metric-label">${escapeHtml(item.label)}</div>`
          + `<div class="metric-val">${escapeHtml(value)}</div>`
          + (trend ? `<div class="metric-trend">${escapeHtml(trend)}</div>` : "")
          + `</div>`;
      }).join("")}</section>`;
    case "progress":
      return `<section class="panel"><div class="progress-list">${card.items.map((item) => {
        const max = item.maximum ?? 100;
        const pct = Math.max(0, Math.min(100, (item.value / max) * 100));
        const formatted = formatNumber(item.value, item);
        const color = PALETTE[item.semantic ?? "accent"] ?? PALETTE.accent;
        return `<div class="progress-item"><div class="progress-head"><span>${escapeHtml(item.label)}</span><span class="mono">${escapeHtml(formatted)}</span></div>`
          + `<div class="progress-track"><div class="progress-fill" style="width:${pct.toFixed(1)}%;background:${color}"></div></div></div>`;
      }).join("")}</div></section>`;
  }
}

function renderDetailSections(detail: SpaceDetail | undefined): string {
  if (!detail) return "";
  const parts: string[] = [];
  if (detail.summary) {
    parts.push(`<section class="panel"><p class="summary">${escapeHtml(detail.summary)}</p></section>`);
  }
  for (const section of detail.sections ?? []) {
    const body = section.body ? `<p class="section-body">${escapeHtml(section.body)}</p>` : "";
    const items = section.items && section.items.length > 0
      ? `<ul class="item-list">${section.items.map((item) => {
        const safeUrl = item.url ? sanitizeHttpUrl(item.url) : null;
        const titleHtml = safeUrl
          ? `<a class="item-link" href="${escapeHtml(safeUrl)}" rel="noopener noreferrer">${escapeHtml(item.title)} ↗</a>`
          : `<span class="item-title">${escapeHtml(item.title)}</span>`;
        return `<li><div class="item-row"><div class="item-main">${titleHtml}`
          + (item.subtitle ? `<div class="item-sub">${escapeHtml(item.subtitle)}</div>` : "")
          + `</div>`
          + (item.meta ? `<span class="meta">${escapeHtml(item.meta)}</span>` : "")
          + `</div></li>`;
      }).join("")}</ul>`
      : "";
    parts.push(`<section class="panel"><h2>${escapeHtml(section.heading)}</h2>${body}${items}</section>`);
  }
  if (detail.table && detail.table.columns.length > 0) {
    parts.push(
      `<section class="panel"><div class="table-wrap"><table><thead><tr>`
      + detail.table.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")
      + `</tr></thead><tbody>`
      + detail.table.rows.map((r) => `<tr>${r.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`).join("")
      + `</tbody></table></div></section>`,
    );
  }
  return parts.join("");
}

export function renderSpaceDetailPage(input: {
  title: string;
  description: string;
  updatedAt: string;
  usesAI: boolean;
  card: CardInput;
  detail?: SpaceDetail;
}) {
  const updatedText = input.updatedAt.replace("T", " ").replace(/\.\d+Z$/, " UTC").replace(/Z$/, " UTC");
  const badge = input.usesAI ? "AI summary" : "Deterministic source";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none';" />
<title>${escapeHtml(input.title)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f2f2f7;
    --surface: #ffffff;
    --text: #1c1c1e;
    --muted: #6c6c70;
    --border: rgba(60, 60, 67, 0.14);
    --accent: #007aff;
    --track: rgba(120, 120, 128, 0.18);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #000000;
      --surface: #1c1c1e;
      --text: #f2f2f7;
      --muted: #98989d;
      --border: rgba(255, 255, 255, 0.14);
      --accent: #0a84ff;
      --track: rgba(120, 120, 128, 0.32);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px 16px calc(32px + env(safe-area-inset-bottom));
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.45;
    -webkit-text-size-adjust: 100%;
  }
  main { max-width: 720px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  header { padding: 4px 2px 2px; }
  h1 { margin: 0 0 4px; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
  h2 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
  .desc { margin: 0 0 8px; font-size: 14px; color: var(--muted); }
  .meta-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; font-size: 12px; color: var(--muted); }
  .chip { padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); font-weight: 600; font-size: 11px; }
  .panel { background: var(--surface); border-radius: 16px; padding: 14px 16px; border: 0.5px solid var(--border); }
  .summary, .section-body { margin: 0; font-size: 15px; white-space: pre-wrap; }
  .section-body { margin-bottom: 10px; color: var(--muted); }
  .plain-list { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 8px; font-size: 15px; }
  .item-list { list-style: none; margin: 0; padding: 0; }
  .item-list li { padding: 10px 0; border-top: 0.5px solid var(--border); }
  .item-list li:first-child { padding-top: 0; border-top: none; }
  .item-list li:last-child { padding-bottom: 0; }
  .item-row { display: flex; gap: 10px; justify-content: space-between; align-items: flex-start; }
  .item-main { min-width: 0; flex: 1; }
  .item-title { font-size: 15px; font-weight: 600; }
  .item-link { color: var(--accent); text-decoration: none; font-size: 15px; font-weight: 600; }
  .item-sub { margin-top: 2px; font-size: 13px; color: var(--muted); }
  .meta { font-size: 12px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
  .pill { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--track); color: var(--text); white-space: nowrap; }
  .metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; }
  .metric-tile { background: var(--surface); border-radius: 16px; padding: 14px; border: 0.5px solid var(--border); }
  .metric-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .metric-val { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .metric-trend { font-size: 12px; color: var(--muted); margin-top: 4px; font-variant-numeric: tabular-nums; }
  .progress-list { display: flex; flex-direction: column; gap: 12px; }
  .progress-head { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 6px; }
  .progress-track { height: 8px; border-radius: 999px; background: var(--track); overflow: hidden; }
  .progress-fill { height: 100%; border-radius: 999px; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-size: 11px; font-weight: 600; color: var(--muted); padding: 0 8px 8px 0; border-bottom: 0.5px solid var(--border); }
  td { padding: 8px 8px 8px 0; border-bottom: 0.5px solid var(--border); vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  .mono { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .legend { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 8px; font-size: 12px; color: var(--muted); }
  .legend-item { display: inline-flex; align-items: center; gap: 6px; }
  .swatch { width: 8px; height: 8px; border-radius: 999px; display: inline-block; }
  .chart-svg { width: 100%; height: auto; display: block; }
  .grid-line { stroke: var(--border); stroke-width: 1; }
  .axis-line { stroke: var(--muted); stroke-opacity: 0.45; stroke-width: 1; }
  .axis-label { fill: var(--muted); font-size: 11px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
  .axis-titles { display: flex; gap: 14px; margin-top: 6px; font-size: 11px; color: var(--muted); }
  .muted { color: var(--muted); margin: 0; font-size: 14px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>${escapeHtml(input.title)}</h1>
    <p class="desc">${escapeHtml(input.description)}</p>
    <div class="meta-bar"><span class="chip">${escapeHtml(badge)}</span><span>Updated ${escapeHtml(updatedText)}</span></div>
  </header>
  ${renderCardOverview(input.card)}
  ${renderDetailSections(input.detail)}
</main>
</body>
</html>`;
  const bytes = Buffer.byteLength(html, "utf8");
  const sha256 = createHash("sha256").update(html, "utf8").digest("hex");
  return {
    html,
    bytes,
    sha256,
    data: {
      title: input.title,
      description: input.description,
      updatedAt: input.updatedAt,
      usesAI: input.usesAI,
      card: input.card,
      ...(input.detail ? { detail: input.detail } : {}),
    },
  };
}
