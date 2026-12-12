import { createHash, randomUUID } from "node:crypto";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";

const text = z.string().trim().min(1).max(500);
const label = z.string().trim().min(1).max(80);
const common = { title: label, spoken_summary: text };
export const cardInput = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("summary"), highlights: z.array(text).min(1).max(8) }),
  z.strictObject({
    ...common, kind: z.literal("chart"), series: label,
    points: z.array(z.strictObject({ label, value: z.number() })).min(2).max(40),
  }),
  z.strictObject({
    ...common, kind: z.literal("schedule"),
    entries: z.array(z.strictObject({ time: label, event: text })).min(1).max(12),
  }),
]);

type CardInput = z.infer<typeof cardInput>;
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
type CardElement = { type: string; props: Record<string, JsonValue>; children: string[] };
const element = (type: string, props: CardElement["props"], children: string[] = []): CardElement =>
  ({ type, props, children });
const literal = (value: string | number) => ({ literal: value });

function contents(input: CardInput): [string, CardElement][] {
  switch (input.kind) {
    case "summary":
      return input.highlights.map((highlight, index) => [
        `highlight-${index}`, element("text", { value: literal(highlight) }),
      ]);
    case "chart":
      return [["chart", element("chart", {
        kind: "line",
        description: input.spoken_summary,
        series: [{
          id: "series", label: input.series, semantic: "accent",
          points: input.points.map((point) => ({
            x: literal(point.label), y: literal(point.value), label: point.label,
          })),
        }],
      })]];
    case "schedule":
      return [["schedule", element("table", {
        columns: [{ label: "Time" }, { label: "Event" }],
        rows: input.entries.map(({ time, event }) => ({ cells: [literal(time), literal(event)] })),
      })]];
  }
}

function canonicalJSON(value: JsonValue): string {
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
  const children = contents(input);
  const document = {
    schema: "loopdy.card", version: 1, title: input.title, spoken_summary: input.spoken_summary,
    data_sources: [], root: "card",
    elements: Object.fromEntries([
      ["card", element("card", { title: input.title }, children.map(([id]) => id))],
      ...children,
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

export function createCardTool(now = () => new Date()) {
  return defineAgentTool({
    name: "bighelp_render_card",
    title: "Render a chat card",
    description: "Show a native Bighelp card in this chat. Choose summary, chart, or schedule and supply the values directly. After success reply in ordinary text. If the tool returns display_markdown, copy it exactly once into your answer.",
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
