import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createCardTool } from "../server/cards.ts";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";

const instant = new Date("2026-12-12T12:00:00.000Z");
const tool = createCardTool(() => instant);
const common = { title: "Overview", spoken_summary: "Here is the overview." };

test("publishes bounded native summary, chart, and schedule cards to the invoking bot", async () => {
  const records = [];
  const context = {
    agent: { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
    paseo: { agents: { ref: (id) => ({
      timeline: { append: async (item) => { records.push([id, item]); } },
    }) } },
  };
  const inputs = [
    [{ kind: "summary", highlights: ["Ready"] }, "highlight-0", "text"],
    [{ kind: "chart", series: "Usage", points: [{ label: "Mon", value: 1 }, { label: "Tue", value: 2 }] }, "chart", "chart"],
    [{ kind: "schedule", entries: [{ time: "9:00", event: "Review" }] }, "schedule", "table"],
  ];
  for (const [input, key, type] of inputs) {
    const result = await tool.execute(tool.input.parse({ ...common, ...input }), context);
    const [agent, item] = records.at(-1);
    assert.equal(agent, "agent");
    assert.equal(item.kind, "bighelp-card");
    assert.deepEqual(item.data, result.structuredContent.card);
    assert.equal(item.data.schema, "loopdy.card");
    assert.equal(item.data.elements[key].type, type);
    assert.deepEqual(item.data.data_sources, []);
    assert.equal(item.data.created_at, "2026-12-12T12:00:00Z");
    assert.equal(item.data.card_id, item.data.content_hash.slice(0, 32));
  }
  assert.throws(() => tool.input.parse({ ...common, kind: "summary", highlights: ["x"], data_sources: [] }));
  await tool.execute({ ...common, kind: "summary", highlights: ["Ready"] }, {
    ...context, agent: { ...context.agent, background: true },
  }).then((result) => assert.equal(result.isError, true));
  assert.equal(records.length, inputs.length);
});

test("returns the standard reply fence when the timeline write fails", async () => {
  const result = await tool.execute(tool.input.parse({ ...common, kind: "summary", highlights: ["Ready"] }), {
    agent: { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
    paseo: { agents: { ref: () => { throw new Error("disconnected"); } } },
  });
  const delivery = JSON.parse(result.text);
  assert.deepEqual(delivery, result.structuredContent);
  assert.equal(delivery.schema, "loopdy.card_delivery");
  const [opening, json, closing] = delivery.display_markdown.split("\n");
  assert.equal(opening, "```loopdy-card");
  assert.equal(closing, "```");
  assert.deepEqual(JSON.parse(json), delivery.card);
  const { content_hash, card_id, created_at, origin, ...document } = JSON.parse(json);
  assert.equal(content_hash, createHash("sha256").update(JSON.stringify(document)).digest("hex"));
});

test("the Markdown uses Bighelp's canonical spelling for small chart values", async () => {
  const result = await tool.execute(tool.input.parse({
    ...common, kind: "chart", series: "Values",
    points: [{ label: "A", value: 0.00001 }, { label: "B", value: -1e-7 }],
  }), {
    agent: { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
    paseo: { agents: { ref: () => { throw new Error("disconnected"); } } },
  });
  const markdown = result.structuredContent.display_markdown;
  assert.match(markdown, /"literal":1e-05/);
  assert.match(markdown, /"literal":-1e-07/);
});

test("supports multi-series charts with axes, units, bounds, and native list/table/metrics/progress cards", async () => {
  const records = [];
  const context = {
    agent: { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
    paseo: { agents: { ref: (id) => ({
      timeline: { append: async (item) => { records.push([id, item]); } },
    }) } },
  };

  const chart = await tool.execute(tool.input.parse({
    ...common,
    kind: "chart",
    chart_kind: "bar",
    x_title: "Model",
    y_title: "Remaining",
    y_unit: "%",
    y_format: "percent",
    y_min: 0,
    y_max: 100,
    datasets: [
      { label: "5-hour", semantic: "accent", points: [{ label: "Claude", value: 97 }, { label: "Codex", value: 98 }] },
      { label: "Weekly", semantic: "positive", points: [{ label: "Claude", value: 5 }, { label: "Codex", value: 54 }] },
    ],
  }), context);
  const chartEl = chart.structuredContent.card.elements.chart;
  assert.equal(chartEl.props.kind, "bar");
  assert.equal(chartEl.props.series.length, 2);
  assert.deepEqual(chartEl.props.x_axis, { title: "Model" });
  assert.deepEqual(chartEl.props.y_axis, { title: "Remaining", min: 0, max: 100, unit: "%", format: { style: "percent" } });

  assert.throws(() => tool.input.parse({
    ...common, kind: "chart", series: "Bad", points: [{ label: "A", value: 1 }], y_min: 100, y_max: 0,
  }));

  const list = await tool.execute(tool.input.parse({
    ...common, kind: "list", shows_dividers: true, empty_text: "Empty",
    items: [{ title: "Headline", subtitle: "Summary line", badge: "New" }],
  }), context);
  assert.equal(list.structuredContent.card.elements.list.type, "list");
  assert.equal(list.structuredContent.card.elements.list.props.items.literal.length, 1);

  const table = await tool.execute(tool.input.parse({
    ...common, kind: "table",
    columns: [{ label: "Model" }, { label: "Remaining", format: "percent" }],
    rows: [["Claude", 97], ["Codex", 54]],
  }), context);
  assert.equal(table.structuredContent.card.elements.table.type, "table");
  assert.equal(table.structuredContent.card.elements.table.props.rows.length, 2);
  assert.throws(() => tool.input.parse({
    ...common, kind: "table", columns: [{ label: "A" }, { label: "B" }], rows: [["only-one"]],
  }));

  const metrics = await tool.execute(tool.input.parse({
    ...common, kind: "metrics", columns: 2,
    items: [
      { label: "5-hour", value: 97, format: "percent", trend: "+2%", semantic: "positive" },
      { label: "Weekly", value: 54, format: "percent", semantic: "accent" },
    ],
  }), context);
  assert.equal(metrics.structuredContent.card.elements["metrics-grid"].type, "grid");
  assert.equal(metrics.structuredContent.card.elements["metric-0"].type, "metric");

  const progress = await tool.execute(tool.input.parse({
    ...common, kind: "progress",
    items: [{ label: "Claude", value: 75, maximum: 100, format: "percent", semantic: "positive" }],
  }), context);
  assert.equal(progress.structuredContent.card.elements["progress-0"].type, "progress");
});
