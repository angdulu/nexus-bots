import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { botRpc, chatChanges, photoOriginalRpc } from "../shared/bots.ts";
import { applyLiveConfigWith } from "../server/live-config.ts";
import { fakeLiveConfig, setup } from "./chat-mock.mjs";

const CHAT_A = "11111111-1111-4111-8111-111111111111";
const CHAT_B = "22222222-2222-4222-8222-222222222222";
const turnAfter = (service, mock, agent, notifications) => service.handleAgentTurnAfter({
  agent: { id: agent.id, background: false, metadata: agent.metadata, labels: agent.labels },
  turnId: "turn-1", outcome: { kind: "completed" },
}, mock.paseo, notifications);

// ---------- Profile model / thinking ----------

test("a profile model and thinking change applies to the canonical agent live without reload or lost chats", async (t) => {
  let live;
  const { mock, service, create, rpc, agent } = await setup(t, { liveConfig: (...args) => live.apply(...args) });
  live = fakeLiveConfig(mock);
  const bot = await create("Nova");
  const canonicalId = (await rpc({ op: "open", id: bot.id }, service)).agent.id;
  const canonical = agent(canonicalId);
  canonical.status = "running";
  // A personal chat with its own composer choice is never touched.
  const chat = await rpc({ op: "createChat", id: bot.id, chatId: CHAT_A }, service);
  agent(chat.agent.id).thinkingOptionId = "low";

  const updated = await rpc({ op: "update", id: bot.id, profile: {
    agentConfig: { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium", useForRollover: true },
  } }, service);
  assert.equal(updated.error, undefined);
  assert.deepEqual(updated.liveConfig, { status: "applied", agentId: canonicalId, applied: ["model", "thinking"] });
  assert.deepEqual(live.calls, [{
    agentId: canonicalId, patch: { modelId: "claude-sonnet-5-5", thinkingOptionId: "medium" }, expectedProvider: "claude",
  }]);
  assert.equal(updated.bot.agentConfig.model, "claude-sonnet-5-5");
  // Same agent, same session, running turn left alone.
  assert.equal(canonical.model, "claude-sonnet-5-5");
  assert.equal(canonical.status, "running");
  assert.deepEqual(mock.state.reloaded, []);
  assert.deepEqual(mock.state.archivedAgents, []);
  assert.deepEqual(mock.state.sent, []);
  assert.equal((await rpc({ op: "open", id: bot.id }, service)).agent.id, canonicalId);
  assert.equal(agent(chat.agent.id).model, "claude-opus-5-5");
  assert.equal(agent(chat.agent.id).thinkingOptionId, "low");

  // New chats start from the new default.
  const next = await rpc({ op: "createChat", id: bot.id, chatId: CHAT_B }, service);
  assert.equal(agent(next.agent.id).model, "claude-sonnet-5-5");
  assert.equal(agent(next.agent.id).thinkingOptionId, "medium");

  // Same config again: nothing to apply.
  const again = await rpc({ op: "update", id: bot.id, profile: {
    agentConfig: { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium", useForRollover: true },
  } }, service);
  assert.deepEqual(again.liveConfig, { status: "unchanged", agentId: canonicalId });
  assert.equal(live.calls.length, 1);
});

test("a saved model is the default for new chats even without useForRollover", async (t) => {
  const { create, rpc, agent } = await setup(t);
  const bot = await create("Atlas");
  await rpc({ op: "open", id: bot.id });
  await rpc({ op: "update", id: bot.id, profile: { agentConfig: { provider: "claude", model: "claude-sonnet-5-5" } } });
  const chat = await rpc({ op: "createChat", id: bot.id, chatId: CHAT_A });
  assert.equal(agent(chat.agent.id).model, "claude-sonnet-5-5");
});

test("live config never switches providers and reports unsupported, partial and unconfirmed changes honestly", async (t) => {
  let live;
  const { mock, create, rpc, agent } = await setup(t, { liveConfig: (...args) => live.apply(...args) });
  live = fakeLiveConfig(mock);
  const bot = await create("Atlas");
  const sonnet = { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium", useForRollover: true };

  // No canonical agent yet: saved, nothing live.
  const none = await rpc({ op: "update", id: bot.id, profile: { agentConfig: sonnet } });
  assert.deepEqual(none.liveConfig, { status: "no_agent" });
  assert.equal(none.bot.agentConfig.model, "claude-sonnet-5-5");
  await rpc({ op: "update", id: bot.id, profile: { agentConfig: { provider: "claude", useForRollover: true } } });
  const canonicalId = (await rpc({ op: "open", id: bot.id })).agent.id;
  const canonical = agent(canonicalId);
  assert.equal(canonical.model, "claude-opus-5-5");

  // Another provider is saved for new agents only; the live agent keeps its provider.
  const codex = await rpc({ op: "update", id: bot.id, profile: { agentConfig: { provider: "codex", model: "claude-sonnet-5-5", useForRollover: true } } });
  assert.deepEqual(codex.liveConfig, { status: "provider_mismatch", agentId: canonicalId });
  assert.equal(codex.bot.agentConfig.provider, "codex");
  assert.equal(canonical.provider, "claude");
  assert.equal(live.calls.length, 0);

  // The daemon lacks the live API.
  live = fakeLiveConfig(mock, { unsupported: true });
  const unsupported = await rpc({ op: "update", id: bot.id, profile: { agentConfig: sonnet } });
  assert.deepEqual(unsupported.liveConfig, { status: "unsupported", agentId: canonicalId });
  assert.equal(unsupported.bot.agentConfig.model, "claude-sonnet-5-5");
  assert.equal(canonical.model, "claude-opus-5-5");

  // Model applied, thinking rejected: partial, and says which.
  live = fakeLiveConfig(mock, { rejectThinking: true });
  const partial = await rpc({ op: "update", id: bot.id, profile: { agentConfig: sonnet } });
  assert.deepEqual(partial.liveConfig, {
    status: "partial", agentId: canonicalId, applied: ["model"], failed: ["thinking"], error: "LIVE_CONFIG_REJECTED",
  });

  // The call "succeeds" but nothing changed: never reported as applied.
  canonical.model = "claude-opus-5-5";
  canonical.thinkingOptionId = "high";
  live = fakeLiveConfig(mock, { ignore: true });
  const ignored = await rpc({ op: "update", id: bot.id, profile: { agentConfig: sonnet } });
  assert.deepEqual(ignored.liveConfig, {
    status: "failed", agentId: canonicalId, applied: [], failed: ["model", "thinking"], error: "LIVE_CONFIG_NOT_CONFIRMED",
  });

  // An archived canonical agent is left as it is.
  canonical.archivedAt = new Date().toISOString();
  live = fakeLiveConfig(mock);
  const archived = await rpc({ op: "update", id: bot.id, profile: { agentConfig: sonnet } });
  assert.deepEqual(archived.liveConfig, { status: "archived", agentId: canonicalId });
  assert.equal(live.calls.length, 0);
});

test("without a live applier a needed change is unsupported; profile updates without agentConfig are unchanged", async (t) => {
  const { create, rpc } = await setup(t);
  const bot = await create("Atlas");
  const canonicalId = (await rpc({ op: "open", id: bot.id })).agent.id;
  const result = await rpc({ op: "update", id: bot.id, profile: { agentConfig: { provider: "claude", model: "claude-sonnet-5-5" } } });
  assert.deepEqual(result.liveConfig, { status: "unsupported", agentId: canonicalId });
  const renamed = await rpc({ op: "update", id: bot.id, profile: { name: "Atlas Two" } });
  assert.equal(renamed.liveConfig, undefined);
  assert.equal(renamed.bot.name, "Atlas Two");
  // Invalid configs are still refused before anything is saved.
  const invalid = await rpc({ op: "update", id: bot.id, profile: { agentConfig: { provider: "claude", model: "nope" } } });
  assert.deepEqual(invalid, { error: "BOT_MODEL_UNAVAILABLE" });
  assert.equal((await rpc({ op: "list" })).bots[0].agentConfig.model, "claude-sonnet-5-5");
});

test("the daemon live-config call is gated on the advertised feature and pins the provider", async () => {
  const calls = [];
  const client = (features) => ({
    getLastServerInfoMessage: () => (features === undefined ? null : { features }),
    async applyAgentConfig(...args) { calls.push(args); },
  });
  for (const features of [undefined, {}, { agentConfigApply: false }]) {
    await assert.rejects(applyLiveConfigWith(client(features), "agt", { modelId: "m" }, "claude"), /LIVE_CONFIG_UNSUPPORTED/);
  }
  assert.deepEqual(calls, []);
  await applyLiveConfigWith(client({ agentConfigApply: true }), "agt", { modelId: "m", thinkingOptionId: null }, "claude");
  assert.deepEqual(calls, [["agt", { modelId: "m", thinkingOptionId: null }, { expectedProvider: "claude" }]]);
});

// ---------- Rename / archive / restore ----------

test("chat management schema accepts the new ops and photo chat IDs", () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.equal(botRpc.input.parse({ op: "renameChat", id, chatId: CHAT_A.toUpperCase(), title: "x" }).chatId, CHAT_A);
  for (const op of ["archiveChat", "restoreChat"]) assert.equal(botRpc.input.parse({ op, id, chatId: CHAT_A }).op, op);
  assert.equal(botRpc.input.parse({ op: "listArchivedChats", id }).op, "listArchivedChats");
  assert.throws(() => botRpc.input.parse({ op: "renameChat", id, chatId: CHAT_A }));
  assert.throws(() => botRpc.input.parse({ op: "archiveChat", id, chatId: "nope" }));
  assert.equal(photoOriginalRpc.input.parse({ id, messageId: "m", chatId: CHAT_A.toUpperCase(), file: "a".repeat(64) + ".png" }).chatId, CHAT_A);
  assert.equal(chatChanges.event.parse({ changed: true, reason: "recency", botId: id, chatId: null }).reason, "recency");
});

test("rename normalizes, keeps recency, persists, and is owner-only", async (t) => {
  const { create, rpc, makeService } = await setup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  const created = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "Old" });
  const renamed = await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "  Trip \n plans " });
  assert.deepEqual(renamed, { chat: { ...created.chat, title: "Trip plans" } });
  assert.deepEqual(await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "   " }), { error: "CHAT_TITLE_INVALID" });
  assert.deepEqual(await rpc({ op: "renameChat", id: nova.id, chatId: CHAT_A, title: "Mine" }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_B, title: "Ghost" }), { error: "CHAT_NOT_FOUND" });
  const long = await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "x".repeat(200) });
  assert.equal(long.chat.title.length, 120);

  const restarted = makeService();
  t.after(() => restarted.dispose());
  assert.equal((await rpc({ op: "listChats", id: atlas.id }, restarted)).chats[0].title, "x".repeat(120));
});

