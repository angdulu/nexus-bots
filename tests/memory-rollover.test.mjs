import { extractCompletedTurnsFromTimeline } from "../shared/rollover-turns.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotStore } from "../server/store.ts";
import { createWorkerOwnershipStore } from "../server/worker-ownership.ts";
import { createRolloverStore, ROLLOVER_STATE_TTL_MS } from "../server/rollover-store.ts";
import { createBotService } from "../index.server.ts";
import {
  HANDOFF_MAX_BYTES,
  MEMORY_HARD_CAP_BYTES,
  formatHandoffDocument,
  parseHandoffDocument,
  truncateMemoryContent,
} from "../server/memory.ts";
import {
  RECENT_CHILD_ACTIVITY_MS,
  ROLLOVER_CARD_MAX_BYTES,
  ROLLOVER_RESUME_PREFIX,
  ROLLOVER_WRAPUP_PREFIX,
  buildRolloverCardData,
  buildWrapUpPrompt,
  computeRolloverHardCeiling,
  computeRolloverThreshold,
  evaluateRolloverUsage,
  isContextOverflowError,
  isQuotaOrAuthError,
} from "../server/rollover.ts";
import {
  BOT_ID_LABEL_KEY,
  BOT_HOST_METADATA_KEY,
  BOT_ID_METADATA_KEY,
  ROLLOVER_TIMELINE_KIND,
  ROLLOVER_TIMELINE_VERSION,
  botRpc,
  rolloverTimelineDataSchema,
} from "../shared/bots.ts";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRollover(service, botId, started) {
  const deadline = Date.now() + 2_000;
  while ((!started() || service.rolloverState.isRollingOver(botId)) && Date.now() < deadline) {
    await delay(10);
  }
  assert.ok(started() && !service.rolloverState.isRollingOver(botId), "rollover settled");
}

function createRolloverMockPaseo({
  workspaces = [],
  agents = [],
  timelines = {},
  queues = {},
  runBehavior,
  onAgentCreate,
  onReload,
  onSend,
  modelsByProvider,
  withdrawLegacyQueue = false,
} = {}) {
  let wsSeq = 0;
  let agtSeq = 0;
  const state = {
    workspaces: workspaces.map((w) => structuredClone(w)),
    agents: agents.map((a) => structuredClone(a)),
    timelines: Object.fromEntries(Object.entries(timelines).map(([k, v]) => [k, structuredClone(v)])),
    queues: Object.fromEntries(Object.entries(queues).map(([k, v]) => [k, structuredClone(v)])),
    listAgentsCalls: [],
    createdAgents: [],
    archivedAgents: [],
    detachedAgents: [],
    runCalls: [],
    sendCalls: [],
    reloadCalls: [],
    appendedTimeline: [],
  };

  const providers = {
    async listAvailable() {
      return {
        providers: [
          { provider: "claude", available: true },
          { provider: "antigravity", available: true },
        ],
      };
    },
    async listModels(provider) {
      if (modelsByProvider?.[provider]) {
        return { models: structuredClone(modelsByProvider[provider]) };
      }
      if (provider === "claude") {
        return {
          models: [
            { id: "claude-opus-5-5", label: "Claude Opus", isDefault: true, contextWindowMaxTokens: 1_000_000 },
            { id: "claude-sonnet-5-5", label: "Claude Sonnet", contextWindowMaxTokens: 200_000 },
          ],
        };
      }
      return {
        models: [
          { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, contextWindowMaxTokens: 1_048_576 },
        ],
      };
    },
    async listModes(provider) {
      return {
        modes: provider === "claude"
          ? [{ id: "bypassPermissions", label: "Bypass" }]
          : [{ id: "full-access", label: "Full access" }],
      };
    },
  };

  function makeWorkspaceHandle(ws) {
    return {
      id: ws.id,
      async refresh() {
        const cur = state.workspaces.find((w) => w.id === ws.id);
        return cur ? structuredClone(cur) : null;
      },
      async archive() {
        const cur = state.workspaces.find((w) => w.id === ws.id);
        if (cur) cur.archivingAt = new Date().toISOString();
        return { archivedAt: cur?.archivingAt ?? null };
      },
      agents: {
        async create(opts) {
          agtSeq += 1;
          const [provider, model] = String(opts.config.provider).split("/");
          const id = opts.agentId || `agt_native_${agtSeq}`;
          const created = {
            id,
            workspaceId: ws.id,
            cwd: ws.workspaceDirectory,
            title: opts.title ?? null,
            provider,
            model: model ?? null,
            thinkingOptionId: opts.config.thinkingOptionId ?? null,
            currentModeId: opts.config.modeId ?? null,
            status: "idle",
            background: Boolean(opts.background),
            archivedAt: null,
            pendingPermissions: [],
            backgroundWork: { count: 0, runningCount: 0 },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            metadata: structuredClone(opts.metadata ?? {}),
            labels: structuredClone(opts.labels ?? {}),
          };
          state.agents.push(created);
          state.createdAgents.push({ workspaceId: ws.id, opts: structuredClone(opts), agent: structuredClone(created) });
          if (onAgentCreate) {
            await onAgentCreate(created, opts);
          }
          return { id: created.id };
        },
      },
    };
  }

  function makeAgentHandle(id) {
    return {
      id,
      async refresh() {
        const cur = state.agents.find((a) => a.id === id);
        return cur ? { agent: structuredClone(cur), project: null } : null;
      },
      async archive() {
        const cur = state.agents.find((a) => a.id === id);
        if (cur) cur.archivedAt = new Date().toISOString();
        state.archivedAgents.push(id);
        return { archivedAt: cur?.archivedAt ?? null };
      },
      async detach() {
        const cur = state.agents.find((a) => a.id === id);
        if (cur) {
          cur.parentAgentId = null;
          delete cur.labels?.["paseo.parent-agent-id"];
        }
        state.detachedAgents.push(id);
      },
      async reload() {
        state.reloadCalls.push(id);
        const cur = state.agents.find((a) => a.id === id);
        if (cur) cur.archivedAt = null;
        await onReload?.(cur);
        return cur ? { agent: structuredClone(cur), project: null } : null;
      },
      async send(prompt, opts) {
        const request = { agentId: id, prompt, opts: structuredClone(opts) };
        if (onSend) return onSend(request, state);
        state.sendCalls.push(request);
      },
      async run(prompt, opts) {
        state.runCalls.push({ agentId: id, prompt, opts: structuredClone(opts) });
        if (runBehavior) {
          return runBehavior({ agentId: id, prompt, opts, state });
        }
        const cur = state.agents.find((a) => a.id === id);
        return {
          status: "idle",
          final: cur ? structuredClone(cur) : null,
          error: null,
          lastMessage: "Saved active thread to bot memory.",
        };
      },
      queue: {
        async list() {
          return { items: structuredClone(state.queues[id] ?? []) };
        },
        ...(withdrawLegacyQueue ? {
          async withdraw(messageId) {
            const queue = state.queues[id] ?? [];
            const index = queue.findIndex((item) => item.id === messageId);
            if (index < 0) return { withdrawn: false };
            return { withdrawn: true, item: queue.splice(index, 1)[0] };
          },
        } : {}),
      },
      timeline: {
        async refetch(opts) {
          return { entries: structuredClone(state.timelines[id] ?? []), opts };
        },
        async append(item) {
          state.appendedTimeline.push({ agentId: id, item: structuredClone(item) });
          return { seq: state.appendedTimeline.length, epoch: "e1" };
        },
      },
    };
  }

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_test" }, hosts: [] };
      },
    },
    providers,
    workspaces: {
      async list(opts = {}) {
        const includeBackground = Boolean(opts.includeBackground);
        const entries = state.workspaces
          .filter((w) => includeBackground || !w.background)
          .map((w) => structuredClone(w));
        return { entries, pageInfo: { nextCursor: null } };
      },
      async create(opts) {
        wsSeq += 1;
        const created = {
          id: `wks_native_${wsSeq}`,
          workspaceDirectory: opts.source.path,
          title: opts.title ?? null,
          background: Boolean(opts.background),
          archivingAt: null,
          pinnedAt: null,
          metadata: structuredClone(opts.metadata ?? {}),
        };
        state.workspaces.push(created);
        return makeWorkspaceHandle(created);
      },
      ref(id) {
        const cur = state.workspaces.find((w) => w.id === id);
        return makeWorkspaceHandle(cur ?? { id, workspaceDirectory: "", metadata: {} });
      },
    },
    agents: {
      async list(opts = {}) {
        state.listAgentsCalls.push(structuredClone(opts));
        const includeBackground = Boolean(opts.includeBackground);
        const entries = state.agents
          .filter((a) => includeBackground || !a.background)
          .map((agent) => ({ agent: structuredClone(agent) }));
        return { entries, pageInfo: { nextCursor: null } };
      },
      ref(id) {
        return makeAgentHandle(id);
      },
    },
  };

  return { paseo, state };
}

test("manual rollover is disabled at the public RPC boundary while ordinary chat still opens", () => {
  const id = "12345678-1234-1234-1234-123456789012";
  assert.equal(botRpc.input.safeParse({ op: "open", id }).success, true);
  for (const target of [{ id }, { agentId: "agent-1" }]) {
    assert.equal(botRpc.input.safeParse({ op: "newSession", ...target, wrapUp: true }).success, false);
  }
});

test("threshold math: 78% for <=200K windows and min(80%, 200K) for larger windows", () => {
  assert.equal(computeRolloverThreshold(128_000), 99_840);
  assert.equal(computeRolloverThreshold(200_000), 156_000);
  assert.equal(computeRolloverThreshold(256_000), 200_000);
  assert.equal(computeRolloverThreshold(1_000_000), 200_000);
  assert.equal(computeRolloverThreshold(1_048_576), 200_000);
  assert.equal(computeRolloverThreshold(0), null);
  assert.equal(computeRolloverThreshold(Number.NaN), null);

  // 200K boundary
  assert.equal(evaluateRolloverUsage(155_999, 200_000).shouldRollover, false);
  assert.equal(evaluateRolloverUsage(156_000, 200_000).shouldRollover, true);

  // 1M boundary (200K cap triggers well before 80%)
  assert.equal(evaluateRolloverUsage(199_999, 1_000_000).shouldRollover, false);
  assert.equal(evaluateRolloverUsage(200_000, 1_000_000).shouldRollover, true);
  assert.equal(evaluateRolloverUsage(200_000, 1_048_576).shouldRollover, true);

  // Missing usage never triggers
  assert.equal(evaluateRolloverUsage(undefined, 200_000).shouldRollover, false);
  assert.equal(evaluateRolloverUsage(160_000, undefined).shouldRollover, false);
  assert.equal(evaluateRolloverUsage(0, 200_000).shouldRollover, false);

  // Error classifiers
  assert.equal(isContextOverflowError("prompt is too long: 205000 tokens"), true);
  assert.equal(isContextOverflowError("context_length_exceeded"), true);
  assert.equal(isQuotaOrAuthError("429 Too Many Requests: quota exhausted"), true);
  assert.equal(isQuotaOrAuthError("401 Unauthorized: token expired"), true);
  assert.equal(isQuotaOrAuthError("prompt is too long"), false);
});

