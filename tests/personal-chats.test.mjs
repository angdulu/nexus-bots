import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotService } from "../index.server.ts";
import { plannedChatAgentId } from "../server/chats.ts";
import { BOT_ID_METADATA_KEY, CHAT_ID_LABEL_KEY, CHAT_ID_METADATA_KEY, botRpc } from "../shared/bots.ts";

const CHAT_A = "11111111-1111-4111-8111-111111111111";
const CHAT_B = "22222222-2222-4222-8222-222222222222";

function createMockPaseo() {
  let wsSeq = 0;
  let agtSeq = 0;
  const state = { workspaces: [], agents: [], createdAgents: [], archivedAgents: [], reloaded: [], sent: [], failCreate: 0 };
  const providers = {
    async listAvailable() { return { providers: [{ provider: "claude", available: true }] }; },
    async listModels() {
      return { models: [
        { id: "claude-opus-5-5", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
        { id: "claude-sonnet-5-5", label: "Sonnet", thinkingOptions: [{ id: "medium", label: "Medium" }] },
      ] };
    },
    async listModes() { return { modes: [{ id: "bypassPermissions", label: "Bypass" }] }; },
  };
  function workspaceHandle(id) {
    return {
      id,
      async refresh() { const ws = state.workspaces.find((w) => w.id === id); return ws ? structuredClone(ws) : null; },
      async archive() { return { archivedAt: null }; },
      agents: {
        async create(opts) {
          if (state.failCreate > 0) { state.failCreate -= 1; throw new Error("transport lost"); }
          const ws = state.workspaces.find((w) => w.id === id);
          const [provider, model] = String(opts.config.provider).split("/");
          const agent = {
            id: opts.agentId ?? `agt_${++agtSeq}`,
            workspaceId: id, cwd: ws.workspaceDirectory, title: opts.title, provider, model: model ?? null,
            thinkingOptionId: opts.config.thinkingOptionId ?? null, currentModeId: opts.config.modeId ?? null,
            status: "idle", background: false, archivedAt: null,
            updatedAt: new Date().toISOString(),
            metadata: structuredClone(opts.metadata ?? {}), labels: structuredClone(opts.labels ?? {}),
          };
          state.agents.push(agent);
          state.createdAgents.push({ opts: structuredClone(opts), agent: structuredClone(agent) });
          return { id: agent.id };
        },
      },
    };
  }
  const paseo = {
    hosts: { async list() { return { self: { serverId: "srv_test" }, hosts: [] }; } },
    providers,
    workspaces: {
      async list() { return { entries: state.workspaces.map((w) => structuredClone(w)), pageInfo: { nextCursor: null } }; },
      async create(opts) {
        const ws = {
          id: `wks_${++wsSeq}`, workspaceDirectory: opts.source.path, title: opts.title, background: Boolean(opts.background),
          archivingAt: null, pinnedAt: null, metadata: structuredClone(opts.metadata ?? {}),
        };
        state.workspaces.push(ws);
        return workspaceHandle(ws.id);
      },
      ref: workspaceHandle,
    },
    agents: {
      async list() { return { entries: state.agents.map((agent) => ({ agent: structuredClone(agent) })), pageInfo: { nextCursor: null } }; },
      ref(id) {
        return {
          id,
          async refresh() { const a = state.agents.find((x) => x.id === id); return a ? { agent: structuredClone(a) } : null; },
          async reload() {
            const a = state.agents.find((x) => x.id === id);
            if (!a) return null;
            a.archivedAt = null;
            state.reloaded.push(id);
            return { agent: structuredClone(a) };
          },
          async archive() {
            const a = state.agents.find((x) => x.id === id);
            if (a) a.archivedAt = new Date().toISOString();
            state.archivedAgents.push(id);
            return { archivedAt: a?.archivedAt ?? null };
          },
          async send(text, opts) { state.sent.push({ agentId: id, text, opts }); },
          queue: { async list() { return { items: [] }; } },
          timeline: {
            async refetch() {
              return { entries: [
                { turnId: "turn-chat", seqStart: 1, item: { type: "user_message", text: "private chat prompt", messageId: "m1" } },
                { turnId: "turn-chat", seqStart: 2, item: { type: "assistant_message", text: "chat reply" } },
              ] };
            },
          },
        };
      },
    },
  };
  return { paseo, state };
}

async function setup(t) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "bots-chats-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "bots-chats-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "bots-chats-cwd-")));
  t.after(() => Promise.all([dataDir, botsDir, workDir].map((dir) => rm(dir, { recursive: true, force: true }))));
  let clock = 1_000;
  const mock = createMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null, now: () => ++clock });
  const create = async (name) => (await service.handleRpc({
    op: "create", profile: { name, cwd: workDir, agentConfig: { provider: "claude" }, rolePrompt: `${name} persona` },
  }, mock.paseo)).bot;
  const rpc = (input) => service.handleRpc(botRpc.input.parse(input), mock.paseo);
  return { dataDir, botsDir, workDir, mock, service, create, rpc };
}

