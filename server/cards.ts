import { createHash, randomUUID } from "node:crypto";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import type { PaseoClient } from "./native-bots.ts";

const text = z.string().trim().min(1).max(500);
const label = z.string().trim().min(1).max(80);
const unit = z.string().trim().min(1).max(20);
const currencyCode = z.string().trim().regex(/^[A-Z]{3}$/);
export const semanticToken = z.enum(["primary", "secondary", "positive", "warning", "negative", "accent", "neutral"]);
export const formatStyle = z.enum(["number", "integer", "percent", "currency"]);
export const chartKind = z.enum(["bar", "line", "area"]);

const chartPoint = z.strictObject({ label, value: z.number().finite() });
const chartDataset = z.strictObject({
  label,
  semantic: semanticToken.optional(),
  points: z.array(chartPoint).min(1).max(60),
});
const tableColumn = z.strictObject({
  label,
  format: formatStyle.optional(),
  unit: unit.optional(),
  currency: currencyCode.optional(),
});
const metricItem = z.strictObject({
  label,
  value: z.union([z.number().finite(), text]),
  format: formatStyle.optional(),
  unit: unit.optional(),
  currency: currencyCode.optional(),
  trend: z.union([z.number().finite(), label]).optional(),
  trend_format: formatStyle.optional(),
  semantic: semanticToken.optional(),
});
const progressItem = z.strictObject({
  label,
  value: z.number().finite(),
  maximum: z.number().finite().positive().optional(),
  format: formatStyle.optional(),
  unit: unit.optional(),
  currency: currencyCode.optional(),
  semantic: semanticToken.optional(),
});
const listItem = z.strictObject({
  title: text,
  subtitle: text.optional(),
  badge: label.optional(),
  semantic: semanticToken.optional(),
});

const common = { title: label, spoken_summary: text };
const rawCardInput = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("summary"), highlights: z.array(text).min(1).max(8) }),
  z.strictObject({
    ...common,
    kind: z.literal("chart"),
    chart_kind: chartKind.optional(),
    series: label.optional(),
    points: z.array(chartPoint).min(1).max(60).optional(),
    datasets: z.array(chartDataset).min(1).max(6).optional(),
    x_title: label.optional(),
    y_title: label.optional(),
    y_unit: unit.optional(),
    y_format: formatStyle.optional(),
    y_currency: currencyCode.optional(),
    y_min: z.number().finite().optional(),
    y_max: z.number().finite().optional(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("schedule"),
    entries: z.array(z.strictObject({ time: label, event: text })).min(1).max(12),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("list"),
    items: z.array(listItem).max(20),
    empty_text: label.optional(),
    shows_dividers: z.boolean().optional(),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("table"),
    columns: z.array(tableColumn).min(1).max(6),
    rows: z.array(z.array(z.union([z.number().finite(), text])).min(1).max(6)).max(20),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("metrics"),
    columns: z.union([z.literal(2), z.literal(3)]).optional(),
    items: z.array(metricItem).min(1).max(6),
  }),
  z.strictObject({
    ...common,
    kind: z.literal("progress"),
    items: z.array(progressItem).min(1).max(8),
  }),
]);

export const cardInput = rawCardInput.superRefine((input, ctx) => {
  if (input.kind === "chart") {
    const hasDatasets = Array.isArray(input.datasets) && input.datasets.length > 0;
    const hasLegacy = typeof input.series === "string" && Array.isArray(input.points) && input.points.length > 0;
    if (!hasDatasets && !hasLegacy) {
      ctx.addIssue({ code: "custom", message: "Chart requires either datasets or series + points." });
    }
    if (input.y_min !== undefined && input.y_max !== undefined && input.y_min >= input.y_max) {
      ctx.addIssue({ code: "custom", message: "y_min must be less than y_max." });
    }
  } else if (input.kind === "table") {
    for (let i = 0; i < input.rows.length; i++) {
      if (input.rows[i].length !== input.columns.length) {
        ctx.addIssue({ code: "custom", path: ["rows", i], message: "Row cell count must match column count." });
      }
    }
  }
});

export type CardInput = z.infer<typeof cardInput>;
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type CardElement = { type: string; props: Record<string, JsonValue>; children: string[] };
const element = (type: string, props: CardElement["props"], children: string[] = []): CardElement =>
  ({ type, props, children });
const literal = (value: string | number) => ({ literal: value });

const DEFAULT_SERIES_SEMANTICS: readonly z.infer<typeof semanticToken>[] = [
  "accent", "positive", "warning", "secondary", "negative", "primary",
];

function formatSpec(opts: { format?: z.infer<typeof formatStyle>; unit?: string; currency?: string }): Record<string, JsonValue> | undefined {
  const spec: Record<string, JsonValue> = {};
  if (opts.format) spec.style = opts.format;
  if (opts.unit) spec.unit = opts.unit;
  if (opts.format === "currency" && opts.currency) spec.currency = opts.currency;
  return Object.keys(spec).length > 0 ? spec : undefined;
}