test("memory cap truncation: strictly <=12 KiB, line-boundary safe, UTF-8 multi-byte safe with warning", () => {
  const shortMem = "# Memory\n- Working on Phase P3\n";
  const shortRes = truncateMemoryContent(shortMem);
  assert.equal(shortRes.truncated, false);
  assert.equal(shortRes.text, shortMem.trim());

  // Build >16 KiB Korean + emoji text so multi-byte boundaries are stress-tested
  const line = "- 진행 중: 한국어 테스트 메모리 항목 🚀 계속 확인 필요\n";
  const huge = "# Bot Memory\n" + line.repeat(300);
  assert.ok(Buffer.byteLength(huge, "utf8") > MEMORY_HARD_CAP_BYTES);

  const cut = truncateMemoryContent(huge, MEMORY_HARD_CAP_BYTES);
  assert.equal(cut.truncated, true);
  assert.ok(Buffer.byteLength(cut.text, "utf8") <= MEMORY_HARD_CAP_BYTES);
  assert.equal(cut.includedBytes, Buffer.byteLength(cut.text, "utf8"));
  assert.match(cut.text, /Truncated at 12 KiB hard cap/);
  // Valid UTF-8 roundtrip with zero replacement characters
  assert.equal(cut.text.includes("\uFFFD"), false);
  assert.equal(Buffer.from(cut.text, "utf8").toString("utf8"), cut.text);
});

test("handoff formatting: targetAgentId header, <=4 newest turns, <=6 KiB cap, excludes system:rollover:*", () => {
  const rawEntries = [
    { seqStart: 1, turnId: "t1", item: { type: "user_message", text: "Turn 1 user" } },
    { seqStart: 2, turnId: "t1", item: { type: "assistant_message", text: "Turn 1 reply" } },
    { seqStart: 3, turnId: "t2", item: { type: "user_message", text: "Turn 2 user" } },
    { seqStart: 4, turnId: "t2", item: { type: "assistant_message", text: "Turn 2 reply" } },
    { seqStart: 5, turnId: "t3", item: { type: "user_message", text: "Turn 3 user" } },
    { seqStart: 6, turnId: "t3", item: { type: "assistant_message", text: "Turn 3 reply" } },
    { seqStart: 7, turnId: "t4", item: { type: "user_message", text: "Turn 4 user" } },
    { seqStart: 8, turnId: "t4", item: { type: "assistant_message", text: "Turn 4 reply" } },
    { seqStart: 9, turnId: "t5", item: { type: "user_message", text: "Turn 5 user" } },
    { seqStart: 10, turnId: "t5", item: { type: "assistant_message", text: "Turn 5 reply" } },
    {
      seqStart: 11,
      turnId: "t6",
      item: { type: "user_message", text: "Wrap up now", clientMessageId: `${ROLLOVER_WRAPUP_PREFIX}abc` },
    },
    { seqStart: 12, turnId: "t6", item: { type: "assistant_message", text: "Saved memory." } },
    // Incomplete turn without assistant reply must be excluded
    { seqStart: 13, turnId: "t7", item: { type: "user_message", text: "Unanswered prompt" } },
  ];

  const turns = extractCompletedTurnsFromTimeline(rawEntries, 4);
  assert.equal(turns.length, 4);
  assert.equal(turns[0].user, "Turn 2 user");
  assert.equal(turns[3].user, "Turn 5 user");
  assert.equal(turns.some((t) => t.user.includes("Wrap up")), false);

  const formatted = formatHandoffDocument({
    targetAgentId: "agt_new_123",
    previousAgentId: "agt_old_123",
    rolledOverAt: "2026-12-07T18:00:00.000Z",
    turns,
  });
  assert.equal(formatted.includedTurns, 4);
  assert.ok(Buffer.byteLength(formatted.content, "utf8") <= HANDOFF_MAX_BYTES);
  const parsed = parseHandoffDocument(formatted.content);
  assert.equal(parsed.targetAgentId, "agt_new_123");
  assert.match(parsed.body, /Turn 5 reply/);

  // Oversized turns are capped strictly at 6 KiB while preserving the newest turn
  const hugeTurns = [
    { user: "Old " + "가".repeat(3000), assistant: "Old reply " + "나".repeat(3000) },
    { user: "Newest question", assistant: "Newest answer " + "다".repeat(200) },
  ];
  const capped = formatHandoffDocument({
    targetAgentId: "agt_cap",
    previousAgentId: "agt_old",
    rolledOverAt: "2026-12-07T18:00:00.000Z",
    turns: hugeTurns,
  });
  assert.ok(Buffer.byteLength(capped.content, "utf8") <= HANDOFF_MAX_BYTES);
  assert.match(capped.content, /Newest answer/);
  assert.equal(capped.content.includes("\uFFFD"), false);
});