test("chat RPC schema accepts the contract ops and rejects non-UUID chat IDs", () => {
  const botId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  assert.equal(botRpc.input.parse({ op: "listChats", id: botId }).op, "listChats");
  assert.equal(botRpc.input.parse({ op: "createChat", id: botId, chatId: CHAT_A.toUpperCase() }).chatId, CHAT_A);
  assert.equal(botRpc.input.parse({ op: "openChat", id: botId, chatId: CHAT_A }).op, "openChat");
  assert.throws(() => botRpc.input.parse({ op: "createChat", id: botId, chatId: "../etc" }));
});

test("personal chats get isolated agents with bot identity and never touch the canonical binding", async (t) => {
  const { mock, create, rpc } = await setup(t);
  const atlas = await create("Atlas");
  const opened = await rpc({ op: "open", id: atlas.id });
  const canonicalId = opened.agent.id;

  assert.deepEqual(await rpc({ op: "listChats", id: atlas.id }), { chats: [] });

  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "  Trip   plans " });
  assert.equal(a.error, undefined);
  assert.equal(a.agent.id, plannedChatAgentId(atlas.id, CHAT_A));
  assert.deepEqual(a.agent, { kind: "agent", id: a.agent.id, hostId: "srv_test", key: JSON.stringify(["srv_test", a.agent.id]) });
  assert.equal(a.chat.title, "Trip plans");
  assert.equal(typeof a.chat.updatedAt, "number");

  const b = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_B });
  assert.equal(b.chat.title, "New Chat");
  assert.notEqual(a.agent.id, b.agent.id);
  assert.notEqual(a.agent.id, canonicalId);

  const created = mock.state.createdAgents.find((c) => c.agent.id === a.agent.id);
  assert.equal(created.opts.metadata[BOT_ID_METADATA_KEY], atlas.id);
  assert.equal(created.opts.metadata[CHAT_ID_METADATA_KEY], CHAT_A);
  assert.equal(created.opts.labels[CHAT_ID_LABEL_KEY], CHAT_A);
  assert.equal(created.opts.title, "Atlas · Trip plans");
  // Inherits the canonical agent's provider/model config.
  assert.equal(created.opts.config.provider, mock.state.createdAgents[0].opts.config.provider);

  // Canonical binding is unchanged and the bot list still resolves the canonical agent.
  const listed = await rpc({ op: "list" });
  assert.equal(listed.bots[0].agentId, canonicalId);
  assert.equal(listed.bots[0].resolvedAgentId, canonicalId);
  assert.equal((await rpc({ op: "open", id: atlas.id })).agent.id, canonicalId);

  // listChats returns extra chats only, newest first.
  const chats = (await rpc({ op: "listChats", id: atlas.id })).chats;
  assert.deepEqual(chats.map((c) => c.chatId), [CHAT_B, CHAT_A]);
  assert.ok(chats.every((c) => c.agentId !== canonicalId));
  assert.deepEqual(Object.keys(chats[0]).sort(), ["agentId", "chatId", "title", "updatedAt"]);

});