test("archive hides a chat, keeps its agent and history, blocks open, and restore brings it back", async (t) => {
  const { mock, create, rpc, agent, makeService, dataDir } = await setup(t);
  const atlas = await create("Atlas");
  const canonicalId = (await rpc({ op: "open", id: atlas.id })).agent.id;
  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "Keep" });
  await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_B, title: "Other" });

  const archived = await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  assert.equal(archived.chat.chatId, CHAT_A);
  assert.equal(typeof archived.chat.archivedAt, "number");
  assert.ok(agent(a.agent.id).archivedAt);
  assert.deepEqual(mock.state.archivedAgents, [a.agent.id]);
  assert.equal(agent(canonicalId).archivedAt, null);
  // Idempotent.
  assert.deepEqual(await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }), archived);
  assert.deepEqual(mock.state.archivedAgents, [a.agent.id]);

  assert.deepEqual((await rpc({ op: "listChats", id: atlas.id })).chats.map((c) => c.chatId), [CHAT_B]);
  assert.deepEqual((await rpc({ op: "listArchivedChats", id: atlas.id })).chats, [archived.chat]);
  // Open never resumes an archived chat, by openChat or by a repeated createChat.
  assert.deepEqual(await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_ARCHIVED" });
  assert.deepEqual(await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_ARCHIVED" });
  assert.deepEqual(mock.state.reloaded, []);
  assert.ok(agent(a.agent.id).archivedAt);

  // Survives a restart; nothing was deleted.
  const restarted = makeService();
  t.after(() => restarted.dispose());
  assert.deepEqual((await rpc({ op: "listArchivedChats", id: atlas.id }, restarted)).chats.map((c) => c.chatId), [CHAT_A]);
  const stored = JSON.parse(await readFile(join(dataDir, "chats.json"), "utf8"));
  assert.equal(stored.chats.length, 2);

  const restored = await rpc({ op: "restoreChat", id: atlas.id, chatId: CHAT_A }, restarted);
  assert.deepEqual(restored, { chat: { ...a.chat, title: "Keep" } });
  assert.deepEqual(await rpc({ op: "restoreChat", id: atlas.id, chatId: CHAT_A }, restarted), restored);
  assert.deepEqual((await rpc({ op: "listArchivedChats", id: atlas.id }, restarted)).chats, []);
  assert.deepEqual((await rpc({ op: "listChats", id: atlas.id }, restarted)).chats.map((c) => c.chatId).sort(), [CHAT_A, CHAT_B]);
  // Restore is lazy: the same agent (and its session) comes back on open.
  const reopened = await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A }, restarted);
  assert.equal(reopened.agent.id, a.agent.id);
  assert.deepEqual(mock.state.reloaded, [a.agent.id]);
  assert.equal(agent(a.agent.id).archivedAt, null);
  assert.equal(mock.state.agents.length, 3);
});

