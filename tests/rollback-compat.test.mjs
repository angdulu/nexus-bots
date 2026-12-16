import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createChatController, createChatStore } from "../server/chats.ts";
import * as native from "../server/native-bots.ts";

test("rollback guards keep secondary agents outside canonical lifecycle handling", async () => {
  assert.equal(typeof native.isSecondaryAgent, "function");
  assert.equal(native.isSecondaryAgent({ metadata: { "nexus-bots.group-id": "fixture-group" } }), true);
  assert.equal(native.isSecondaryAgent({ labels: { "nexus-bots.group-id": "fixture-group" } }), true);
  assert.equal(native.isSecondaryAgent({ metadata: {}, labels: {} }), false);
  const code = await readFile(new URL("../server/rollover.ts", import.meta.url), "utf8");
  assert.match(code, /function isDisallowedAgent[\s\S]{0,650}if \(isSecondaryAgent\(snap\)\) return true;/);
  assert.match(code, /entry\.kind === "archive"[\s\S]{0,250}isSecondaryAgent\(snap\)/);
});

test("rollback preserves archived timestamps and leaves archived chat records inactive", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-rollback-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "chats.json");
  const fixture = { botId: "fixture-bot", workspaceId: null, title: "Fixture chat", state: "ready",
    createdAt: 10, updatedAt: 20 };
  await writeFile(file, JSON.stringify({ version: 1, chats: [
    { ...fixture, chatId: "current", agentId: "fixture-active" },
    { ...fixture, chatId: "archived", agentId: "fixture-archived", archivedAt: 25 },
  ] }));
  const dataPath = Promise.resolve(dir);
  const chats = createChatStore(dataPath);
  const controller = createChatController({
    chats, dataPath, getBot: async () => ({ id: fixture.botId, agentId: "fixture-main" }),
    currentHostId: async () => "fixture-host", notify: () => undefined, now: () => 30,
  });
  await controller.touch("fixture-active");
  await controller.touch("fixture-archived");
  const persisted = JSON.parse(await readFile(file, "utf8")).chats.find((row) => row.chatId === "archived");
  assert.equal(persisted?.archivedAt, 25);
  assert.equal(persisted?.updatedAt, 20);
  assert.deepEqual((await controller.listChats(fixture.botId)).map(({ chatId }) => chatId), ["current"]);
  const emptyPaseo = { agents: { ref() { throw new Error("No Paseo calls allowed for an archived chat"); } } };
  await assert.rejects(controller.openChat(emptyPaseo, fixture.botId, "archived"), { message: "CHAT_ARCHIVED" });
  await assert.rejects(controller.createChat(emptyPaseo, fixture.botId, "archived"), { message: "CHAT_ARCHIVED" });
});