test("duplicate and concurrent creates are idempotent; foreign bots cannot use or open a chat", async (t) => {
  const { mock, create, rpc } = await setup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  await rpc({ op: "open", id: atlas.id });

  const [first, second] = await Promise.all([
    rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "One" }),
    rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "Two" }),
  ]);
  assert.equal(first.agent.id, second.agent.id);
  assert.equal(second.chat.title, "One");
  const retry = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  assert.equal(retry.agent.id, first.agent.id);
  assert.equal(mock.state.createdAgents.filter((c) => c.opts.metadata[CHAT_ID_METADATA_KEY] === CHAT_A).length, 1);

  assert.deepEqual(await rpc({ op: "createChat", id: nova.id, chatId: CHAT_A }), { error: "CHAT_ID_IN_USE" });
  assert.deepEqual(await rpc({ op: "openChat", id: nova.id, chatId: CHAT_A }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_B }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual((await rpc({ op: "listChats", id: nova.id })).chats, []);
  assert.deepEqual(await rpc({ op: "listChats", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }), { error: "BOT_NOT_FOUND" });
});

test("a failed creation resumes the same planned agent instead of duplicating", async (t) => {
  const { mock, create, rpc } = await setup(t);
  const atlas = await create("Atlas");
  mock.state.failCreate = 1;
  const failed = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A, title: "Plans" });
  assert.equal(failed.error, "OPERATION_FAILED");
  assert.deepEqual((await rpc({ op: "listChats", id: atlas.id })).chats, []);

  const resumed = await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A });
  assert.equal(resumed.agent.id, plannedChatAgentId(atlas.id, CHAT_A));
  assert.equal(resumed.chat.title, "Plans");
  assert.equal((await rpc({ op: "listChats", id: atlas.id })).chats.length, 1);
  assert.equal(mock.state.agents.length, 1);
});

test("openChat resumes an archived chat agent and rejects a tampered binding", async (t) => {
  const { mock, create, rpc } = await setup(t);
  const atlas = await create("Atlas");
  const chat = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const agent = mock.state.agents.find((a) => a.id === chat.agent.id);
  agent.archivedAt = new Date().toISOString();

  const reopened = await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A });
  assert.equal(reopened.agent.id, chat.agent.id);
  assert.deepEqual(mock.state.reloaded, [chat.agent.id]);
  assert.equal(agent.archivedAt, null);

  agent.metadata[CHAT_ID_METADATA_KEY] = CHAT_B;
  delete agent.labels[CHAT_ID_LABEL_KEY];
  assert.deepEqual(await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A }), { error: "CHAT_AGENT_UNAVAILABLE" });
});