test("scoping: agent.open.before injects ONLY into native bots, never legacy linked chats, workspace agents, subagents, or background jobs", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-cwd-")));
  const { paseo } = createRolloverMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });

  try {
    const legacyBot = (await service.handleRpc({
      op: "create",
      profile: { name: "Opus", cwd: cwdDir },
    }, paseo)).bot;
    const nativeBot = (await service.handleRpc({
      op: "create",
      profile: {
        name: "Atlas",
        cwd: cwdDir,
        rolePrompt: "Act as a concise research partner.",
      },
    }, paseo)).bot;

    await writeFile(join(botsDir, "memory", `${nativeBot.slug}.md`), "## Role & Tone\nBrief.\n\n## Active Threads\n- Finish P3\n", "utf8");
    await writeFile(
      join(botsDir, "handoffs", `${nativeBot.slug}.md`),
      "<!-- targetAgentId: agt_target_only -->\n### Turn 1\n**User:** Hi\n\n**Assistant:** Hello!\n",
      "utf8",
    );

    // 1. Plain workspace agent -> undefined
    assert.equal(await service.handleAgentOpenBefore({
      agentId: "agt_plain",
      workspaceId: "wks_plain",
      provider: "claude",
      cwd: cwdDir,
      reason: "create",
      purpose: "interactive",
      title: "Plain",
      background: false,
      labels: {},
      metadata: {},
      tools: [],
      env: {},
      mcpServers: {},
    }), undefined);

    // A former linked chat still has historical labels even if it has a bot ID.
    assert.equal(await service.handleAgentOpenBefore({
      agentId: "agt_opus_discord",
      workspaceId: "wks_claude",
      provider: "claude",
      cwd: cwdDir,
      reason: "resume",
      purpose: "interactive",
      title: "Opus",
      background: false,
      labels: { "discord-channel": "111", [BOT_ID_LABEL_KEY]: legacyBot.id },
      metadata: { [BOT_ID_METADATA_KEY]: legacyBot.id },
      tools: [],
      env: {},
      mcpServers: {},
    }), undefined);

    // 3. Subagent spawned by native bot -> undefined (has paseo.parent-agent-id)
    assert.equal(await service.handleAgentOpenBefore({
      agentId: "agt_child",
      workspaceId: "wks_bg",
      provider: "antigravity",
      cwd: cwdDir,
      reason: "create",
      purpose: "interactive",
      title: "Worker",
      background: false,
      labels: {
        "paseo.parent-agent-id": "agt_target_only",
        [BOT_ID_LABEL_KEY]: nativeBot.id,
      },
      metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id },
      tools: [],
      env: {},
      mcpServers: {},
    }), undefined);

    // 4. Background / nexus-job / history-purpose agents -> undefined
    assert.equal(await service.handleAgentOpenBefore({
      agentId: "agt_bg",
      workspaceId: "wks_bg",
      provider: "claude",
      cwd: cwdDir,
      reason: "create",
      purpose: "interactive",
      title: "Job",
      background: true,
      labels: { "nexus-job": "nightly", [BOT_ID_LABEL_KEY]: nativeBot.id },
      metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id },
      tools: [],
      env: {},
      mcpServers: {},
    }), undefined);

    assert.equal(await service.handleAgentOpenBefore({
      agentId: "agt_target_only",
      workspaceId: "wks_bg",
      provider: "claude",
      cwd: cwdDir,
      reason: "resume",
      purpose: "history",
      title: "Atlas",
      background: false,
      labels: { [BOT_ID_LABEL_KEY]: nativeBot.id },
      metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id },
      tools: [],
      env: {},
      mcpServers: {},
    }), undefined);

    // 5. Native bot with NON-matching agentId gets memory + rolePrompt, but NOT the other agent's handoff
    const openOther = await service.handleAgentOpenBefore({
      agentId: "agt_other_native",
      workspaceId: "wks_bg",
      provider: "antigravity",
      cwd: cwdDir,
      reason: "resume",
      purpose: "interactive",
      title: "Atlas",
      background: false,
      labels: { source: "paseo-bots", bot: nativeBot.slug, [BOT_ID_LABEL_KEY]: nativeBot.id },
      metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id },
      appendSystemPrompt: ["Existing prompt"],
      tools: [],
      env: {},
      mcpServers: {},
    });
    assert.ok(openOther);
    assert.equal(openOther.appendSystemPrompt.length, 2);
    assert.equal(openOther.appendSystemPrompt[0], "Existing prompt");
    assert.match(openOther.appendSystemPrompt[1], /Act as a concise research partner/);
    assert.match(openOther.appendSystemPrompt[1], /Finish P3/);
    assert.doesNotMatch(openOther.appendSystemPrompt[1], /Recent Session Handoff/);

    // 6. Native bot with MATCHING targetAgentId gets memory + handoff
    const openTarget = await service.handleAgentOpenBefore({
      agentId: "agt_target_only",
      workspaceId: "wks_bg",
      provider: "claude",
      cwd: cwdDir,
      reason: "create",
      purpose: "interactive",
      title: "Atlas",
      background: false,
      labels: { source: "paseo-bots", bot: nativeBot.slug, [BOT_ID_LABEL_KEY]: nativeBot.id },
      metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id },
      tools: [],
      env: {},
      mcpServers: {},
    });
    assert.ok(openTarget);
    const tool = openTarget.tools.find((tool) => tool.name === "decision_inbox");
    assert.equal(tool.name, "decision_inbox");
    assert.ok(tool.description.includes(nativeBot.id));
    const input = { op: "post", botId: nativeBot.id, title: "Decision fixture", body: "What should happen next?", status: "blocked" };
    const agent = { metadata: { [BOT_ID_METADATA_KEY]: nativeBot.id }, background: false, parentAgentId: null };
    assert.equal((await tool.execute(input, { agent })).isError, undefined);
    assert.equal((await tool.execute(input, { agent: { ...agent, parentAgentId: "worker-parent" } })).isError, true);
    const inbox = await service.handleDecisions({ op: "list" }, {});
    assert.equal(inbox.cards[0].title, input.title);

    assert.match(openTarget.appendSystemPrompt[0], /Finish P3/);
    assert.match(openTarget.appendSystemPrompt[0], /Recent Session Handoff/);
    assert.match(openTarget.appendSystemPrompt[0], /\*\*Assistant:\*\* Hello!/);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("automatic rollover: debounces, runs wrap-up, writes target-scoped handoff before create, injects on create, appends dividers, updates bots.json, archives old agent", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-auto-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-auto-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-auto-cwd-")));

  let injectedOnNewCreate = null;
  let service;
  const { paseo, state } = createRolloverMockPaseo({
    async onAgentCreate(created) {
      // Simulate Paseo firing agent.open.before during workspace.agents.create
      if (service && state.createdAgents.length >= 2) {
        injectedOnNewCreate = await service.handleAgentOpenBefore({
          agentId: created.id,
          workspaceId: created.workspaceId,
          provider: created.provider,
          cwd: created.cwd,
          reason: "create",
          purpose: "interactive",
          title: created.title,
          background: false,
          labels: created.labels,
          metadata: created.metadata,
          tools: [],
          env: {},
          mcpServers: {},
        });
      }
    },
    async runBehavior({ agentId, prompt, opts, state: mockState }) {
      // Simulate the bot updating its memory file during wrap-up AND firing agent.turn.after (re-entry guard test)
      const memPath = join(botsDir, "memory", "atlas.md");
      await writeFile(memPath, "## Active Threads\n- Wrap-up saved cleanly\n", "utf8");
      assert.match(opts.messageId, /^system:rollover:wrapup:/);
      assert.equal(opts.activeTurnBehavior, "queue");
      assert.match(prompt, /atlas\.md/);

      // Re-entrant agent.turn.after while rollingOver must be ignored
      await service.handleAgentTurnAfter({
        agent: { id: agentId, workspaceId: "wks_native_1", parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Atlas", background: false, metadata: {} },
        turnId: "turn_wrapup",
        outcome: { kind: "completed" },
      }, paseo);

      const cur = mockState.agents.find((a) => a.id === agentId);
      return { status: "idle", final: structuredClone(cur), error: null, lastMessage: "Saved P3 status to atlas.md." };
    },
  });

  service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    rollover: { debounceMs: 30, cooldownMs: 60_000 },
  });

  let changeEvents = 0;
  service.subscribe(async () => { changeEvents += 1; });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { rollover: { enabled: true }, name: "Atlas", cwd: cwdDir, agentConfig: { provider: "claude", model: "claude-opus-5-5" } },
    }, paseo)).bot;
    const opened = await service.handleRpc({ op: "open", id: bot.id }, paseo);
    const oldAgentId = opened.agent.id;

    // Seed old agent with 205K / 1M usage (above 200K threshold) + 5 completed turns + a synthetic rollover turn
    const oldAgent = state.agents.find((a) => a.id === oldAgentId);
    oldAgent.lastUsage = { contextWindowUsedTokens: 205_000, contextWindowMaxTokens: 1_000_000 };
    state.timelines[oldAgentId] = [
      { seqStart: 1, turnId: "t1", item: { type: "user_message", text: "Q1" } },
      { seqStart: 2, turnId: "t1", item: { type: "assistant_message", text: "A1" } },
      { seqStart: 3, turnId: "t2", item: { type: "user_message", text: "Q2" } },
      { seqStart: 4, turnId: "t2", item: { type: "assistant_message", text: "A2" } },
      { seqStart: 5, turnId: "t3", item: { type: "user_message", text: "Q3" } },
      { seqStart: 6, turnId: "t3", item: { type: "assistant_message", text: "A3" } },
      { seqStart: 7, turnId: "t4", item: { type: "user_message", text: "Q4" } },
      { seqStart: 8, turnId: "t4", item: { type: "assistant_message", text: "A4" } },
      { seqStart: 9, turnId: "t5", item: { type: "user_message", text: "Q5" } },
      { seqStart: 10, turnId: "t5", item: { type: "assistant_message", text: "A5" } },
      { seqStart: 11, turnId: "tw", item: { type: "user_message", text: "wrap", clientMessageId: `${ROLLOVER_WRAPUP_PREFIX}1` } },
      { seqStart: 12, turnId: "tw", item: { type: "assistant_message", text: "Saved" } },
    ];

    const turnEvent = {
      agent: { id: oldAgentId, workspaceId: oldAgent.workspaceId, parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Atlas", background: false, metadata: {} },
      turnId: "t5",
      outcome: { kind: "completed" },
    };

    // Fire two rapid turn.after events -> debounce coalesces into ONE rollover
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(10);
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await waitForRollover(service, bot.id, () => state.archivedAgents.includes(oldAgentId));

    // Exactly one wrap-up run, one new agent created, old agent archived
    assert.equal(state.runCalls.length, 1);
    assert.equal(state.createdAgents.length, 2);
    const newAgentId = state.createdAgents[1].agent.id;
    assert.notEqual(newAgentId, oldAgentId);
    assert.equal(state.createdAgents[1].opts.agentId, newAgentId);
    assert.deepEqual(state.archivedAgents, [oldAgentId]);

    // Handoff was written BEFORE create and injected during agent.open.before
    assert.ok(injectedOnNewCreate);
    const injectedPrompt = injectedOnNewCreate.appendSystemPrompt[0];
    assert.match(injectedPrompt, /Wrap-up saved cleanly/);
    assert.match(injectedPrompt, /Recent Session Handoff/);
    assert.match(injectedPrompt, /Q2/);
    assert.match(injectedPrompt, /A5/);
    assert.doesNotMatch(injectedPrompt, /\*\*User:\*\* Q1/);
    assert.doesNotMatch(injectedPrompt, /clientMessageId/);

    // Handoff file on disk carries targetAgentId === newAgentId
    const handoffDisk = await readFile(join(botsDir, "handoffs", "atlas.md"), "utf8");
    assert.equal(parseHandoffDocument(handoffDisk).targetAgentId, newAgentId);

    // Timeline dividers appended on BOTH new (continued) and old (archived), valid against Zod schema
    assert.equal(state.appendedTimeline.length, 2);
    const continued = state.appendedTimeline.find((e) => e.agentId === newAgentId);
    const archived = state.appendedTimeline.find((e) => e.agentId === oldAgentId);
    assert.ok(continued && archived);
    assert.equal(continued.item.kind, ROLLOVER_TIMELINE_KIND);
    assert.equal(continued.item.version, ROLLOVER_TIMELINE_VERSION);
    const card = rolloverTimelineDataSchema.parse(continued.item.data);
    assert.equal(card.direction, "continued");
    assert.equal(card.previousAgentId, oldAgentId);
    assert.equal(card.handoffTurns, 4);
    assert.deepEqual(card.turns, [2, 3, 4, 5].map((n) => ({ user: `Q${n}`, assistant: `A${n}` })));
    const notice = rolloverTimelineDataSchema.parse(archived.item.data);
    assert.equal(archived.item.type, "plugin");
    assert.equal(archived.item.id, "system:rollover:archived");
    assert.equal(notice.direction, "archived");
    assert.equal(notice.nextAgentId, newAgentId);
    assert.equal(notice.turns, undefined);

    // bots.json updated with newAgentId & lastRolledOverAt
    const listed = (await service.handleRpc({ op: "list" }, paseo)).bots;
    const updatedBot = listed.find((b) => b.id === bot.id);
    assert.equal(updatedBot.agentId, newAgentId);
    assert.ok(updatedBot.rollover.lastRolledOverAt);
    assert.ok(changeEvents >= 2);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("rollover guards: defers for busy, queued, permission, and live or recently completed children for 30 minutes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-guard-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-guard-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-guard-cwd-")));

  const { paseo, state } = createRolloverMockPaseo();
  let now = Date.parse("2026-12-08T04:00:00Z");
  const service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    rollover: { debounceMs: 20, now: () => now },
  });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { rollover: { enabled: true }, name: "Atlas", cwd: cwdDir },
    }, paseo)).bot;
    const oldAgentId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    const oldAgent = state.agents.find((a) => a.id === oldAgentId);
    // Test missing contextWindowMaxTokens fallback via providers.listModels (claude-opus-5-5 = 1M -> 200K threshold)
    oldAgent.lastUsage = { contextWindowUsedTokens: 205_000 };

    const turnEvent = {
      agent: { id: oldAgentId, workspaceId: oldAgent.workspaceId, parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Atlas", background: false, metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    };

    // 1. Running status -> skipped & deferred
    oldAgent.status = "running";
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);
    assert.equal(service.rolloverState.isDeferred(bot.id), true);

    // 2. Queued message -> skipped
    oldAgent.status = "idle";
    state.queues[oldAgentId] = [{ messageId: "m1", text: "Wait!" }];
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);

    // 3. Pending permission -> skipped
    state.queues[oldAgentId] = [];
    oldAgent.pendingPermissions = [{ id: "perm_1" }];
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);

    // 4. Live child subagent inside background workspace -> skipped (and agents.list MUST pass includeBackground: true)
    oldAgent.pendingPermissions = [];
    state.agents.push({
      id: "agt_sub_1",
      workspaceId: oldAgent.workspaceId,
      parentAgentId: oldAgentId,
      status: "running",
      background: false,
      archivedAt: null,
      labels: { "paseo.parent-agent-id": oldAgentId },
      metadata: {},
    });
    state.listAgentsCalls.length = 0;
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);
    assert.ok(state.listAgentsCalls.some((c) => c.includeBackground === true));

    // Label-only children count too. The grace period is measured from last activity.
    const child = state.agents.find((a) => a.id === "agt_sub_1");
    child.parentAgentId = null;
    child.status = "idle";
    child.updatedAt = new Date(now).toISOString();
    now += RECENT_CHILD_ACTIVITY_MS - 1;
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);

    // An archived child and an unrelated recent agent do not prolong deferral.
    state.agents.push({ ...child, id: "archived-child", updatedAt: new Date(now).toISOString(), archivedAt: child.updatedAt });
    state.agents.push({ ...child, id: "unrelated", updatedAt: new Date(now).toISOString(), labels: {} });
    now += 1;
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(80);
    assert.equal(state.runCalls.length, 1);
    assert.deepEqual(state.archivedAgents, [oldAgentId]);
    assert.equal(service.rolloverState.isDeferred(bot.id), false);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("rollover error handling: quota error aborts without archiving & sets cooldown; context overflow recovers via handoff", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-err-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-err-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-err-cwd-")));

  let mode = "quota";
  const { paseo, state } = createRolloverMockPaseo({
    async runBehavior() {
      if (mode === "quota") {
        return { status: "error", final: null, error: "429 Too Many Requests: quota exceeded", lastMessage: null };
      }
      return { status: "error", final: null, error: "prompt is too long: exceeds maximum context length", lastMessage: null };
    },
  });

  let fakeNow = 1_700_000_000_000;
  const service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    now: () => fakeNow,
    rollover: { debounceMs: 20, cooldownMs: 30 * 60 * 1000 },
  });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { rollover: { enabled: true }, name: "Atlas", cwd: cwdDir },
    }, paseo)).bot;
    const oldAgentId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    const oldAgent = state.agents.find((a) => a.id === oldAgentId);
    oldAgent.lastUsage = { contextWindowUsedTokens: 160_000, contextWindowMaxTokens: 200_000 };
    state.timelines[oldAgentId] = [
      { seqStart: 1, turnId: "t1", item: { type: "user_message", text: "Keep this context" } },
      { seqStart: 2, turnId: "t1", item: { type: "assistant_message", text: "Got it!" } },
    ];

    const turnEvent = {
      agent: { id: oldAgentId, workspaceId: oldAgent.workspaceId, parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Atlas", background: false, metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    };

    // 1. Quota error -> aborts, keeps old agent unarchived, sets 30m cooldown
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(80);
    assert.equal(state.runCalls.length, 1);
    assert.equal(state.archivedAgents.length, 0);
    assert.equal(state.createdAgents.length, 1);
    assert.equal(service.rolloverState.isInCooldown(bot.id), true);

    // Subsequent auto turn during cooldown does not retry
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 1);

    // Manual rollover returns ROLLOVER_QUOTA_ERROR without archiving
    const manualQuota = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
    assert.equal(manualQuota.error, "ROLLOVER_QUOTA_ERROR");
    assert.equal(state.archivedAgents.length, 0);

    // 2. Context overflow during wrap-up -> skips wrap-up & completes rollover with handoff so bot unsticks itself
    mode = "overflow";
    fakeNow += 31 * 60 * 1000; // expire cooldown
    const manualOverflow = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
    assert.equal(manualOverflow.error, undefined);
    assert.ok(manualOverflow.agent?.id);
    assert.notEqual(manualOverflow.agent.id, oldAgentId);
    assert.deepEqual(state.archivedAgents, [oldAgentId]);

    const handoffDisk = await readFile(join(botsDir, "handoffs", "atlas.md"), "utf8");
    assert.equal(parseHandoffDocument(handoffDisk).targetAgentId, manualOverflow.agent.id);
    assert.match(handoffDisk, /Keep this context/);
    const divider = state.appendedTimeline.find((e) => e.agentId === manualOverflow.agent.id);
    assert.equal(divider.item.data.reason, "overflow");
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("bot sends wait for rollover and keep their receipt across later rolls and plugin restarts", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-send-gate-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botsDir = join(root, "bots");
  const options = { botsDir, legacyPetsFile: null };
  const dataDir = join(root, "plugin");
  const cwd = join(root, "workspace");
  await Promise.all([mkdir(cwd), mkdir(dataDir)]);
  let enterWrap, finishWrap;
  const wrapping = new Promise((resolve) => { enterWrap = resolve; });
  const release = new Promise((resolve) => { finishWrap = resolve; });
  const { paseo, state } = createRolloverMockPaseo({
    withdrawLegacyQueue: true,
    onAgentCreate() {
      if (state.createdAgents.length !== 2) return;
      const old = state.createdAgents[0].agent.id;
      state.queues[old] = [{
        id: "legacy-message", state: "queued", text: "Legacy prompt",
        sender: { kind: "user" },
      }];
    },
    async runBehavior({ agentId, state }) {
      enterWrap();
      await release;
      return { status: "idle", final: state.agents.find((agent) => agent.id === agentId) };
    },
  });
  const service = createBotService(Promise.resolve(dataDir), options);
  t.after(() => service.dispose());
  const { bot } = await service.handleRpc({ op: "create", profile: { name: "Fixture", cwd } }, paseo);
  const { agent: first } = await service.handleRpc({ op: "open", id: bot.id }, paseo);

  const rollover = service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
  await wrapping;
  const input = { id: bot.id, messageId: "899235ed-70ad-46cf-907e-ee2dbbebd5f6", text: "During rollover" };
  const sending = service.sendToBot(input, paseo);
  const retry = service.sendToBot(input, paseo);
  await delay(30);
  assert.equal(state.sendCalls.length, 0);
  finishWrap();
  const { agent: second } = await rollover;
  assert.notEqual(first.id, second.id);
  const receipt = { accepted: true, agentId: second.id };
  assert.deepEqual(await sending, receipt);
  assert.deepEqual(await retry, receipt);
  assert.deepEqual(state.sendCalls.map(({ agentId, opts }) => [agentId, opts.messageId]), [[second.id, "legacy-message"], [second.id, input.messageId]]);

  const third = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
  assert.notEqual(third.agent.id, second.id);
  const restarted = createBotService(Promise.resolve(dataDir), options);
  t.after(() => restarted.dispose());
  assert.deepEqual(await restarted.sendToBot(input, paseo), receipt);
  assert.equal(state.sendCalls.length, 2);
});

