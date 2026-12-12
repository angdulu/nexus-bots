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