test("chat agents get shared memory without handoff and are never forwarded, archived or rolled over", async (t) => {
  const { mock, service, create, rpc, botsDir, dataDir } = await setup(t);
  const atlas = await create("Atlas");
  const canonicalId = (await rpc({ op: "open", id: atlas.id })).agent.id;
  const chat = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const chatAgent = mock.state.agents.find((a) => a.id === chat.agent.id);

  await writeFile(join(botsDir, "memory", "atlas.md"), "Shared durable fact.");
  await writeFile(join(botsDir, "handoffs", "atlas.md"),
    `<!-- targetAgentId: ${chatAgent.id} -->\n# Recent Session Handoff\n\nPRIVATE MAIN HISTORY`);
  const opened = await service.handleAgentOpenBefore({
    agentId: chatAgent.id, workspaceId: chatAgent.workspaceId, provider: "claude", cwd: chatAgent.cwd,
    reason: "create", purpose: "interactive", title: chatAgent.title, background: false,
    labels: chatAgent.labels, metadata: chatAgent.metadata, tools: [], env: {}, mcpServers: {},
  });
  const prompt = opened.appendSystemPrompt.join("\n");
  assert.match(prompt, /Shared durable fact\./);
  assert.match(prompt, /Atlas persona/);
  assert.match(prompt, /## Personal Chat/);
  assert.doesNotMatch(prompt, /PRIVATE MAIN HISTORY/);
  assert.ok(opened.tools.some((tool) => tool.name === "send_to_bot"));

  // A completed chat turn pushes for the chat, bumps updatedAt, and is not redirected or archived.
  const before = (await rpc({ op: "listChats", id: atlas.id })).chats[0].updatedAt;
  const pushes = [];
  chatAgent.lastUsage = { contextWindowUsedTokens: 199_000, contextWindowMaxTokens: 200_000 };
  await service.handleAgentTurnAfter({
    agent: { id: chatAgent.id, background: false, metadata: chatAgent.metadata, labels: chatAgent.labels },
    turnId: "turn-chat", outcome: { kind: "completed" },
  }, mock.paseo, { async send(message) { pushes.push(message); return { status: "sent" }; } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(mock.state.sent, []);
  assert.deepEqual(mock.state.archivedAgents, []);
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0].open, { type: "agent", agentId: chatAgent.id });
  assert.equal(pushes[0].title, "Atlas");
  assert.ok((await rpc({ op: "listChats", id: atlas.id })).chats[0].updatedAt > before);
  assert.equal((await rpc({ op: "list" })).bots[0].agentId, canonicalId);

  // Workers spawned from a chat are owned by the same bot.
  await service.handleAgentOpenBefore({
    agentId: "wrk-chat", workspaceId: chatAgent.workspaceId, provider: "claude", cwd: chatAgent.cwd,
    reason: "create", purpose: "interactive", title: "Worker", background: false,
    labels: { "paseo.parent-agent-id": chatAgent.id }, metadata: {}, tools: [], env: {}, mcpServers: {},
  });
  const owners = JSON.parse(await readFile(join(dataDir, "worker-ownership.json"), "utf8"));
  assert.equal(owners["wrk-chat"].botId, atlas.id);
  assert.equal(owners["wrk-chat"].originParentAgentId, chatAgent.id);
});

test("canonical open never adopts a chat agent even if the binding points to one", async (t) => {
  const { mock, create, rpc, botsDir } = await setup(t);
  const atlas = await create("Atlas");
  const chat = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const chatAgent = mock.state.agents.find((a) => a.id === chat.agent.id);
  const file = join(botsDir, "bots.json");
  const raw = JSON.parse(await readFile(file, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.bots;
  list[0].agentId = chatAgent.id;
  list[0].workspaceId = chatAgent.workspaceId;
  await writeFile(file, JSON.stringify(raw));

  const opened = await rpc({ op: "open", id: atlas.id });
  assert.notEqual(opened.agent.id, chatAgent.id);
  assert.equal(chatAgent.archivedAt, null);
});

test("deleting a bot archives its chat agents and drops their bindings", async (t) => {
  const { mock, create, rpc, dataDir } = await setup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  const a = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  const b = await rpc({ op: "createChat", id: nova.id, chatId: CHAT_B });
  assert.deepEqual(await rpc({ op: "delete", id: atlas.id }), {});
  assert.ok(mock.state.archivedAgents.includes(a.agent.id));
  assert.ok(!mock.state.archivedAgents.includes(b.agent.id));
  const stored = JSON.parse(await readFile(join(dataDir, "chats.json"), "utf8"));
  assert.deepEqual(stored.chats.map((c) => c.chatId), [CHAT_B]);
});

test("concurrent bot deletion waits for a new chat and removes its binding", async (t) => {
  const { mock, create, rpc, dataDir } = await setup(t);
  const atlas = await create("Atlas");
  const [created, deleted] = await Promise.all([
    rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A }),
    rpc({ op: "delete", id: atlas.id }),
  ]);
  assert.deepEqual(deleted, {});
  assert.ok(mock.state.archivedAgents.includes(created.agent.id));
  const stored = JSON.parse(await readFile(join(dataDir, "chats.json"), "utf8"));
  assert.deepEqual(stored.chats, []);
  assert.ok((await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_B })).error);
});