test("manual rollover requires wrap-up; legacy linked chats remain excluded from automatic rollover", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-manual-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-manual-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-manual-cwd-")));

  const { paseo, state } = createRolloverMockPaseo({
    workspaces: [{
      id: "wks_discord_claude",
      workspaceDirectory: cwdDir,
      background: false,
      metadata: { "discord-channel": "111", "discord-channel-name": "claude" },
    }],
    agents: [{
      id: "agt_opus_discord",
      workspaceId: "wks_discord_claude",
      cwd: cwdDir,
      provider: "claude",
      model: "claude-opus-5-5",
      status: "idle",
      background: false,
      archivedAt: null,
      lastUsage: { contextWindowUsedTokens: 195_000, contextWindowMaxTokens: 200_000 },
      labels: { "discord-channel": "111" },
      metadata: {},
    }],
  });

  const service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    rollover: { debounceMs: 20 },
  });

  try {
    const opus = (await service.handleRpc({
      op: "create",
      profile: { rollover: { enabled: true }, name: "Opus", cwd: cwdDir },
    }, paseo)).bot;

    const legacyAgent = state.agents.find((agent) => agent.id === "agt_opus_discord");
    legacyAgent.labels[BOT_ID_LABEL_KEY] = opus.id;
    legacyAgent.metadata[BOT_ID_METADATA_KEY] = opus.id;
    await createBotStore(botsDir).bind(opus.id, { agentId: legacyAgent.id, workspaceId: legacyAgent.workspaceId });

    // Historical link labels still exclude the agent even with a registry binding.
    await service.handleAgentTurnAfter({
      agent: { id: "agt_opus_discord", workspaceId: "wks_discord_claude", parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Opus", background: false, metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    }, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);
    assert.equal(state.archivedAgents.length, 0);

    // Native bot manual rollover runs wrap-up + creates handoff
    const atlas = (await service.handleRpc({
      op: "create",
      profile: { name: "Atlas", cwd: cwdDir, agentConfig: { provider: "antigravity" } },
    }, paseo)).bot;
    const firstId = (await service.handleRpc({ op: "open", id: atlas.id }, paseo)).agent.id;
    const liveAtlas = state.agents.find((agent) => agent.id === firstId);
    liveAtlas.provider = "claude";
    liveAtlas.model = "claude-sonnet-5-5";
    liveAtlas.currentModeId = "bypassPermissions";
    state.timelines[firstId] = [
      { seqStart: 1, turnId: "t1", item: { type: "user_message", text: "Manual wrap test" } },
      { seqStart: 2, turnId: "t1", item: { type: "assistant_message", text: "Manual reply" } },
    ];
    const roll = () => service.handleRpc({ op: "newSession", id: atlas.id, wrapUp: true }, paseo);
    liveAtlas.status = "running";
    assert.equal((await roll()).error, "ROLLOVER_BUSY");
    liveAtlas.status = "idle";
    state.queues[firstId] = [{ messageId: "queued", text: "Wait" }];
    assert.equal((await roll()).error, "ROLLOVER_BUSY");
    state.queues[firstId] = [];
    liveAtlas.backgroundWork = { count: 1 };
    assert.equal((await roll()).error, "ROLLOVER_SUBAGENTS_ACTIVE");
    liveAtlas.backgroundWork = { count: 0 };

    const child = { id: "worker", parentAgentId: firstId, status: "running", pendingPermissions: [] };
    state.agents.push(child);
    assert.equal((await roll()).error, "ROLLOVER_SUBAGENTS_ACTIVE");
    child.status = "initializing";
    assert.equal((await roll()).error, "ROLLOVER_SUBAGENTS_ACTIVE");
    child.status = "idle";
    child.pendingPermissions = [{ id: "permission" }];
    assert.equal((await roll()).error, "ROLLOVER_SUBAGENTS_ACTIVE");
    assert.equal(state.runCalls.length, 0);

    child.pendingPermissions = [];
    child.updatedAt = new Date().toISOString();
    const rolled = await roll();
    assert.equal(rolled.error, undefined);
    assert.equal(state.runCalls.length, 1);
    const secondId = rolled.agent.id;
    assert.notEqual(secondId, firstId);
    assert.equal(state.createdAgents[1].workspaceId, liveAtlas.workspaceId);
    assert.deepEqual(state.createdAgents[1].opts.config, {
      provider: "claude/claude-sonnet-5-5",
      modeId: "bypassPermissions",
    });
    assert.deepEqual(state.createdAgents[1].opts.labels, liveAtlas.labels);
    assert.deepEqual(state.archivedAgents, [firstId]);
    const handoffAfterRollover = await readFile(join(botsDir, "handoffs", "atlas.md"), "utf8");
    assert.equal(parseHandoffDocument(handoffAfterRollover).targetAgentId, secondId);

    assert.equal(botRpc.input.safeParse({ op: "newSession", id: atlas.id }).success, false);
    assert.equal(botRpc.input.safeParse({ op: "newSession", id: atlas.id, wrapUp: false }).success, false);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("reloadIdleBots RPC: reloads idle native bots, skips running/queued/permission/closed bots, and supports slugs filter", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-reload-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-reload-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-reload-cwd-")));

  const { paseo, state } = createRolloverMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });

  try {
    // Native bots in various states
    const idleBot = (await service.handleRpc({ op: "create", profile: { name: "IdleBot", cwd: cwdDir } }, paseo)).bot;
    const runningBot = (await service.handleRpc({ op: "create", profile: { name: "RunningBot", cwd: cwdDir } }, paseo)).bot;
    const queuedBot = (await service.handleRpc({ op: "create", profile: { name: "QueuedBot", cwd: cwdDir } }, paseo)).bot;
    const closedBot = (await service.handleRpc({ op: "create", profile: { name: "ClosedBot", cwd: cwdDir } }, paseo)).bot;
    const permBot = (await service.handleRpc({ op: "create", profile: { name: "PermBot", cwd: cwdDir } }, paseo)).bot;

    const idleId = (await service.handleRpc({ op: "open", id: idleBot.id }, paseo)).agent.id;
    const runningId = (await service.handleRpc({ op: "open", id: runningBot.id }, paseo)).agent.id;
    const queuedId = (await service.handleRpc({ op: "open", id: queuedBot.id }, paseo)).agent.id;
    const closedId = (await service.handleRpc({ op: "open", id: closedBot.id }, paseo)).agent.id;
    const permId = (await service.handleRpc({ op: "open", id: permBot.id }, paseo)).agent.id;

    state.agents.find((a) => a.id === runningId).status = "running";
    state.queues[queuedId] = [{ messageId: "q1", text: "pending" }];
    state.agents.find((a) => a.id === closedId).status = "closed";
    state.agents.find((a) => a.id === permId).pendingPermissions = [{ id: "p1" }];

    // Via botRpc { op: "reloadIdleBots" }
    const res1 = await service.handleRpc({ op: "reloadIdleBots" }, paseo);
    assert.deepEqual(res1.reloaded, ["idlebot"]);
    assert.deepEqual(res1.skipped.sort(), ["closedbot", "permbot", "queuedbot", "runningbot"]);
    assert.deepEqual(state.reloadCalls, [idleId]);

    // Validate Zod contract and slugs filter on pets RPC
    const parsedInput = botRpc.input.parse({ op: "reloadIdleBots", slugs: ["runningbot", "idlebot"] });
    state.reloadCalls.length = 0;
    const res2 = await service.handleRpc(parsedInput, paseo);
    botRpc.output.parse(res2);
    assert.deepEqual(res2.reloaded, ["idlebot"]);
    assert.deepEqual(res2.skipped, ["runningbot"]);
    assert.deepEqual(state.reloadCalls, [idleId]);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("rollover edge cases: rollover.enabled=false skips auto-rollover; permission wait & mid-wrap-up human queue abort safely without archiving", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-edge-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-edge-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-edge-cwd-")));

  let runMode = "permission";
  const { paseo, state } = createRolloverMockPaseo({
    async runBehavior({ agentId, state: mockState }) {
      if (runMode === "permission") {
        return { status: "permission", final: null, error: null, lastMessage: null };
      }
      // Simulate human queueing a follow-up while wrap-up is running
      mockState.queues[agentId] = [{ messageId: "human_mid_wrapup", text: "Actually wait!" }];
      const cur = mockState.agents.find((a) => a.id === agentId);
      return { status: "idle", final: structuredClone(cur), error: null, lastMessage: "Saved." };
    },
  });

  let fakeNow = 1_700_000_000_000;
  const service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    now: () => fakeNow,
    rollover: { debounceMs: 20, cooldownMs: 30 * 60 * 1000 },
  });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { name: "Atlas", cwd: cwdDir, rollover: { enabled: false } },
    }, paseo)).bot;
    const oldAgentId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    const oldAgent = state.agents.find((a) => a.id === oldAgentId);
    oldAgent.lastUsage = { contextWindowUsedTokens: 235_000, contextWindowMaxTokens: 1_000_000 };

    const turnEvent = {
      agent: { id: oldAgentId, workspaceId: oldAgent.workspaceId, parentAgentId: null, provider: "claude", cwd: cwdDir, title: "Atlas", background: false, metadata: {} },
      turnId: "t1",
      outcome: { kind: "completed" },
    };

    // 1. rollover.enabled === false -> auto-rollover does nothing
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(60);
    assert.equal(state.runCalls.length, 0);

    // 2. Enable auto-rollover -> permission status during wrap-up aborts without archiving & sets cooldown
    oldAgent.lastUsage = { contextWindowUsedTokens: 170_000, contextWindowMaxTokens: 200_000 };
    await service.handleRpc({ op: "update", id: bot.id, profile: { rollover: { enabled: true } } }, paseo);
    await service.handleAgentTurnAfter(turnEvent, paseo);
    await delay(80);
    assert.equal(state.runCalls.length, 1);
    assert.equal(state.archivedAgents.length, 0);
    assert.equal(service.rolloverState.isInCooldown(bot.id), true);

    // 3. Human message queued mid-wrap-up aborts BEFORE creating/archiving new agent
    runMode = "mid-queue";
    fakeNow += 31 * 60 * 1000;
    const midQueueRes = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
    assert.equal(midQueueRes.error, "ROLLOVER_BUSY");
    assert.equal(state.createdAgents.length, 1);
    assert.equal(state.archivedAgents.length, 0);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("rollover timeline kind satisfies Paseo PluginIdSchema (/^[a-z][a-z0-9-]*$/)", () => {
  assert.match(ROLLOVER_TIMELINE_KIND, /^[a-z][a-z0-9-]*$/);
  assert.equal(ROLLOVER_TIMELINE_KIND, "rollover");
});