export function normalizeChartSeries(input: Extract<CardInput, { kind: "chart" }>) {
  if (input.datasets && input.datasets.length > 0) {
    return input.datasets.map((ds, index) => ({
      id: `series-${index}`,
      label: ds.label,
      semantic: ds.semantic ?? DEFAULT_SERIES_SEMANTICS[index % DEFAULT_SERIES_SEMANTICS.length],
      points: ds.points,
    }));
  }
  return [{
    id: "series",
    label: input.series ?? "Value",
    semantic: "accent" as const,
    points: input.points ?? [],
  }];
}

function contents(input: CardInput): { rootChildren: string[]; elements: [string, CardElement][] } {
  switch (input.kind) {
    case "summary": {
      const items: [string, CardElement][] = input.highlights.map((highlight, index) => [
        `highlight-${index}`, element("text", { value: literal(highlight) }),
      ]);
      return { rootChildren: items.map(([id]) => id), elements: items };
    }
    case "chart": {
      const seriesList = normalizeChartSeries(input);
      const resolvedKind = input.chart_kind ?? (input.datasets && input.datasets.length > 1 ? "bar" : "line");
      const chartProps: Record<string, JsonValue> = {
        kind: resolvedKind,
        description: input.spoken_summary,
        series: seriesList.map((series) => ({
          id: series.id,
          label: series.label,
          semantic: series.semantic,
          points: series.points.map((point) => ({
            x: literal(point.label), y: literal(point.value), label: point.label,
          })),
        })),
      };
      if (input.x_title) chartProps.x_axis = { title: input.x_title };
      const yAxis: Record<string, JsonValue> = {};
      if (input.y_title) yAxis.title = input.y_title;
      if (input.y_min !== undefined) yAxis.min = input.y_min;
      if (input.y_max !== undefined) yAxis.max = input.y_max;
      if (input.y_unit) yAxis.unit = input.y_unit;
      const yFormat = formatSpec({ format: input.y_format, currency: input.y_currency });
      if (yFormat) yAxis.format = yFormat;
      if (Object.keys(yAxis).length > 0) chartProps.y_axis = yAxis;
      return { rootChildren: ["chart"], elements: [["chart", element("chart", chartProps)]] };
    }
    case "schedule":
      return {
        rootChildren: ["schedule"],
        elements: [["schedule", element("table", {
          columns: [{ label: "Time" }, { label: "Event" }],
          rows: input.entries.map(({ time, event }) => ({ cells: [literal(time), literal(event)] })),
        })]],
      };
    case "table":
      return {
        rootChildren: ["table"],
        elements: [["table", element("table", {
          columns: input.columns.map((column): Record<string, JsonValue> => {
            const spec = formatSpec(column);
            return spec ? { label: column.label, format: spec } : { label: column.label };
          }),
          rows: input.rows.map((cells) => ({ cells: cells.map(literal) })),
        })]],
      };
    case "list": {
      const hasSubtitle = input.items.some((item) => Boolean(item.subtitle));
      const hasBadge = input.items.some((item) => Boolean(item.badge));
      const literalItems = input.items.map((item) => ({
        title: item.title,
        subtitle: item.subtitle ?? "",
        badge: item.badge ?? "",
      }));
      const listProps: Record<string, JsonValue> = {
        items: { literal: literalItems },
        shows_dividers: input.shows_dividers ?? true,
      };
      if (input.empty_text) listProps.empty_text = input.empty_text;
      const elements: [string, CardElement][] = [
        ["list", element("list", listProps, ["list-row"])],
      ];
      if (!hasSubtitle && !hasBadge) {
        elements.push(["list-row", element("text", { value: { item: "/title" }, line_limit: 2 })]);
      } else if (hasBadge) {
        const textChildren = hasSubtitle ? ["list-title", "list-subtitle"] : ["list-title"];
        elements.push(["list-row", element("hstack", { spacing: "small" }, ["list-text", "list-badge"])]);
        elements.push(["list-text", element("vstack", { spacing: "none" }, textChildren)]);
        elements.push(["list-title", element("text", { value: { item: "/title" }, typography: "body", line_limit: 2 })]);
        if (hasSubtitle) {
          elements.push(["list-subtitle", element("text", {
            value: { item: "/subtitle" }, typography: "caption", color: "secondary", line_limit: 2,
          })]);
        }
        elements.push(["list-badge", element("badge", { value: { item: "/badge" }, semantic: "accent" })]);
      } else {
        elements.push(["list-row", element("vstack", { spacing: "none" }, ["list-title", "list-subtitle"])]);
        elements.push(["list-title", element("text", { value: { item: "/title" }, typography: "body", line_limit: 2 })]);
        elements.push(["list-subtitle", element("text", {
          value: { item: "/subtitle" }, typography: "caption", color: "secondary", line_limit: 2,
        })]);
      }
      return { rootChildren: ["list"], elements };
    }
    case "metrics": {
      const metricEntries: [string, CardElement][] = input.items.map((item, index) => {
        const props: Record<string, JsonValue> = {
          label: item.label,
          value: literal(item.value),
        };
        const format = formatSpec(item);
        if (format) props.format = format;
        if (item.trend !== undefined) props.trend = literal(item.trend);
        if (item.trend_format) props.trend_format = { style: item.trend_format };
        if (item.semantic) props.semantic = item.semantic;
        return [`metric-${index}`, element("metric", props)];
      });
      if (metricEntries.length === 1) {
        return { rootChildren: ["metric-0"], elements: metricEntries };
      }
      const columns = input.columns ?? (metricEntries.length === 3 ? 3 : 2);
      return {
        rootChildren: ["metrics-grid"],
        elements: [
          ["metrics-grid", element("grid", { columns, spacing: "medium" }, metricEntries.map(([id]) => id))],
          ...metricEntries,
        ],
      };
    }
    case "progress": {
      const rows: [string, CardElement][] = input.items.map((item, index) => {
        const props: Record<string, JsonValue> = {
          label: item.label,
          value: literal(item.value),
          maximum: literal(item.maximum ?? 100),
        };
        const format = formatSpec(item);
        if (format) props.format = format;
        if (item.semantic) props.semantic = item.semantic;
        return [`progress-${index}`, element("progress", props)];
      });
      return { rootChildren: rows.map(([id]) => id), elements: rows };
    }
  }
}

