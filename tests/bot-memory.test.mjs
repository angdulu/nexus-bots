import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyBotMemoryEdit, createBotMemoryTool, createBotMemoryWatch } from "../server/bot-memory.ts";
import { MEMORY_SOFT_CAP_BYTES } from "../server/memory.ts";

const bot = { id: "b1", slug: "opus", name: "Opus", memoryFile: "opus.md" };

test("bot memory edits: add, replace, remove whole line, ambiguous and missing old", () => {
  let r = applyBotMemoryEdit("", { action: "add", text: "- a" });
  assert.equal(r.text, "- a\n");
  r = applyBotMemoryEdit(r.text, { action: "add", text: "- b" });
  assert.equal(r.text, "- a\n- b\n");
  r = applyBotMemoryEdit(r.text, { action: "replace", old: "- a", text: "- A" });
  assert.equal(r.text, "- A\n- b\n");
  r = applyBotMemoryEdit(r.text, { action: "remove", old: "- A" });
  assert.equal(r.text, "- b\n");
  assert.match(applyBotMemoryEdit("x x", { action: "remove", old: "x" }).error, /matches 2 times/);
  assert.match(applyBotMemoryEdit("x", { action: "replace", old: "y", text: "z" }).error, /not found/);
  assert.match(applyBotMemoryEdit("x", { action: "add", text: "  " }).error, /non-empty/);
});

test("bot memory cap: growth past the limit is rejected, shrinking an oversized file is allowed", () => {
  const full = "x".repeat(MEMORY_SOFT_CAP_BYTES - 10) + "\n";
  const rejected = applyBotMemoryEdit(full, { action: "add", text: "y".repeat(20) });
  assert.match(rejected.error, /Rejected: memory would be \d+\/4096 bytes/);
  const oversized = "a".repeat(5000) + "\nold line\n";
  const shrunk = applyBotMemoryEdit(oversized, { action: "remove", old: "old line" });
  assert.ok(shrunk.text);
  // Multi-byte text is measured in UTF-8 bytes.
  const korean = applyBotMemoryEdit("", { action: "add", text: "가".repeat(1400) });
  assert.match(korean.error, /Rejected/);
});

test("bot_memory tool writes the bot's file and refuses non-bot or child sessions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-memory-"));
  const tool = createBotMemoryTool({
    memoryDir: async () => dir,
    findBot: async (agent) => (agent.id === "bot-agent" ? bot : undefined),
  });
  const run = (input, agent) => tool.execute(input, { agent: { metadata: {}, ...agent } });
  const saved = await run({ action: "add", text: "- thread" }, { id: "bot-agent" });
  assert.equal(saved.isError, undefined);
  assert.match(saved.text, /Saved\. Memory is 9\/4096 bytes/);
  assert.equal(await readFile(join(dir, "opus.md"), "utf8"), "- thread\n");
  assert.match((await run({ action: "view" }, { id: "bot-agent" })).text, /- thread/);
  assert.equal((await run({ action: "view" }, { id: "other" })).isError, true);
  assert.equal((await run({ action: "view" }, { id: "bot-agent", parentAgentId: "p" })).isError, true);
});

test("memory watch nudges once per oversized file state and resets under the cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-memory-watch-"));
  await mkdir(dir, { recursive: true });
  const check = createBotMemoryWatch({ memoryDir: async () => dir });
  const sent = [];
  const send = async (target, messageId, text) => sent.push({ target, messageId, text });
  await writeFile(join(dir, "opus.md"), "small\n");
  assert.equal(await check(bot, send), false);
  await writeFile(join(dir, "opus.md"), "x".repeat(MEMORY_SOFT_CAP_BYTES + 100));
  assert.equal(await check(bot, send), true);
  assert.equal(await check(bot, send), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0].messageId, /^nexus-bots:memory-cap:b1:/);
  assert.match(sent[0].text, /bot_memory/);
  await writeFile(join(dir, "opus.md"), "small\n");
  assert.equal(await check(bot, send), false);
});