test("handoff extraction & rollover handle agent-to-agent prompts (tool_call with agentMessage.event=message)", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-p3-agmsg-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-p3-agmsg-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-p3-agmsg-cwd-")));

  // Exact timeline shape observed in live Paseo when turns arrive via send_agent_prompt
  const liveAgentMessageEntries = [
    {
      seqStart: 1,
      turnId: "acp:turn-1",
      item: {
        type: "tool_call",
        callId: "paseo-agent-message:1",
        name: "agent_message",
        agentMessage: {
          event: "message",
          sender: { id: "orch-1", title: "Orchestrator" },
          text: "What is our active thread check token?",
        },
      },
    },
    {
      seqStart: 2,
      turnId: "acp:turn-1",
      item: { type: "assistant_message", text: "[MT] PINEAPPLE-42" },
    },
    {
      seqStart: 4,
      turnId: "acp:turn-2",
      item: {
        type: "tool_call",
        callId: "paseo-agent-message:2",
        name: "agent_message",
        agentMessage: {
          event: "message",
          sender: { id: "orch-1" },
          text: "Check your memory again: what is the token now?",
        },
      },
    },
    {
      seqStart: 5,
      turnId: "acp:turn-2",
      item: { type: "assistant_message", text: "[MT] MANGO-99" },
    },
    // Non-message tool calls must be ignored
    {
      seqStart: 6,
      turnId: "acp:turn-2",
      item: { type: "tool_call", callId: "call_read", name: "read_file" },
    },
    // Synthetic rollover wrap-up must still be excluded
    {
      seqStart: 7,
      turnId: "acp:system:rollover:wrapup:1",
      item: {
        type: "user_message",
        text: "[Session Rollover Wrap-up]",
        clientMessageId: `${ROLLOVER_WRAPUP_PREFIX}1`,
      },
    },
    {
      seqStart: 8,
      turnId: "acp:system:rollover:wrapup:1",
      item: { type: "assistant_message", text: "Saved." },
    },
  ];

  const extracted = extractCompletedTurnsFromTimeline(liveAgentMessageEntries, 4);
  assert.equal(extracted.length, 2);
  assert.equal(extracted[0].user, "[Orchestrator] What is our active thread check token?");
  assert.equal(extracted[0].assistant, "[MT] PINEAPPLE-42");
  assert.equal(extracted[1].user, "Check your memory again: what is the token now?");
  assert.equal(extracted[1].assistant, "[MT] MANGO-99");

  const { paseo, state } = createRolloverMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { name: "MemTest", cwd: cwdDir },
    }, paseo)).bot;
    const oldAgentId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    state.timelines[oldAgentId] = liveAgentMessageEntries;

    const rolled = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: true }, paseo);
    assert.equal(rolled.error, undefined);
    const newAgentId = rolled.agent.id;

    // handoffs/memtest.md MUST be written on disk and retained across opens for targetAgentId
    const handoffRaw = await readFile(join(botsDir, "handoffs", "memtest.md"), "utf8");
    const parsed = parseHandoffDocument(handoffRaw);
    assert.equal(parsed.targetAgentId, newAgentId);
    assert.match(parsed.body, /PINEAPPLE-42/);
    assert.match(parsed.body, /MANGO-99/);
    assert.doesNotMatch(parsed.body, /Session Rollover Wrap-up/);

    // Divider appended with Paseo-valid kind "rollover" and handoffTurns: 2
    const divider = state.appendedTimeline.find((e) => e.agentId === newAgentId);
    assert.equal(divider.item.kind, "rollover");
    assert.equal(divider.item.data.handoffTurns, 2);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("version 1 rollover item schema accepts saved dividers without preview turns", () => {
  const saved = {
    direction: "continued",
    botId: "bot-b",
    botName: "Bot",
    reason: "manual",
    previousAgentId: "old",
    nextAgentId: "new",
    hostId: "srv_test",
    handoffTurns: 2,
    wrapUpSummary: "Saved.",
    usageUsedTokens: 340,
    usageMaxTokens: 1000000,
    rolledOverAt: "2026-12-07T18:00:00.000Z",
  };
  assert.equal(ROLLOVER_TIMELINE_VERSION, 1);
  assert.deepEqual(rolloverTimelineDataSchema.parse(saved), saved);
  assert.equal(rolloverTimelineDataSchema.safeParse({
    ...saved,
    turns: Array(5).fill({ user: "Q", assistant: "A" }),
  }).success, false);
});