export function canonicalJSON(value: JsonValue): string {
  if (typeof value === "number" && value !== 0 && Math.abs(value) < 1e-4) {
    // Match the Bighelp validator's JSON exponent spelling for small numbers.
    return value.toExponential().replace(/e-(\d)$/, "e-0$1");
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJSON).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ":" + canonicalJSON(value[key]));
    return "{" + entries.join(",") + "}";
  }
  return JSON.stringify(value);
}

export function renderCard(input: CardInput, now: Date) {
  const { rootChildren, elements } = contents(input);
  const document = {
    schema: "loopdy.card", version: 1, title: input.title, spoken_summary: input.spoken_summary,
    data_sources: [], root: "card",
    elements: Object.fromEntries([
      ["card", element("card", { title: input.title }, rootChildren)],
      ...elements,
    ]),
  };
  return sealCard(document, now);
}

export function sealCard(document: Record<string, JsonValue>, now: Date) {
  const contentHash = createHash("sha256").update(canonicalJSON(document)).digest("hex");
  return {
    ...document,
    content_hash: contentHash,
    card_id: contentHash.slice(0, 32),
    created_at: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    origin: "live",
  };
}

const fence = "```";
const deliveryInstruction = "Calling the renderer does not display the card. Include display_markdown exactly once in the assistant answer.";

export async function appendRecoveryModelWarning(paseo: PaseoClient, agentId: string, id: string, now: Date) {
  const message = "This chat was not moved because its current model or settings are unavailable. Choose an available model in this chat, then try again.";
  await paseo.agents.ref(agentId).timeline.append({
    type: "plugin", kind: "bighelp-card", version: 1, id,
    data: renderCard({
      kind: "summary", title: "Chat recovery paused", spoken_summary: message, highlights: [message],
    }, now),
  });
}

export function createCardTool(now = () => new Date()) {
  return defineAgentTool({
    name: "bighelp_render_card",
    title: "Render a chat card",
    description: "Show a native Bighelp card in this chat. Choose summary, chart (bar/line/area, single or multi-series with axes/units/bounds), schedule, list, table, metrics, or progress and supply the values directly. After success reply in ordinary text. If the tool returns display_markdown, copy it exactly once into your answer.",
    input: cardInput,
    async execute(input, { agent, paseo }) {
      if (typeof agent.metadata[BOT_ID_METADATA_KEY] !== "string" || agent.background || agent.parentAgentId) {
        return { text: "This tool is available in a native bot chat.", isError: true };
      }
      const card = renderCard(input, now());
      const json = canonicalJSON(card);
      if (Buffer.byteLength(json) > 65_536) {
        return { text: "The card exceeds 64 KiB. Shorten it and try again.", isError: true };
      }
      try {
        // Bighelp reads this tool result through the durable Paseo timeline.
        await paseo.agents.ref(agent.id).timeline.append({
          type: "plugin", kind: "bighelp-card", version: 1, id: randomUUID(), data: card,
        });
        return { text: "The card is in the chat. Reply in ordinary text.", structuredContent: { card } };
      } catch {
        const delivery = {
          schema: "loopdy.card_delivery", version: 1, card,
          display_markdown: [fence + "loopdy-card", json, fence].join("\n"),
          instruction: deliveryInstruction,
        };
        return { text: JSON.stringify(delivery), structuredContent: delivery };
      }
    },
  });
}