test("archive refuses busy chats, foreign bots and canonical bindings", async (t) => {
  const { mock, create, rpc, agent, botsDir } = await setup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const chatAgent = agent(a.agent.id);

  chatAgent.status = "running";
  assert.deepEqual(await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_BUSY" });
  chatAgent.status = "idle";
  chatAgent.pendingPermissions = [{ id: "perm" }];
  assert.deepEqual(await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_BUSY" });
  chatAgent.pendingPermissions = [];
  assert.equal(chatAgent.archivedAt, null);
  assert.deepEqual((await rpc({ op: "listChats", id: atlas.id })).chats.length, 1);

  assert.deepEqual(await rpc({ op: "archiveChat", id: nova.id, chatId: CHAT_A }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await rpc({ op: "restoreChat", id: nova.id, chatId: CHAT_A }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await rpc({ op: "listArchivedChats", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }), { error: "BOT_NOT_FOUND" });

  // A bot binding that points at the chat agent makes it canonical: never archived as a chat.
  const file = join(botsDir, "bots.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.bots;
  list.find((bot) => bot.id === atlas.id).agentId = chatAgent.id;
  await writeFile(file, JSON.stringify(raw));
  assert.deepEqual(await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_AGENT_CONFLICT" });
  assert.deepEqual(await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "x" }), { error: "CHAT_AGENT_CONFLICT" });
  assert.equal(chatAgent.archivedAt, null);
  assert.deepEqual(mock.state.archivedAgents, []);
});

test("archive and open of the same chat are serialized; an unknown agent state never archives", async (t) => {
  const { mock, create, rpc, agent } = await setup(t);
  const atlas = await create("Atlas");
  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const [archived, opened] = await Promise.all([
    rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }),
    rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A }),
  ]);
  assert.ok(archived.chat.archivedAt);
  assert.deepEqual(opened, { error: "CHAT_ARCHIVED" });
  assert.ok(agent(a.agent.id).archivedAt);
  assert.deepEqual(mock.state.reloaded, []);

  await rpc({ op: "restoreChat", id: atlas.id, chatId: CHAT_A });
  await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A });
  const ref = mock.paseo.agents.ref;
  mock.paseo.agents.ref = (id) => ({ ...ref(id), async refresh() { throw new Error("daemon away"); } });
  assert.deepEqual(await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_AGENT_UNAVAILABLE" });
  mock.paseo.agents.ref = ref;
  assert.equal(agent(a.agent.id).archivedAt, null);
  assert.equal((await rpc({ op: "listChats", id: atlas.id })).chats.length, 1);

  // Deleting a bot with an archived chat still archives nothing twice and drops the binding.
  await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  const before = mock.state.archivedAgents.filter((id) => id === a.agent.id).length;
  assert.deepEqual(await rpc({ op: "delete", id: atlas.id }), {});
  assert.equal(mock.state.archivedAgents.filter((id) => id === a.agent.id).length, before);
});