test("rollover card keeps the latest answer intact ahead of older turns and counts serialized JSON bytes", () => {
  const base = {
    direction: "continued",
    botId: "bot-b",
    botName: "Bot",
    reason: "manual",
    previousAgentId: "old",
    nextAgentId: "new",
    hostId: "srv_test",
    handoffTurns: 1,
    rolledOverAt: "2026-12-07T18:00:00.000Z",
  };
  const latest = {
    user: "Question",
    assistant: "Answer" + '🔹"'.repeat(2150),
    assistantSeqs: [5],
  };
  const turns = [
    { user: "Earlier", assistant: "Earlier answer " + '\t\"'.repeat(3000), assistantSeqs: [2] },
    latest,
  ];
  const handoff = formatHandoffDocument({ ...base, targetAgentId: base.nextAgentId, turns });
  assert.ok(Buffer.byteLength(handoff.content, "utf8") <= HANDOFF_MAX_BYTES);
  assert.ok(!handoff.content.includes(latest.assistant));

  const data = buildRolloverCardData(base, turns);
  const json = JSON.stringify(data);
  assert.ok(Buffer.byteLength(json, "utf8") <= ROLLOVER_CARD_MAX_BYTES);
  const parsed = rolloverTimelineDataSchema.parse(JSON.parse(json));
  assert.deepEqual(parsed.turns.at(-1), { user: latest.user, assistant: latest.assistant });
  assert.ok(turns[0].assistant.startsWith(parsed.turns[0].assistant.slice(0, -1)));
  assert.match(parsed.turns[0].assistant, /…$/);
  assert.doesNotMatch(json, /�/);

  const oversized = { ...latest, assistant: latest.assistant.repeat(3), assistantSeqs: [5, 7] };
  const fromArchive = rolloverTimelineDataSchema.parse(buildRolloverCardData(base, [oversized]));
  assert.deepEqual(fromArchive.latestAnswerSeqs, [5, 7]);
  assert.ok(oversized.assistant.startsWith(fromArchive.turns[0].assistant.slice(0, -1)));
  assert.ok(Buffer.byteLength(JSON.stringify(fromArchive), "utf8") <= ROLLOVER_CARD_MAX_BYTES);
  assert.equal(buildRolloverCardData({ ...base, handoffTurns: 0 }, []).turns, undefined);
});

test("an unanswered overflow is replayed once; overflow of the resumed turn does not roll again", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-resume-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-resume-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-resume-cwd-")));
  const { paseo, state } = createRolloverMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    rollover: { debounceMs: 5 },
  });

  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { name: "RollTest", cwd: cwdDir },
    }, paseo)).bot;
    assert.equal(bot.rollover.enabled, false);
    const oldId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    const old = state.agents.find((agent) => agent.id === oldId);
    const overflow = { kind: "failed", error: { message: "context window exceeded" } };
    const lost = "  Pick up precisely where we stopped.  ";
    old.status = "error";
    state.timelines[oldId] = [
      { seqStart: 1, turnId: "done", item: { type: "user_message", text: "Earlier question" } },
      { seqStart: 2, turnId: "done", item: { type: "assistant_message", text: "Earlier answer" } },
      { seqStart: 3, turnId: "failed", item: { type: "user_message", text: lost, clientMessageId: "human-1" } },
      { seqStart: 4, turnId: "failed", item: { type: "error" } },
    ];
    await service.handleAgentTurnAfter({ agent: old, turnId: "failed", outcome: overflow }, paseo);
    await delay(80);

    assert.equal(state.runCalls.length, 0);
    assert.deepEqual(state.archivedAgents, [oldId]);
    assert.equal(state.createdAgents.length, 2);
    const resumed = state.createdAgents[1].agent;
    assert.deepEqual(state.sendCalls, [{
      agentId: resumed.id,
      prompt: lost,
      opts: { messageId: `${ROLLOVER_RESUME_PREFIX}${resumed.id}`, activeTurnBehavior: "queue" },
    }]);
    const card = rolloverTimelineDataSchema.parse(state.appendedTimeline.find((entry) => entry.agentId === resumed.id).item.data);
    assert.equal(card.reason, "overflow");
    assert.equal(card.resumed, true);
    assert.deepEqual(card.turns, [{ user: "Earlier question", assistant: "Earlier answer" }]);

    const current = state.agents.find((agent) => agent.id === resumed.id);
    current.status = "error";
    state.timelines[resumed.id] = [
      { seqStart: 1, turnId: "retry", item: { type: "user_message", text: lost, clientMessageId: state.sendCalls[0].opts.messageId } },
      { seqStart: 2, turnId: "retry", item: { type: "error" } },
    ];
    await service.handleAgentTurnAfter({ agent: current, turnId: "retry", outcome: overflow }, paseo);
    await delay(80);
    assert.equal(state.createdAgents.length, 2);
    assert.equal(state.sendCalls.length, 1);
    assert.deepEqual(state.archivedAgents, [oldId]);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("hard ceiling uses 90% or 230K for large windows and preserves running and permission guards", async () => {
  assert.equal(computeRolloverHardCeiling(128_000), 115_200);
  assert.equal(computeRolloverHardCeiling(200_000), 180_000);
  assert.equal(computeRolloverHardCeiling(250_000), 225_000);
  assert.equal(computeRolloverHardCeiling(1_000_000), 230_000);
  assert.equal(computeRolloverHardCeiling(0), null);
  assert.equal(computeRolloverHardCeiling(Infinity), null);

  const dataDir = await mkdtemp(join(tmpdir(), "paseo-ceiling-data-"));
  const botsDir = await mkdtemp(join(tmpdir(), "paseo-ceiling-bots-"));
  const cwdDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-ceiling-cwd-")));
  const { paseo, state } = createRolloverMockPaseo();
  const createService = () => createBotService(Promise.resolve(dataDir), {
    botsDir,
    legacyPetsFile: null,
    rollover: { debounceMs: 5 },
  });

  let service = createService();
  try {
    const bot = (await service.handleRpc({
      op: "create",
      profile: { rollover: { enabled: true }, name: "CeilingTest", cwd: cwdDir },
    }, paseo)).bot;
    const oldId = (await service.handleRpc({ op: "open", id: bot.id }, paseo)).agent.id;
    const old = state.agents.find((agent) => agent.id === oldId);
    const completed = { agent: old, turnId: "done", outcome: { kind: "completed" } };
    old.lastUsage = { contextWindowUsedTokens: 229_999, contextWindowMaxTokens: 1_000_000 };
    old.backgroundWork = { count: 1, runningCount: 1 };
    state.agents.push({
      id: "busy-child",
      workspaceId: old.workspaceId,
      parentAgentId: oldId,
      status: "running",
      archivedAt: null,
      labels: {},
      metadata: {},
    });
    const queued = [{ id: "queued-prompt", text: "Keep this queued message" }];
    state.queues[oldId] = queued;

    await service.handleAgentTurnAfter(completed, paseo);
    await delay(45);
    assert.equal(state.runCalls.length, 0);

    old.lastUsage.contextWindowUsedTokens = 230_000;
    old.status = "running";
    await service.handleAgentTurnAfter(completed, paseo);
    await delay(45);
    assert.equal(state.runCalls.length, 0);

    old.status = "idle";
    old.pendingPermissions = [{ id: "permission" }];
    await service.handleAgentTurnAfter(completed, paseo);
    await delay(45);
    assert.equal(state.runCalls.length, 0);

    old.pendingPermissions = [];
    await service.handleAgentTurnAfter(completed, paseo);
    await waitForRollover(service, bot.id, () => state.createdAgents.length === 2);
    assert.equal(state.runCalls.length, 1);
    assert.equal(state.runCalls[0].opts.activeTurnBehavior, "queue");
    assert.equal(state.createdAgents.length, 2);
    assert.deepEqual(state.archivedAgents, []);
    assert.equal(state.queues[oldId], queued);
    const listed = await service.handleRpc({ op: "list" }, paseo);
    assert.equal(listed.bots.find((pet) => pet.id === bot.id).agentId, state.createdAgents[1].agent.id);

    const archiveState = await createRolloverStore(Promise.resolve(dataDir)).get(oldId);
    assert.equal(archiveState.kind, "archive");
    assert.equal(archiveState.botId, bot.id);
    service.dispose();
    service = createService();
    await service.recoverRollover(paseo);
    assert.deepEqual(state.archivedAgents, []);
    state.queues[oldId] = [];
    await service.recoverRollover(paseo);
    assert.deepEqual(state.archivedAgents, [oldId]);
    assert.equal(state.runCalls.length, 1);
    const persisted = createRolloverStore(Promise.resolve(dataDir));
    assert.equal(await persisted.get(oldId), undefined);
    assert.equal((await persisted.get("busy-child")).botId, bot.id);

    // The running worker is detached before the archive, so it survives the rollover.
    assert.deepEqual(state.detachedAgents, ["busy-child"]);
    const child = state.agents.find((agent) => agent.id === "busy-child");
    assert.equal(child.parentAgentId, null);
    assert.equal(child.archivedAt, null);

    // Its finish is relayed to the bot's new session.
    const newId = state.createdAgents[1].agent.id;
    state.timelines["busy-child"] = [
      { seqStart: 1, turnId: "child-turn", item: { type: "assistant_message", text: "Polish batch done." } },
    ];
    const sendsBefore = state.sendCalls.length;
    await service.handleAgentTurnAfter({
      agent: { id: "busy-child", title: "Polish", parentAgentId: null, background: false, metadata: child.metadata },
      turnId: "child-turn",
      outcome: { kind: "completed" },
    }, paseo);
    const relayed = state.sendCalls.slice(sendsBefore);
    assert.equal(relayed.length, 1);
    assert.equal(relayed[0].agentId, newId);
    assert.match(relayed[0].prompt, /Agent busy-child \(Polish\) finished\./);
    assert.match(relayed[0].prompt, /Polish batch done\./);
  } finally {
    service.dispose();
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(cwdDir, { recursive: true, force: true });
  }
});

test("wrap-up asks for delegated agent IDs, work, status, and outstanding follow-up", () => {
  const prompt = buildWrapUpPrompt({ name: "CeilingTest", slug: "ceilingtest" }, "/tmp/memory.md");
  assert.match(prompt, /delegated worker.*Paseo agent ID, task, status/);
  assert.match(prompt, /verification, reporting, or follow-up still owed in private bot memory/);
});

test("rollover preserves the final answer from a scheduled turn with no visible prompt", () => {
  const entries = [
    { seqStart: 1, turnId: "scheduled", item: { type: "assistant_message", text: "Checking sources." } },
    { seqStart: 2, turnId: "scheduled", item: { type: "tool_call", callId: "search" } },
    { seqStart: 3, turnId: "scheduled", item: { type: "assistant_message", text: "Research results" } },
    {
      seqStart: 4,
      turnId: "wrapup",
      item: { type: "user_message", text: "Wrap up", clientMessageId: `${ROLLOVER_WRAPUP_PREFIX}abc` },
    },
    { seqStart: 5, turnId: "wrapup", item: { type: "assistant_message", text: "Saved." } },
  ];

  const turns = extractCompletedTurnsFromTimeline(entries, 1);
  assert.deepEqual(turns, [{ user: "", assistant: "Research results", assistantSeqs: [3] }]);
  const handoff = formatHandoffDocument({
    targetAgentId: "new",
    previousAgentId: "old",
    rolledOverAt: "2026-12-08T18:04:14.777Z",
    turns,
  });
  assert.match(handoff.content, /\*\*Assistant:\*\* Research results/);
  assert.doesNotMatch(handoff.content, /\*\*User:/);
});