async function geminiFixture(t) {
  const setupResult = await setup(t);
  const { mock, create, rpc, service } = setupResult;
  const bot = await create("Gemini");
  const { agent } = await rpc({ op: "open", id: bot.id });
  const main = mock.state.agents.find(a => a.id === agent.id);
  const configure = a => Object.assign(a, {
    provider: "antigravity", model: "gemini-4-hydrogen",
    lastUsage: { contextWindowUsedTokens: 200_000 },
  });
  configure(main);
  const control = { turnId: "t1", queue: { items: [] }, text: "hello", pushes: [] };
  const original = mock.paseo.agents.ref;
  mock.paseo.agents.ref = id => ({
    ...original(id),
    queue: { async list() { return control.queue; } },
    timeline: { async refetch() { return { entries: [
      { turnId: control.turnId, item: { type: "user_message", text: control.text, clientMessageId: control.messageId } },
    ] }; } },
  });
  const finish = (a = main, kind = "completed", current = service) =>
    current.handleAgentTurnAfter({ agent: a, turnId: control.turnId, outcome: { kind } }, mock.paseo,
      { async send(message) { control.pushes.push(message); } });
  return { ...setupResult, bot, main, configure, control, finish, sent: mock.state.sent };
}

test("Gemini compacts once per crossing even with concurrent hooks, stale usage and restart", async t => {
  const { finish, main, control, sent, dataDir, botsDir } = await geminiFixture(t);
  main.lastUsage = { contextWindowUsedTokens: 199999, inputTokens: 400000 };
  await finish();
  assert.equal(sent.length, 0);
  main.lastUsage.contextWindowUsedTokens++;
  await Promise.all([finish(), finish()]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, main.id);
  assert.equal(sent[0].text, "/compact");
  assert.equal(sent[0].opts.activeTurnBehavior, "queue");
  const pushes = control.pushes.length;
  control.messageId = sent[0].opts.messageId;
  control.turnId = "acp:" + control.messageId;
  control.text = "/compact";
  await finish();
  assert.equal(control.pushes.length, pushes);
  control.messageId = undefined;
  control.text = "next";
  control.turnId = "t2";
  const restarted = createBotService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });
  await finish(main, "completed", restarted);
  assert.equal(sent.length, 1);
  main.lastUsage.contextWindowUsedTokens = 42000;
  control.turnId = "t3";
  await finish();
  main.lastUsage.contextWindowUsedTokens = 297288;
  control.turnId = "t4";
  await finish();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].opts.messageId, sent[1].opts.messageId);
});

test("Gemini compacts a bot whose stored settings still enable the removed rollover", async t => {
  const { finish, sent, botsDir } = await geminiFixture(t);
  const file = join(botsDir, "bots.json");
  const stored = JSON.parse(await readFile(file, "utf8"));
  for (const bot of stored) bot.rollover = { enabled: true, lastRolledOverAt: null };
  await writeFile(file, JSON.stringify(stored));
  await finish();
  assert.deepEqual(sent.map(({ text }) => text), ["/compact"]);
});

test("Gemini skips busy, held, pending, disabled, non-Gemini and manual compact turns", async t => {
  const { finish, main, control, sent } = await geminiFixture(t);
  await finish(main, "canceled");
  for (const patch of [{ model: "claude-opus" }, { provider: "codex" }, { status: "running" },
      { pendingPermissions: [{}] }, { activeTurn: { turnId: "t2" } }, { lastUsage: {} }]) {
    const saved = { ...main };
    Object.assign(main, patch);
    await finish();
    for (const key of Object.keys(patch)) main[key] = saved[key];
  }
  control.queue = { items: [{}] };
  await finish();
  control.queue = { held: true, items: [] };
  await finish();
  control.queue = { items: [] };
  control.text = "/compact focus";
  await finish();
  control.text = "hello";
  const old = process.env.NEXUS_GEMINI_AUTO_COMPACT;
  try {
    process.env.NEXUS_GEMINI_AUTO_COMPACT = "0";
    await finish();
  } finally {
    if (old == null) delete process.env.NEXUS_GEMINI_AUTO_COMPACT;
    else process.env.NEXUS_GEMINI_AUTO_COMPACT = old;
  }
  assert.equal(sent.length, 0);
  await finish();
  assert.equal(sent.length, 1);
});