// ---------- Notifications ----------

test("chat-changes fires on list changes and completed turns, with or without push delivery", async (t) => {
  const { mock, service, create, rpc, agent, changes } = await setup(t);
  const atlas = await create("Atlas");
  const canonicalId = (await rpc({ op: "open", id: atlas.id })).agent.id;
  let botChanges = 0;
  service.subscribe(async () => { botChanges += 1; });

  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "Renamed" });
  await rpc({ op: "renameChat", id: atlas.id, chatId: CHAT_A, title: "Renamed" });
  await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  await rpc({ op: "restoreChat", id: atlas.id, chatId: CHAT_A });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const listChange = { reason: "chats", botId: atlas.id, chatId: CHAT_A };
  assert.deepEqual(changes, [listChange, listChange, listChange, listChange]);
  assert.ok(botChanges >= 4);

  changes.length = 0;
  const before = (await rpc({ op: "listChats", id: atlas.id })).chats[0].updatedAt;
  // No notifications object (push unavailable): recency still flows.
  await turnAfter(service, mock, agent(a.agent.id));
  await turnAfter(service, mock, agent(canonicalId));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(changes, [
    { reason: "recency", botId: atlas.id, chatId: CHAT_A },
    { reason: "recency", botId: atlas.id, chatId: null },
  ]);
  assert.ok((await rpc({ op: "listChats", id: atlas.id })).chats[0].updatedAt > before);

  // Archived chats and failed turns are silent.
  changes.length = 0;
  await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  changes.length = 0;
  await turnAfter(service, mock, agent(a.agent.id));
  await service.handleAgentTurnAfter({
    agent: { id: canonicalId, background: false, metadata: agent(canonicalId).metadata, labels: agent(canonicalId).labels },
    turnId: "turn-2", outcome: { kind: "failed" },
  }, mock.paseo);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(changes, []);
});