for (const scenario of ["archived", "native restore", "active", "empty", "unanswered", "foreign", "wrong cwd", "missing"]) {
  test("bot reopen: previous session is " + scenario, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-reopen-")));
    const dataDir = join(root, "data");
    const now = "2026-12-09T12:00:00.000Z";
    const { paseo, state } = createRolloverMockPaseo();
    const service = createBotService(Promise.resolve(dataDir), {
      legacyPetsFile: null,
      now: () => Date.parse(now),
    });
    t.after(async () => {
      service.dispose();
      await rm(root, { recursive: true, force: true });
    });

    const { bot: pet } = await service.handleRpc({ op: "create", profile: { name: "Atlas", cwd: root } }, paseo);
    const open = () => service.handleRpc({ op: "open", id: pet.id }, paseo);
    const first = await open();
    const previous = state.agents[0];
    const entries = [
      { seqStart: 1, turnId: "first", item: { type: "user_message", text: "What comes next?" } },
      { seqStart: 2, turnId: "first", item: { type: "assistant_message", text: "Check the deployment." } },
    ];
    state.timelines[previous.id] = scenario === "empty" ? [] : scenario === "unanswered" ? entries.slice(0, 1) : entries;
    if (scenario !== "active") await paseo.agents.ref(previous.id).archive();
    if (scenario === "native restore") {
      await paseo.agents.ref(previous.id).reload();
    }
    if (scenario === "foreign") {
      previous.labels = {};
      previous.metadata = {};
    }
    if (scenario === "wrong cwd") previous.cwd = tmpdir();
    if (scenario === "missing") state.agents.shift();

    const [reopened, concurrent] = await Promise.all([open(), open()]);
    assert.deepEqual(concurrent, reopened);
    assert.deepEqual(await open(), reopened);
    assert.equal(state.runCalls.length, 0);
    assert.equal(state.sendCalls.length, 0);

    if (["active", "archived", "native restore", "empty", "unanswered"].includes(scenario)) {
      assert.deepEqual(reopened, first);
      if (scenario === "native restore") {
        assert.deepEqual(state.timelines[previous.id], entries);
        assert.deepEqual(state.appendedTimeline, []);
      }
      assert.equal(state.createdAgents.length, 1);
      assert.deepEqual(state.reloadCalls, scenario === "active" ? [] : [previous.id]);
      assert.equal(previous.archivedAt, null);
    } else {
      assert.notEqual(reopened.agent.id, first.agent.id);
      assert.equal(state.createdAgents.length, 2);
      assert.deepEqual(state.reloadCalls, []);
    }

    assert.deepEqual(state.appendedTimeline, []);
    await assert.rejects(readFile(join(dataDir, "handoffs", "atlas.md")), { code: "ENOENT" });
  });
}

test("rollover turns keep only the answer after the last tool call", () => {
  const entries = [
    { seqStart: 1, turnId: "t1", item: { type: "user_message", text: "fix it" } },
    { seqStart: 2, turnId: "t1", item: { type: "assistant_message", text: "Checking the code." } },
    { seqStart: 3, turnId: "t1", item: { type: "tool_call", callId: "c1" } },
    { seqStart: 4, turnId: "t1", item: { type: "assistant_message", text: "Deploying now." } },
    { seqStart: 5, turnId: "t1", item: { type: "tool_call", callId: "c2" } },
    { seqStart: 6, turnId: "t1", item: { type: "assistant_message", text: "Fixed and deployed." } },
    { seqStart: 7, turnId: "t1", item: { type: "assistant_message", text: "Saved to the log." } },
    { seqStart: 8, item: { type: "user_message", text: "and this?" } },
    { seqStart: 9, item: { type: "assistant_message", text: "Looking." } },
    { seqStart: 10, item: { type: "tool_call", callId: "c3" } },
    { seqStart: 11, item: { type: "assistant_message", text: "Done." } },
  ];
  const turns = extractCompletedTurnsFromTimeline(entries, 4);
  assert.deepEqual(turns, [
    { user: "fix it", assistant: "Fixed and deployed.\n\nSaved to the log.", assistantSeqs: [6, 7] },
    { user: "and this?", assistant: "Done.", assistantSeqs: [11] },
  ]);
});

test("startup recovers a missed worker finish and retries a lost acknowledgement without a double relay", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-rollover-recovery-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const dataPath = Promise.resolve(dataDir);
  const now = Date.now();
  const calls = [];
  const { paseo, state } = createRolloverMockPaseo({
    agents: [
      { id: "worker", title: "Polish", status: "idle" },
      { id: "running", status: "running", activeTurn: { turnId: "running-turn" } },
      { id: "archived", archivedAt: new Date(now).toISOString() },
      { id: "expired", status: "running" },
    ],
    timelines: {
      worker: [
        { turnId: "prior-turn", item: { type: "assistant_message", text: "Previous answer." } },
        { turnId: "worker-turn", item: { type: "assistant_message", text: "Work completed." } },
      ],
    },
    onSend(request, state) {
      calls.push(request);
      const prior = state.sendCalls.find((sent) =>
        sent.agentId === request.agentId && sent.opts.messageId === request.opts.messageId);
      if (prior) {
        assert.deepEqual(request, prior);
        return;
      }
      state.sendCalls.push(request);
      throw new Error("simulated connection loss after acceptance");
    },
  });
  const createService = () => createBotService(dataPath, { legacyPetsFile: null, rollover: { now: () => now } });
  let service = createService();
  t.after(() => service.dispose());
  const bot = (await service.handleRpc({ op: "create", profile: { name: "Recovery", cwd: dataDir } }, paseo)).bot;
  const { agent } = await service.handleRpc({ op: "open", id: bot.id }, paseo);

  const disk = createRolloverStore(dataPath);
  const entry = { kind: "child", botId: bot.id, parentAgentId: "previous-bot", createdAt: now, turnId: "worker-turn" };
  await Promise.all([
    disk.set("worker", entry),
    disk.set("running", { ...entry, turnId: "running-turn" }),
    disk.set("archived", entry),
    disk.set("missing", entry),
    disk.set("expired", { ...entry, createdAt: now - ROLLOVER_STATE_TTL_MS }),
  ]);
  assert.deepEqual(await createRolloverStore(dataPath).get("worker"), entry);
  service.dispose();

  service = createService();
  await service.recoverRollover(paseo);
  const pending = createRolloverStore(dataPath);
  assert.deepEqual((await pending.list()).map(([id]) => id).sort(), ["running", "worker"]);
  assert.equal((await pending.get("worker")).relay.targetAgentId, agent.id);
  assert.equal(state.sendCalls.length, 1);
  assert.match(state.sendCalls[0].prompt, /Agent worker \(Polish\) finished\./);
  assert.match(state.sendCalls[0].prompt, /Work completed\./);
  assert.doesNotMatch(state.sendCalls[0].prompt, /Previous answer/);
  service.dispose();

  service = createService();
  // Race startup recovery against the delayed turn hook.
  const finish = { agent: { id: "worker", title: "Polish" }, turnId: "worker-turn", outcome: { kind: "completed" } };
  await Promise.all([service.recoverRollover(paseo), service.handleAgentTurnAfter(finish, paseo)]);
  assert.equal(calls.length, 2);
  assert.equal(state.sendCalls.length, 1);
  assert.deepEqual((await createRolloverStore(dataPath).list()).map(([id]) => id), ["running"]);
  service.dispose();

  service = createService();
  await service.recoverRollover(paseo);
  await service.handleAgentTurnAfter(finish, paseo);
  assert.equal(calls.length, 2);
});