test("Gemini compaction targets each additional chat independently", async t => {
  const { finish, main, mock, bot, rpc, configure, sent } = await geminiFixture(t);
  const result = await rpc({ op: "createChat", id: bot.id, chatId: CHAT_A });
  const chat = configure(mock.state.agents.find(a => a.id === result.agent.id));
  await finish(chat);
  await finish(main);
  assert.deepEqual(sent.map(s => s.agentId), [chat.id, main.id]);
  assert.deepEqual(mock.state.archivedAgents, []);
});

test("only bot-owned Claude workers use the larger context on launch and resume", async t => {
  const { create, rpc, service } = await setup(t);
  const bot = await create("Atlas");
  const main = (await rpc({ op: "open", id: bot.id })).agent;
  const chat = (await rpc({ op: "createChat", id: bot.id, chatId: CHAT_A })).agent;
  const env = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000", KEEP: "yes" };
  const open = (id, parent, patch = {}) => service.handleAgentOpenBefore({
    agentId: id, workspaceId: "workspace", provider: "claude", cwd: "/tmp",
    reason: "create", purpose: "interactive", title: "Worker", background: false,
    labels: parent ? { "paseo.parent-agent-id": parent } : {},
    metadata: {}, env, tools: [], mcpServers: {}, ...patch,
  });
  for (const parent of [main.id, chat.id]) {
    for (const reason of ["create", "resume", "refresh"]) {
      const result = await open("worker-" + parent, parent, { reason });
      assert.deepEqual(result.env, { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "512000" });
      assert.deepEqual(result.tools, []);
      assert.equal(result.appendSystemPrompt, undefined);
    }
    const opened = await open(parent, null, { metadata: { [BOT_ID_METADATA_KEY]: bot.id } });
    assert.equal(opened.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "200000");
  }
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "200000");
  assert.equal(await open("outside", "unrelated-agent"), undefined);
  assert.equal(await open("history", main.id, { purpose: "history" }), undefined);
  assert.equal(await open("other", main.id, { provider: "antigravity" }), undefined);
});

test("Codex worker launch preserves argv and scopes both window overrides to owned workers", async t => {
  const { create, rpc, service } = await setup(t);
  const bot = await create("Astra");
  const main = (await rpc({ op: "open", id: bot.id })).agent;
  const chat = (await rpc({ op: "createChat", id: bot.id, chatId: CHAT_A })).agent;
  const open = (id, parent, patch = {}) => service.handleAgentOpenBefore({
    agentId: id, workspaceId: "workspace", provider: "codex", cwd: "/tmp",
    reason: "create", purpose: "interactive", title: "Worker", background: false,
    labels: parent ? { "paseo.parent-agent-id": parent } : {},
    metadata: {}, env: { KEEP: "yes" }, tools: [], mcpServers: {}, ...patch,
  });
  let checkedWrap;
  for (const parent of [main.id, chat.id]) {
    for (const reason of ["create", "resume", "refresh"]) {
      const launch = await open("worker-" + parent, parent, { reason });
      assert.deepEqual(launch.env, { KEEP: "yes" });
      assert.deepEqual(launch.tools, []);
      if (checkedWrap) {
        assert.deepEqual(launch.wrap, checkedWrap);
        continue;
      }
      checkedWrap = launch.wrap;
      const [executable, ...prefix] = launch.wrap;
      const args = ["app-server", "--enable", "goals", "spaces and $HOME", "a;b"];
      const actual = execFileSync(executable, [...prefix, process.execPath, "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args], { encoding: "utf8" });
      assert.deepEqual(JSON.parse(actual), [...args, "-c", "model_context_window=640000",
        "-c", "model_auto_compact_token_limit=512000"]);
    }
    const opened = await open(parent, null, { metadata: { [BOT_ID_METADATA_KEY]: bot.id } });
    assert.equal(opened.wrap, undefined);
  }
  assert.equal(await open("outside", "unrelated-agent"), undefined);
  assert.equal(await open("history", main.id, { purpose: "history" }), undefined);
  assert.equal(await open("protected", main.id, { wrap: ["/existing/launcher"] }), undefined);
});