test("stale bot turns forward once and archive the previous session without changing the binding", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-stale-turn-"));
  const botsDir = join(dir, "bots");
  const service = createBotService(Promise.resolve(dir), { botsDir, legacyPetsFile: null });
  t.after(async () => {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const { paseo, state } = createRolloverMockPaseo();
  const { bot } = await service.handleRpc({ op: "create", profile: { name: "Opus", cwd: dir } }, paseo);
  const store = createBotStore(botsDir);
  await store.bind(bot.id, { agentId: "bound", workspaceId: "bots-workspace" });
  const turnId = "revived-turn";
  const native = {
    workspaceId: "bots-workspace",
    labels: { source: "paseo-bots", [BOT_ID_LABEL_KEY]: bot.id },
    metadata: { [BOT_ID_METADATA_KEY]: bot.id },
    background: false,
    status: "running",
  };
  const addAgent = (id, extra = {}) => {
    const agent = { ...native, id, ...extra };
    state.agents.push(agent);
    state.timelines[id] = [
      { seqStart: 1, turnId: "previous-turn", item: { type: "user_message", text: "Old message" } },
      { seqStart: 2, turnId, item: { type: "tool_call", callId: "paseo-agent-message:message-1",
        agentMessage: { event: "message", text: "Peer prompt", sender: { id: "neon", title: "Neon", serverId: "remote" } } } },
      { seqStart: 3, turnId, item: { type: "user_message", text: "User prompt", clientMessageId: "message-2" } },
    ];
    return agent;
  };
  const recovery = createRolloverStore(Promise.resolve(dir));
  await recovery.set("deferred", { kind: "archive", botId: bot.id, createdAt: Date.now(), waitForQueue: true });
  await recovery.set("detached", { kind: "child", botId: bot.id, createdAt: Date.now(), parentAgentId: "previous", turnId });
  const excluded = [
    addAgent("bound"),
    addAgent("child", { parentAgentId: "a-parent" }),
    addAgent("child-label", { labels: { ...native.labels, "paseo.parent-agent-id": "a-parent" } }),
    addAgent("job", { labels: { ...native.labels, "nexus-job": "nightly" } }),
    addAgent("scheduled", { labels: { ...native.labels, "paseo.schedule-id": "schedule" } }),
    addAgent("background", { background: true }),
    addAgent("deferred"),
    addAgent("detached"),
  ];
  for (const agent of excluded) await service.handleStaleBotTurn({ agent, turnId }, paseo);
  assert.deepEqual(state.sendCalls, []);
  assert.deepEqual(state.archivedAgents, []);

  const stale = addAgent("previous");
  const before = { agent: stale, turnId };
  await Promise.all([service.handleStaleBotTurn(before, paseo), service.handleStaleBotTurn(before, paseo)]);
  await service.handleAgentTurnAfter({ ...before, outcome: { kind: "canceled", reason: "archived" } }, paseo);
  assert.deepEqual(state.archivedAgents, ["previous"]);
  assert.deepEqual(state.sendCalls.map(({ agentId, prompt, opts }) => [agentId, prompt, opts.sourceAgentId, opts.sourceAgentServerId]), [
    ["bound", "[Redirected from the previous session · sent by Neon]\nPeer prompt", "neon", "remote"],
    ["bound", "[Redirected from the previous session]\nUser prompt", undefined, undefined],
  ]);
  assert.ok(state.sendCalls.every(({ opts }) => opts.activeTurnBehavior === "queue"));
  assert.equal((await store.get(bot.id)).agentId, "bound");

  // A repeat notification after a process restart and a new binding must not resend either prompt.
  stale.archivedAt = null;
  await store.bind(bot.id, { agentId: "latest" });
  const restarted = createBotService(Promise.resolve(dir), { botsDir, legacyPetsFile: null });
  t.after(() => restarted.dispose());
  await restarted.handleStaleBotTurn(before, paseo);
  assert.equal(state.sendCalls.length, 2);
  assert.deepEqual(state.archivedAgents, ["previous", "previous"]);
});

async function createStaleWorkerFixture(t, workerStatus) {
  const dir = await mkdtemp(join(tmpdir(), "nexus-stale-worker-"));
  const dataPath = Promise.resolve(dir);
  const botsDir = join(dir, "bots");
  const service = createBotService(dataPath, { botsDir, legacyPetsFile: null });
  t.after(async () => {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const { paseo, state } = createRolloverMockPaseo();
  const { bot } = await service.handleRpc({ op: "create", profile: { name: "Opus", cwd: dir } }, paseo);
  await createBotStore(botsDir).bind(bot.id, { agentId: "bound", workspaceId: "bots-workspace" });
  const stale = {
    id: "previous",
    labels: { source: "paseo-bots", [BOT_ID_LABEL_KEY]: bot.id },
    metadata: { [BOT_ID_METADATA_KEY]: bot.id },
    status: "running",
  };
  const worker = {
    id: "worker",
    parentAgentId: stale.id,
    status: workerStatus,
    archivedAt: null,
    ...(workerStatus === "running" ? { activeTurn: { turnId: "worker-turn" } } : {}),
  };
  state.agents.push(stale, worker);
  state.timelines[stale.id] = [
    { seqStart: 1, turnId: "revived-turn", item: { type: "user_message", text: "Redirect this" } },
  ];
  state.timelines[worker.id] = [
    { seqStart: 1, turnId: "worker-turn", item: { type: "assistant_message", text: "Worker result" } },
  ];
  const completed = { kind: "completed" };
  return {
    service, paseo, state, bot, stale, worker,
    staleBefore: { agent: stale, turnId: "revived-turn" },
    staleAfter: { agent: stale, turnId: "revived-turn", outcome: completed },
    workerAfter: { agent: { ...worker }, turnId: "worker-turn", outcome: completed },
    ownership: () => createWorkerOwnershipStore(dataPath),
    recovery: () => createRolloverStore(dataPath),
  };
}

test("a stale bot detaches and registers its running worker before archive, preserving nested ownership", async (t) => {
  const { service, paseo, state, bot, stale, worker, staleBefore, workerAfter, ownership, recovery } =
    await createStaleWorkerFixture(t, "running");
  const nested = { id: "nested", labels: { "paseo.parent-agent-id": worker.id }, status: "running" };
  state.agents.push(nested);
  const ref = paseo.agents.ref;
  paseo.agents.ref = (id) => {
    const handle = ref(id);
    if (id === worker.id) {
      const detach = handle.detach;
      handle.detach = async () => {
        const record = await ownership().get(worker.id);
        assert.equal(record.botId, bot.id);
        assert.equal(record.originParentAgentId, stale.id);
        assert.equal(typeof record.detachedAt, "number");
        assert.deepEqual(await recovery().get(worker.id), {
          kind: "child", botId: bot.id, parentAgentId: stale.id,
          createdAt: record.detachedAt, turnId: "worker-turn",
        });
        await detach();
      };
    }
    if (id === stale.id) {
      const archive = handle.archive;
      handle.archive = async () => {
        assert.equal(worker.parentAgentId, null);
        return archive();
      };
    }
    return handle;
  };

  await service.handleStaleBotTurn(staleBefore, paseo);
  assert.deepEqual(state.detachedAgents, [worker.id]);
  assert.deepEqual(state.archivedAgents, [stale.id]);
  assert.equal(worker.archivedAt, null);
  assert.equal(nested.labels["paseo.parent-agent-id"], worker.id);
  const nestedRecord = await ownership().get(nested.id);
  assert.equal(nestedRecord.botId, bot.id);
  assert.equal(nestedRecord.originParentAgentId, worker.id);
  assert.equal(nestedRecord.detachedAt, null);
  assert.equal(await recovery().get(nested.id), undefined);

  await service.handleAgentTurnAfter(workerAfter, paseo);
  assert.equal(state.sendCalls.length, 2);
  assert.equal(state.sendCalls[1].agentId, "bound");
  assert.match(state.sendCalls[1].prompt, /Worker result/);
  assert.equal(await recovery().get(worker.id), undefined);
});

test("a stale bot detaches and records a finished worker without a completion relay", async (t) => {
  const { service, paseo, state, bot, stale, worker, staleAfter, workerAfter, ownership, recovery } =
    await createStaleWorkerFixture(t, "idle");

  await service.handleAgentTurnAfter(staleAfter, paseo);
  assert.deepEqual(state.detachedAgents, [worker.id]);
  assert.deepEqual(state.archivedAgents, [stale.id]);
  assert.equal(worker.archivedAt, null);
  assert.equal((await ownership().get(worker.id)).botId, bot.id);
  assert.equal(await recovery().get(worker.id), undefined);
  await service.handleAgentTurnAfter(workerAfter, paseo);
  assert.equal(state.sendCalls.length, 1);
  assert.match(state.sendCalls[0].prompt, /Redirect this/);
});

test("turn-after retries archive a stale bot without repeating prompt or worker delivery", async (t) => {
  const { service, paseo, state, stale, worker, staleBefore, staleAfter, workerAfter, ownership, recovery } =
    await createStaleWorkerFixture(t, "running");
  const ref = paseo.agents.ref;
  let failArchive = true;
  paseo.agents.ref = (id) => {
    const handle = ref(id);
    if (id === stale.id && failArchive) {
      handle.archive = async () => {
        failArchive = false;
        throw new Error("simulated archive failure");
      };
    }
    return handle;
  };

  await service.handleStaleBotTurn(staleBefore, paseo);
  assert.deepEqual(state.archivedAgents, []);
  assert.deepEqual(state.detachedAgents, [worker.id]);
  const recorded = await ownership().get(worker.id);
  await service.handleAgentTurnAfter(workerAfter, paseo);
  assert.equal(await recovery().get(worker.id), undefined);

  await Promise.all([
    service.handleAgentTurnAfter(staleAfter, paseo),
    service.handleAgentTurnAfter(staleAfter, paseo),
    service.handleAgentTurnAfter(workerAfter, paseo),
  ]);
  assert.deepEqual(state.archivedAgents, [stale.id]);
  assert.deepEqual(state.detachedAgents, [worker.id]);
  assert.deepEqual(await ownership().get(worker.id), recorded);
  assert.equal(await recovery().get(worker.id), undefined);
  assert.equal(state.sendCalls.length, 2);
  assert.match(state.sendCalls[0].prompt, /Redirect this/);
  assert.match(state.sendCalls[1].prompt, /Worker result/);
});

test("send_to_bot resolves names and slugs after rollover, and the guard leaves restore and rollover alone", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-bot-messaging-"));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "nexus-bot-cwd-")));
  const botsDir = join(dir, "bots");
  const service = createBotService(Promise.resolve(dir), { botsDir, legacyPetsFile: null });
  t.after(async () => {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  const { paseo, state } = createRolloverMockPaseo({
    async onReload(agent) {
      await service.handleStaleBotTurn({ agent, turnId: "restore" }, paseo);
    },
    async onAgentCreate(agent) {
      if (state.createdAgents.length !== 2) return;
      state.timelines[agent.id] = [
        { seqStart: 1, turnId: "rollover", item: { type: "user_message", text: "Not a stale turn" } },
      ];
      await service.handleStaleBotTurn({ agent, turnId: "rollover" }, paseo);
    },
  });
  const { bot } = await service.handleRpc({ op: "create", profile: { name: "Ops Lead", cwd } }, paseo);
  const { agent: opened } = await service.handleRpc({ op: "open", id: bot.id }, paseo);
  const original = state.agents.find(({ id }) => id === opened.id);
  original.archivedAt = new Date().toISOString();
  state.timelines[opened.id] = [
    { seqStart: 1, turnId: "restore", item: { type: "user_message", text: "Reopened" } },
  ];
  const restored = await service.handleRpc({ op: "open", id: bot.id }, paseo);
  assert.equal(restored.agent.id, opened.id);
  assert.deepEqual(state.reloadCalls, [opened.id]);
  assert.deepEqual(state.archivedAgents, []);
  assert.deepEqual(state.sendCalls, []);

  const launch = await service.handleAgentOpenBefore({
    agentId: original.id, purpose: "interactive", background: false,
    metadata: original.metadata, labels: original.labels, tools: [],
  });
  const tool = launch.tools.find(({ name }) => name === "send_to_bot");
  assert.match(launch.appendSystemPrompt[0], /To message another bot, use `send_to_bot` with its name/);
  const context = { paseo, agent: { id: "sender" } };
  assert.equal((await tool.execute({ bot: "missing", message: "Nothing" }, context)).isError, true);
  assert.deepEqual(state.sendCalls, []);
  await tool.execute({ bot: "  OPS LEAD  ", message: "Before rollover" }, context);
  const rolled = await service.handleRpc({ op: "newSession", id: bot.id, wrapUp: false }, paseo);
  assert.ok(rolled.agent?.id && rolled.agent.id !== opened.id);
  await tool.execute({ bot: "#ops-lead", message: "After rollover" }, context);
  assert.deepEqual(state.archivedAgents, [opened.id]);
  assert.deepEqual(state.sendCalls.map(({ agentId, prompt, opts }) => [agentId, prompt, opts.sourceAgentId]), [
    [opened.id, "Before rollover", "sender"],
    [rolled.agent.id, "After rollover", "sender"],
  ]);
});
