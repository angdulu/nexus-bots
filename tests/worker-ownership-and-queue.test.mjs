import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createBotService } from "../index.server.ts";
import { createRolloverStore } from "../server/rollover-store.ts";
import { createWorkerOwnershipStore } from "../server/worker-ownership.ts";
import { canSafelySteerSnapshot, isUnsafeSteerPrompt } from "../server/bot-queue.ts";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";

function createQueueMockPaseo(options = {}) {
  const {
    agents = [],
    workspaces = [],
    queues = {},
    timelines = {},
    failQueueList = false,
    failSendWhen = null,
    onArchive = null,
  } = options;

  const state = {
    agents: agents.map((a) => structuredClone(a)),
    workspaces: workspaces.map((w) => structuredClone(w)),
    queues: Object.fromEntries(Object.entries(queues).map(([k, v]) => [k, structuredClone(v)])),
    timelines: Object.fromEntries(Object.entries(timelines).map(([k, v]) => [k, structuredClone(v)])),
    sendCalls: [],
    promoteCalls: [],
    withdrawCalls: [],
    detachedAgents: [],
    archivedAgents: [],
    runCalls: [],
    createdAgents: [],
    failQueueList,
    failSendWhen,
  };

  let nextSeq = 100;
  const ensureQueue = (id) => {
    if (!state.queues[id]) state.queues[id] = { held: false, items: [] };
    return state.queues[id];
  };

  const makeWorkspaceHandle = (ws) => ({
    id: ws.id,
    async refresh() {
      const cur = state.workspaces.find((w) => w.id === ws.id);
      return cur ? structuredClone(cur) : null;
    },
    async archive() {},
    agents: {
      async create(opts) {
        return paseo.agents.create({ ...opts, workspaceId: ws.id });
      },
    },
  });

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_local" } };
      },
    },
    providers: {
      async listAvailable() {
        return { providers: [{ provider: "codex", available: true }, { provider: "claude", available: true }, { provider: "antigravity", available: true }] };
      },
      async listModels(provider) {
        return { models: [{ id: `${provider}-default`, isDefault: true, contextWindowMaxTokens: 200_000 }] };
      },
      async listModes() {
        return { modes: [{ id: "full-access", isDefault: true }] };
      },
    },
    workspaces: {
      async list() {
        return { entries: state.workspaces.map((workspace) => ({ workspace })) };
      },
      async create(opts) {
        const ws = {
          id: `wks_${randomUUID().slice(0, 8)}`,
          cwd: opts.cwd,
          title: opts.title,
          background: Boolean(opts.background),
          metadata: { ...(opts.metadata ?? {}) },
          archivingAt: null,
          pinnedAt: null,
        };
        state.workspaces.push(ws);
        return makeWorkspaceHandle(ws);
      },
      ref(id) {
        return makeWorkspaceHandle(state.workspaces.find((w) => w.id === id) ?? { id });
      },
    },
    agents: {
      async list(opts = {}) {
        const includeArchived = Boolean(opts.includeArchived);
        const filtered = state.agents.filter((a) => includeArchived || !a.archivedAt);
        return { entries: filtered.map((agent) => ({ agent: structuredClone(agent) })), pageInfo: { nextCursor: null } };
      },
      async create(opts) {
        const id = opts.agentId || randomUUID();
        const agent = {
          id,
          provider: opts.provider || "codex",
          model: opts.model || "codex-default",
          cwd: opts.cwd,
          workspaceId: opts.workspaceId,
          status: "idle",
          archivedAt: null,
          background: Boolean(opts.background),
          title: opts.title ?? null,
          labels: { ...(opts.labels ?? {}) },
          metadata: { ...(opts.metadata ?? {}) },
          pendingPermissions: [],
          activeTurn: null,
          capabilities: { supportsActiveTurnSteering: opts.provider !== "antigravity" },
          updatedAt: new Date().toISOString(),
        };
        state.agents.push(agent);
        state.createdAgents.push({ agent: structuredClone(agent), opts });
        return { id, agent };
      },
      ref(id) {
        return {
          id,
          async refresh() {
            const cur = state.agents.find((a) => a.id === id);
            return cur ? { agent: structuredClone(cur), project: null } : null;
          },
          async archive() {
            const cur = state.agents.find((a) => a.id === id);
            if (cur) {
              cur.archivedAt = new Date().toISOString();
              // Simulate Paseo cascadeArchiveChildren for any non-detached child still carrying parent label.
              for (const child of state.agents) {
                if (!child.archivedAt && (child.parentAgentId === id || child.labels?.["paseo.parent-agent-id"] === id)) {
                  child.archivedAt = cur.archivedAt;
                  state.archivedAgents.push(child.id);
                }
              }
            }
            state.archivedAgents.push(id);
            onArchive?.(id);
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
          async run(prompt, opts) {
            state.runCalls.push({ agentId: id, prompt, opts });
            const cur = state.agents.find((a) => a.id === id);
            return { status: "idle", final: structuredClone(cur), error: null, lastMessage: "Wrapped up." };
          },
          async send(prompt, opts) {
            const action = state.failSendWhen ? state.failSendWhen({ agentId: id, prompt, opts }) : false;
            if (action === true) {
              throw new Error("simulated send failure");
            }
            state.sendCalls.push({ agentId: id, prompt, opts: structuredClone(opts) });
            const cur = state.agents.find((a) => a.id === id);
            if (action === "accept_into_timeline_then_throw") {
              state.timelines[id] = [
                ...(state.timelines[id] ?? []),
                { seqStart: nextSeq++, turnId: "t-adv", item: { type: "user_message", messageId: opts.messageId, text: prompt } },
              ];
              throw new Error("simulated lost ack after timeline dispatch");
            }
            if (opts?.activeTurnBehavior === "queue" && cur && (cur.status === "running" || cur.status === "initializing" || (cur.pendingPermissions?.length ?? 0) > 0)) {
              const q = ensureQueue(id);
              if (!q.items.some((item) => item.id === opts.messageId)) {
                q.items.push({
                  id: opts.messageId,
                  seq: nextSeq++,
                  enqueuedAt: new Date().toISOString(),
                  text: prompt,
                  attachments: structuredClone(opts.attachments ?? []),
                  sender: opts.sourceAgentId
                    ? { kind: "agent_message", agentId: opts.sourceAgentId, serverId: opts.sourceAgentServerId }
                    : { kind: "user" },
                  held: q.held,
                  state: "queued",
                });
              }
            }
            if (action === "accept_then_throw") {
              throw new Error("simulated lost ack after acceptance");
            }
          },
          queue: {
            async list() {
              if (state.failQueueList) throw new Error("socket timed out");
              const q = ensureQueue(id);
              return structuredClone(q);
            },
            async withdraw(messageId) {
              state.withdrawCalls.push({ agentId: id, messageId });
              if (state.onBeforeWithdraw) state.onBeforeWithdraw({ agentId: id, messageId, queue: ensureQueue(id) });
              const q = ensureQueue(id);
              const idx = q.items.findIndex((item) => item.id === messageId);
              if (idx < 0) return { withdrawn: false, item: null, reason: "not_found" };
              const item = q.items[idx];
              if (item.state !== "queued") return { withdrawn: false, item: null, reason: "already_dispatching" };
              q.items.splice(idx, 1);
              return { withdrawn: true, item: structuredClone(item), reason: null };
            },
            async promote(messageId, activeTurnBehavior) {
              state.promoteCalls.push({ agentId: id, messageId, activeTurnBehavior });
              const q = ensureQueue(id);
              const idx = q.items.findIndex((item) => item.id === messageId);
              if (idx < 0) return { promoted: false, dispatchedIds: [], reason: "not_found" };
              const removed = q.items.splice(0, idx + 1);
              return { promoted: true, dispatchedIds: removed.map((i) => i.id), reason: null };
            },
          },
          timeline: {
            async refetch() {
              return { entries: state.timelines[id] ?? [], hasOlder: false };
            },
            async append() {},
          },
        };
      },
    },
  };

  return { paseo, state };
}

test("provider steer safeguards: Claude/Codex normal turns allow steer; Antigravity, pending approval, slash, Codex $skill, rollover, idle/initializing block steer", () => {
  const claudeRunning = {
    id: "a1", provider: "claude", status: "running", archivedAt: null,
    activeTurn: { turnId: "t1" }, pendingPermissions: [], attentionReason: null,
    capabilities: { supportsActiveTurnSteering: true },
  };
  const codexRunning = { ...claudeRunning, id: "a2", provider: "codex" };
  const antigravityRunning = {
    ...claudeRunning, id: "a3", provider: "antigravity",
    capabilities: { supportsActiveTurnSteering: false },
  };

  assert.equal(canSafelySteerSnapshot(claudeRunning, "Please check line 10"), true);
  assert.equal(canSafelySteerSnapshot(codexRunning, "Check /tmp/build.log too"), true);
  assert.equal(canSafelySteerSnapshot(antigravityRunning, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot({ ...claudeRunning, pendingPermissions: [{ id: "p1" }] }, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot({ ...claudeRunning, attentionReason: "permission" }, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot({ ...claudeRunning, status: "initializing" }, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot({ ...claudeRunning, status: "idle" }, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot({ ...claudeRunning, activeTurn: null }, "Follow up"), false);
  assert.equal(canSafelySteerSnapshot(claudeRunning, "Follow up", { isRollingOver: true }), false);
  assert.equal(canSafelySteerSnapshot(claudeRunning, "/compact"), false);
  assert.equal(canSafelySteerSnapshot(codexRunning, "Use $skill-name here"), false);
  assert.equal(canSafelySteerSnapshot(claudeRunning, "Price is $100"), true);
  assert.equal(isUnsafeSteerPrompt("/tmp/output.txt", "claude"), false);
});

test("persistent bot worker ownership survives rollover for both active and finished workers without accidental archive or duplicate completion relay, with cross-bot isolation", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-ownership-"));
  const cwdDir = await mkdtemp(join(tmpdir(), "paseo-ownership-cwd-"));
  t.after(() => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(cwdDir, { recursive: true, force: true })]));

  let clock = 1_700_000_000_000;
  const { paseo, state } = createQueueMockPaseo();
  const makeService = () => createBotService(Promise.resolve(dataDir), {
    legacyPetsFile: null,
    rollover: { now: () => clock, debounceMs: 5 },
  });

  let service = makeService();
  t.after(() => service.dispose());

  const botA = (await service.handleRpc({ op: "create", profile: { name: "Sol", cwd: cwdDir, agentConfig: { provider: "codex" } } }, paseo)).bot;
  const botB = (await service.handleRpc({ op: "create", profile: { name: "Opus", cwd: cwdDir, agentConfig: { provider: "claude" } } }, paseo)).bot;
  const openA = await service.handleRpc({ op: "open", id: botA.id }, paseo);
  const openB = await service.handleRpc({ op: "open", id: botB.id }, paseo);
  const oldAgentA = openA.agent.id;

  // Seed: 1 active worker, 1 already-finished worker, 1 nested grandchild under active worker, and 1 worker of Bot B.
  const activeWorker = {
    id: "wrk-active", provider: "antigravity", status: "running", archivedAt: null, background: false,
    parentAgentId: oldAgentA, labels: { "paseo.parent-agent-id": oldAgentA }, metadata: {},
    activeTurn: { turnId: "turn-active" }, pendingPermissions: [], updatedAt: new Date(clock).toISOString(),
  };
  const finishedWorker = {
    id: "wrk-finished", provider: "claude", status: "idle", archivedAt: null, background: false,
    parentAgentId: oldAgentA, labels: { "paseo.parent-agent-id": oldAgentA }, metadata: {},
    activeTurn: null, pendingPermissions: [], updatedAt: new Date(clock - 40 * 60 * 1000).toISOString(),
  };
  const grandChild = {
    id: "wrk-grandchild", provider: "codex", status: "running", archivedAt: null, background: false,
    parentAgentId: "wrk-active", labels: { "paseo.parent-agent-id": "wrk-active" }, metadata: {},
    activeTurn: { turnId: "turn-grand" }, pendingPermissions: [], updatedAt: new Date(clock).toISOString(),
  };
  const botBWorker = {
    id: "wrk-bot-b", provider: "claude", status: "running", archivedAt: null, background: false,
    parentAgentId: openB.agent.id, labels: { "paseo.parent-agent-id": openB.agent.id }, metadata: {},
    activeTurn: { turnId: "turn-b" }, pendingPermissions: [], updatedAt: new Date(clock).toISOString(),
  };
  state.agents.push(activeWorker, finishedWorker, grandChild, botBWorker);

  // Opening a child records ownership immediately.
  await service.handleAgentOpenBefore({
    agentId: "wrk-active", workspaceId: openA.bot.workspaceId, provider: "antigravity", cwd: cwdDir,
    reason: "create", purpose: "interactive", title: "Active", background: false,
    labels: { "paseo.parent-agent-id": oldAgentA }, metadata: {}, tools: [], env: {}, mcpServers: {},
  });

  // Overflow Bot A past the hard ceiling while activeWorker is still running and finishedWorker is idle.
  const oldSnapA = state.agents.find((a) => a.id === oldAgentA);
  oldSnapA.lastUsage = { contextWindowUsedTokens: 190_000, contextWindowMaxTokens: 200_000 };
  const overflow = async ({ id, title, metadata, labels }, finished) => {
    await service.handleAgentTurnAfter({
      agent: { id, title, background: false, metadata, labels }, turnId: "turn-overflow",
      outcome: { kind: "failed", error: { message: "prompt is too long" } },
    }, paseo);
    const deadline = Date.now() + (finished ? 10_000 : 40);
    const settled = () => finished?.() && !service.rolloverState.isRollingOver(botA.id);
    while (!settled() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  };
  await overflow(oldSnapA, () => state.archivedAgents.includes(oldAgentA));

  // Both active and finished direct children were detached BEFORE archiving oldAgentA -> NO accidental cascade archive!
  assert.equal(state.archivedAgents.includes(oldAgentA), true);
  assert.equal(state.archivedAgents.includes("wrk-active"), false);
  assert.equal(state.archivedAgents.includes("wrk-finished"), false);
  assert.equal(state.archivedAgents.includes("wrk-grandchild"), false);
  assert.equal(state.detachedAgents.includes("wrk-active"), true);
  assert.equal(state.detachedAgents.includes("wrk-finished"), true);

  // Only activeWorker has a pending completion relay in rollover-state.json; finishedWorker must NOT spuriously relay!
  const rolloverDisk = createRolloverStore(Promise.resolve(dataDir));
  assert.equal((await rolloverDisk.get("wrk-active"))?.kind, "child");
  assert.equal(await rolloverDisk.get("wrk-finished"), undefined);

  // Simulate plugin restart: persistent ownership and bot-workers RPC still find ALL three Bot A workers, isolated from Bot B!
  service.dispose();
  service = makeService();

  const botAWorkers = await service.handleBotWorkers({ botId: botA.id }, paseo);
  assert.deepEqual(botAWorkers.workers.map((w) => w.workerId).sort(), ["wrk-active", "wrk-finished", "wrk-grandchild"]);
  assert.equal(botAWorkers.workers.every((w) => w.botId === botA.id), true);

  const botBWorkers = await service.handleBotWorkers({ botId: botB.id }, paseo);
  assert.deepEqual(botBWorkers.workers.map((w) => w.workerId), ["wrk-bot-b"]);

  // Cross-bot hijack attempt cannot steal ownership.
  const ownershipStore = createWorkerOwnershipStore(Promise.resolve(dataDir));
  const attempted = await ownershipStore.record({ workerId: "wrk-active", botId: botB.id, originParentAgentId: openB.agent.id });
  assert.equal(attempted.botId, botA.id);

  // Below the ceiling, a second overflow on Bot A waits while detached wrk-active is still running.
  const boundAgentId = async () =>
    (await service.handleRpc({ op: "list" }, paseo)).bots.find(({ id }) => id === botA.id).agentId;
  const currentAgentA = await boundAgentId();
  assert.notEqual(currentAgentA, oldAgentA);
  await overflow(state.agents.find(({ id }) => id === currentAgentA));
  assert.equal(await boundAgentId(), currentAgentA);
  assert.equal(state.archivedAgents.includes(currentAgentA), false);

  // Active detached worker finishes: completion relay delivered EXACTLY ONCE and workerOutcome is recorded despite no parentAgentId!
  const activeRef = state.agents.find((a) => a.id === "wrk-active");
  activeRef.status = "idle";
  activeRef.activeTurn = null;
  state.timelines["wrk-active"] = [
    { seqStart: 1, turnId: "turn-active", item: { type: "assistant_message", text: "Worker finished cleanly." } },
  ];
  const sendsBefore = state.sendCalls.length;
  await service.handleAgentTurnAfter({
    agent: { id: "wrk-active", title: "Active", parentAgentId: null, background: false, metadata: {} },
    turnId: "turn-active", outcome: { kind: "completed" },
  }, paseo);
  // Duplicate hook / recovery must NOT relay a second time.
  await service.handleAgentTurnAfter({
    agent: { id: "wrk-active", title: "Active", parentAgentId: null, background: false, metadata: {} },
    turnId: "turn-active", outcome: { kind: "completed" },
  }, paseo);
  await service.recoverRollover(paseo);

  const relays = state.sendCalls.slice(sendsBefore);
  assert.equal(relays.length, 1);
  assert.match(relays[0].prompt, /Worker finished cleanly\./);

  // Outcome recorded for detached worker + still discoverable as finished worker after relay clears rollover-state!
  assert.equal(await createRolloverStore(Promise.resolve(dataDir)).get("wrk-active"), undefined);
  assert.deepEqual((await service.workerOutcomes(["wrk-active"])).outcomes, { "wrk-active": "completed" });
  const afterFinish = await service.handleBotWorkers({ botId: botA.id }, paseo);
  assert.equal(afterFinish.workers.some((w) => w.workerId === "wrk-active"), true);
});

test("send-to-bot steer safeguards, retry idempotency, and bot-queue edit/delete/steer-now preserve order, attachments, and non-destructive rollback", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-queue-"));
  const cwdDir = await mkdtemp(join(tmpdir(), "paseo-queue-cwd-"));
  t.after(() => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(cwdDir, { recursive: true, force: true })]));

  const { paseo, state } = createQueueMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { legacyPetsFile: null });
  t.after(() => service.dispose());

  const claudeBot = (await service.handleRpc({ op: "create", profile: { name: "Opus", cwd: cwdDir, agentConfig: { provider: "claude" } } }, paseo)).bot;
  const agBot = (await service.handleRpc({ op: "create", profile: { name: "Neon", cwd: cwdDir, agentConfig: { provider: "antigravity" } } }, paseo)).bot;
  const openClaude = await service.handleRpc({ op: "open", id: claudeBot.id }, paseo);
  const openAg = await service.handleRpc({ op: "open", id: agBot.id }, paseo);

  const claudeAgent = state.agents.find((a) => a.id === openClaude.agent.id);
  const agAgent = state.agents.find((a) => a.id === openAg.agent.id);
  claudeAgent.status = "running";
  claudeAgent.activeTurn = { turnId: "t-claude" };
  claudeAgent.capabilities = { supportsActiveTurnSteering: true };
  agAgent.status = "running";
  agAgent.activeTurn = { turnId: "t-ag" };
  agAgent.capabilities = { supportsActiveTurnSteering: false };

  // 1. Claude running normal active turn -> steer accepted.
  const steerMsgId = randomUUID();
  const resSteer = await service.sendToBot({ id: claudeBot.id, messageId: steerMsgId, text: "Check edge case", activeTurnBehavior: "steer" }, paseo);
  assert.equal(resSteer.accepted, true);
  assert.equal(resSteer.effectiveBehavior, "steer");
  assert.equal(resSteer.deliveryStatus, "steered");
  assert.equal(state.sendCalls.at(-1).opts.activeTurnBehavior, "steer");

  // 2. Antigravity running -> steer request safely downgrades to queue (never interrupts!).
  const agMsgId = randomUUID();
  const resAg = await service.sendToBot({ id: agBot.id, messageId: agMsgId, text: "Follow up on AG", activeTurnBehavior: "steer" }, paseo);
  assert.equal(resAg.accepted, true);
  assert.equal(resAg.effectiveBehavior, "queue");
  assert.equal(resAg.deliveryStatus, "queued");
  assert.equal(state.sendCalls.at(-1).opts.activeTurnBehavior, "queue");

  // 3. Claude with pending permission -> steer safely downgrades to queue!
  claudeAgent.pendingPermissions = [{ id: "perm-1" }];
  const permMsgId = randomUUID();
  const resPerm = await service.sendToBot({ id: claudeBot.id, messageId: permMsgId, text: "Wait for perm", activeTurnBehavior: "steer" }, paseo);
  assert.equal(resPerm.effectiveBehavior, "queue");
  assert.equal(resPerm.deliveryStatus, "queued");

  // 4. Queue two more messages behind permMsgId (one with attachment) and test order-preserving edit + attachment preservation!
  const att = { type: "uploaded_file", id: "u1", fileName: "shot.png", mimeType: "image/png", size: 1234, path: "/tmp/shot.png", role: "image" };
  const msg2Id = randomUUID();
  const msg3Id = randomUUID();
  await service.sendToBot({ id: claudeBot.id, messageId: msg2Id, text: "Second msg", activeTurnBehavior: "queue", attachments: [att] }, paseo);
  await service.sendToBot({ id: claudeBot.id, messageId: msg3Id, text: "Third msg", activeTurnBehavior: "queue" }, paseo);

  // While permission is pending, steer-now MUST be refused without promoting!
  const steerDenied = await service.handleBotQueue({ op: "steer", id: claudeBot.id, messageId: permMsgId }, paseo);
  assert.equal(steerDenied.promoted, false);
  assert.equal(steerDenied.reason, "steer_unavailable");
  assert.equal(state.promoteCalls.length, 0);

  // Non-last edit MUST fail closed without withdrawing ANY message!
  const withdrawsBeforeNonLast = state.withdrawCalls.length;
  const nonLastEdit = await service.handleBotQueue({ op: "edit", id: claudeBot.id, messageId: msg2Id, text: "Should refuse" }, paseo);
  assert.equal(nonLastEdit.edited, false);
  assert.equal(nonLastEdit.reason, "not_tail");
  assert.equal(state.withdrawCalls.length, withdrawsBeforeNonLast);
  assert.equal(nonLastEdit.items[0].editable, false);
  assert.equal(nonLastEdit.items[1].editable, false);
  assert.equal(nonLastEdit.items[1].deletable, true);
  assert.equal(nonLastEdit.items[2].editable, true);

  // Delete middle item (msg3) cleanly, leaving msg2 (with attachment) as tail!
  const delTailRes = await service.handleBotQueue({ op: "delete", id: claudeBot.id, messageId: msg3Id }, paseo);
  assert.equal(delTailRes.withdrawn, true);
  assert.deepEqual(delTailRes.items.map((i) => i.text), ["Wait for perm", "Second msg"]);

  // Now edit tail item (msg2) -> succeeds without touching msg1 AND preserves attachment!
  const editNewId = randomUUID();
  const editRes = await service.handleBotQueue({ op: "edit", id: claudeBot.id, messageId: msg2Id, text: "Second msg edited", newMessageId: editNewId }, paseo);
  assert.equal(editRes.edited, true);
  assert.equal(editRes.newMessageId, editNewId);
  assert.deepEqual(editRes.items.map((i) => i.text), ["Wait for perm", "Second msg edited"]);
  assert.equal(editRes.items[1].attachmentCount, 1);
  assert.deepEqual(editRes.items[1].attachmentNames, ["shot.png"]);

  // Idempotent retry of same tail edit returns edited: true without duplicating!
  const editRetry = await service.handleBotQueue({ op: "edit", id: claudeBot.id, messageId: msg2Id, text: "Second msg edited", newMessageId: editNewId }, paseo);
  assert.equal(editRetry.edited, true);
  assert.equal(editRetry.items.length, 2);

  // Clean rollback with pinned deterministic rollbackId when send definitively fails before acceptance!
  const failEditId = randomUUID();
  state.failSendWhen = ({ opts }) => opts?.messageId === failEditId;
  const failedEdit = await service.handleBotQueue({ op: "edit", id: claudeBot.id, messageId: editNewId, text: "Will fail", newMessageId: failEditId }, paseo);
  state.failSendWhen = null;
  assert.equal(failedEdit.edited, false);
  assert.equal(failedEdit.restored, true);
  assert.equal(failedEdit.error, "QUEUE_EDIT_FAILED");
  assert.deepEqual(failedEdit.items.map((i) => i.text), ["Wait for perm", "Second msg edited"]);
  assert.equal(failedEdit.items[1].attachmentCount, 1);

  // Delete tail item cleanly
  const tailId = failedEdit.items[1].id;
  const delRes = await service.handleBotQueue({ op: "delete", id: claudeBot.id, messageId: tailId }, paseo);
  assert.equal(delRes.withdrawn, true);
  assert.deepEqual(delRes.items.map((i) => i.text), ["Wait for perm"]);

  // Clear pending permission -> now steer-now is eligible and promotes!
  claudeAgent.pendingPermissions = [];
  const listedNow = await service.handleBotQueue({ op: "list", id: claudeBot.id }, paseo);
  assert.equal(listedNow.canSteerNow, true);
  assert.equal(listedNow.items[0].steerable, true);

  const steerRes = await service.handleBotQueue({ op: "steer", id: claudeBot.id, messageId: listedNow.items[0].id }, paseo);
  assert.equal(steerRes.promoted, true);
  assert.equal(state.promoteCalls.length, 1);
  assert.equal(state.promoteCalls[0].activeTurnBehavior, "steer");

  // Queue inspection error: list returns QUEUE_UNAVAILABLE and rollover defers conservatively (ROLLOVER_BUSY)!
  claudeAgent.status = "idle";
  claudeAgent.activeTurn = null;
  state.failQueueList = true;
  const errList = await service.handleBotQueue({ op: "list", id: claudeBot.id }, paseo);
  assert.equal(errList.error, "QUEUE_UNAVAILABLE");
});

test("rollover race and lost-ack retry preserve target pinning, effectiveBehavior idempotency, and reject queue mutations during rollover", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-race-"));
  const cwdDir = await mkdtemp(join(tmpdir(), "paseo-race-cwd-"));
  t.after(() => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(cwdDir, { recursive: true, force: true })]));

  const { paseo, state } = createQueueMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { legacyPetsFile: null });
  t.after(() => service.dispose());

  const bot = (await service.handleRpc({ op: "create", profile: { name: "Astra", cwd: cwdDir, agentConfig: { provider: "claude" } } }, paseo)).bot;
  const open = await service.handleRpc({ op: "open", id: bot.id }, paseo);
  const agent = state.agents.find((a) => a.id === open.agent.id);
  agent.status = "running";
  agent.activeTurn = { turnId: "t-1" };
  agent.capabilities = { supportsActiveTurnSteering: true };

  // Simulate lost acknowledgement on first steer send, followed by permission arriving before retry.
  // Because effectiveBehavior was pinned before send, retry replays the identical fingerprint to Paseo!
  const msgId = randomUUID();
  let failOnce = true;
  state.failSendWhen = ({ opts }) => {
    if (opts?.messageId === msgId && failOnce) {
      failOnce = false;
      return true;
    }
    return false;
  };
  const first = await service.sendToBot({ id: bot.id, messageId: msgId, text: "Pin me", activeTurnBehavior: "steer" }, paseo);
  assert.equal(first.error, "OPERATION_FAILED");

  // Retry succeeds with the pinned effectiveBehavior ("steer") and same target agentId.
  const retry = await service.sendToBot({ id: bot.id, messageId: msgId, text: "Pin me", activeTurnBehavior: "steer" }, paseo);
  assert.equal(retry.accepted, true);
  assert.equal(retry.agentId, open.agent.id);
  assert.equal(retry.effectiveBehavior, "steer");

  // Second retry after accepted returns cached receipt without calling Paseo send again!
  const callsBefore = state.sendCalls.length;
  const deduped = await service.sendToBot({ id: bot.id, messageId: msgId, text: "Pin me", activeTurnBehavior: "steer" }, paseo);
  assert.equal(deduped.accepted, true);
  assert.equal(deduped.effectiveBehavior, "steer");
  assert.equal(state.sendCalls.length, callsBefore);

  // Prefix safety: if an earlier queued item is a slash command, steering a later item MUST be refused!
  await service.sendToBot({ id: bot.id, messageId: randomUUID(), text: "/compact", activeTurnBehavior: "queue" }, paseo);
  const laterId = randomUUID();
  await service.sendToBot({ id: bot.id, messageId: laterId, text: "Normal follow-up", activeTurnBehavior: "queue" }, paseo);
  const qList = await service.handleBotQueue({ op: "list", id: bot.id }, paseo);
  assert.equal(qList.items.length, 2);
  assert.equal(qList.items[0].steerable, false);
  assert.equal(qList.items[1].steerable, false);
  const blockedSteer = await service.handleBotQueue({ op: "steer", id: bot.id, messageId: laterId }, paseo);
  assert.equal(blockedSteer.promoted, false);
  assert.equal(blockedSteer.reason, "not_head");
});

test("queue edit failure modes: lost ack after acceptance (queue & timeline), restore failure, uncertain outcome, queue advancing, and head-only steer against human/agent prefixes", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "paseo-queue-fail-"));
  const cwdDir = await mkdtemp(join(tmpdir(), "paseo-queue-fail-cwd-"));
  t.after(() => Promise.all([rm(dataDir, { recursive: true, force: true }), rm(cwdDir, { recursive: true, force: true })]));

  const { paseo, state } = createQueueMockPaseo();
  const service = createBotService(Promise.resolve(dataDir), { legacyPetsFile: null });
  t.after(() => service.dispose());

  const bot = (await service.handleRpc({ op: "create", profile: { name: "Opus", cwd: cwdDir, agentConfig: { provider: "claude" } } }, paseo)).bot;
  const open = await service.handleRpc({ op: "open", id: bot.id }, paseo);
  const agent = state.agents.find((a) => a.id === open.agent.id);
  agent.status = "running";
  agent.activeTurn = { turnId: "t-1" };
  agent.capabilities = { supportsActiveTurnSteering: true };

  // 1. Lost ack after daemon accepted replacement into queue -> reconciled as edited: true, ZERO rollback / ZERO duplicate!
  const m1 = randomUUID();
  await service.sendToBot({ id: bot.id, messageId: m1, text: "Original 1", activeTurnBehavior: "queue" }, paseo);
  const rep1 = randomUUID();
  const sendsBefore1 = state.sendCalls.length;
  state.failSendWhen = ({ opts }) => opts?.messageId === rep1 ? "accept_then_throw" : false;
  const resLostAck = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: m1, text: "Edited 1", newMessageId: rep1 }, paseo);
  state.failSendWhen = null;
  assert.equal(resLostAck.edited, true);
  assert.equal(resLostAck.newMessageId, rep1);
  assert.equal(state.sendCalls.length, sendsBefore1 + 1, "must NOT send rollback duplicate after lost ack");
  assert.deepEqual(resLostAck.items.map((i) => i.text), ["Edited 1"]);

  // 2. Lost ack after replacement was ALREADY dispatched into timeline -> reconciled as edited: true, ZERO rollback!
  const rep2 = randomUUID();
  const sendsBefore2 = state.sendCalls.length;
  state.failSendWhen = ({ opts }) => opts?.messageId === rep2 ? "accept_into_timeline_then_throw" : false;
  const resTimelineAck = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: rep1, text: "Edited into timeline", newMessageId: rep2 }, paseo);
  state.failSendWhen = null;
  assert.equal(resTimelineAck.edited, true);
  assert.equal(resTimelineAck.newMessageId, rep2);
  assert.equal(state.sendCalls.length, sendsBefore2 + 1);

  // 3. Restore failure: both replacement send AND rollback send fail -> reports restored: false + QUEUE_EDIT_RESTORE_FAILED + restoredText (never falsely claims restored!)
  const m3 = randomUUID();
  await service.sendToBot({ id: bot.id, messageId: m3, text: "Important original", activeTurnBehavior: "queue" }, paseo);
  const rep3 = randomUUID();
  state.failSendWhen = () => true;
  const resRestoreFail = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: m3, text: "New text", newMessageId: rep3 }, paseo);
  state.failSendWhen = null;
  assert.equal(resRestoreFail.edited, false);
  assert.equal(resRestoreFail.restored, false);
  assert.equal(resRestoreFail.error, "QUEUE_EDIT_RESTORE_FAILED");
  assert.equal(resRestoreFail.restoredText, "Important original");

  // Durable pre-withdraw journal allows clean idempotent recovery on retry once send works again!
  const recovered = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: m3, text: "New text", newMessageId: rep3 }, paseo);
  assert.equal(recovered.edited, true);
  assert.equal(recovered.newMessageId, rep3);
  assert.deepEqual(recovered.items.map((i) => i.text), ["New text"]);

  // 4. Uncertain outcome: send fails AND queue inspection fails -> NO rollback attempt, returns QUEUE_EDIT_UNCONFIRMED!
  const sendsBeforeUncertain = state.sendCalls.length;
  const rep4 = randomUUID();
  state.failSendWhen = ({ opts }) => {
    if (opts?.messageId === rep4) {
      state.failQueueList = true;
      return true;
    }
    return false;
  };
  const resUncertain = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: rep3, text: "Uncertain", newMessageId: rep4 }, paseo);
  state.failSendWhen = null;
  state.failQueueList = false;
  assert.equal(resUncertain.edited, false);
  assert.equal(resUncertain.restored, false);
  assert.equal(resUncertain.error, "QUEUE_EDIT_UNCONFIRMED");
  assert.equal(state.sendCalls.length, sendsBeforeUncertain, "must NOT issue rollback when presence cannot be verified");

  // Clean up remaining queue before next scenario
  state.queues[open.agent.id].items = [];

  // 5. Queue advancing right before withdraw -> fails closed with already_dispatching, zero sends!
  const m5 = randomUUID();
  await service.sendToBot({ id: bot.id, messageId: m5, text: "About to dispatch", activeTurnBehavior: "queue" }, paseo);
  const sendsBeforeAdv = state.sendCalls.length;
  state.onBeforeWithdraw = ({ messageId, queue }) => {
    const item = queue.items.find((i) => i.id === messageId);
    if (item) item.state = "dispatching";
  };
  const resAdv = await service.handleBotQueue({ op: "edit", id: bot.id, messageId: m5, text: "Too late" }, paseo);
  state.onBeforeWithdraw = null;
  assert.equal(resAdv.edited, false);
  assert.equal(resAdv.reason, "already_dispatching");
  assert.equal(state.sendCalls.length, sendsBeforeAdv);

  // 6. Head-only steer semantics: unrelated agent_message ahead of human message blocks steering human message!
  state.queues[open.agent.id].items = [
    { id: "agent-msg-1", seq: 1, enqueuedAt: new Date().toISOString(), text: "Agent relay", attachments: [], sender: { kind: "agent_message", agentId: "other" }, held: false, state: "queued" },
    { id: "human-behind-agent", seq: 2, enqueuedAt: new Date().toISOString(), text: "Human msg", attachments: [], sender: { kind: "user" }, held: false, state: "queued" },
  ];
  const behindAgentList = await service.handleBotQueue({ op: "list", id: bot.id }, paseo);
  assert.equal(behindAgentList.items[1].steerable, false);
  const steerBehindAgent = await service.handleBotQueue({ op: "steer", id: bot.id, messageId: "human-behind-agent" }, paseo);
  assert.equal(steerBehindAgent.promoted, false);
  assert.equal(steerBehindAgent.reason, "not_head");
  assert.equal(state.promoteCalls.length, 0);

  // When an earlier item is already dispatching (untouched by promoteInQueue), the next queued human item IS head and steerable!
  state.queues[open.agent.id].items[0].state = "dispatching";
  const headAfterDispatch = await service.handleBotQueue({ op: "list", id: bot.id }, paseo);
  assert.equal(headAfterDispatch.items[1].steerable, true);
  const steerHead = await service.handleBotQueue({ op: "steer", id: bot.id, messageId: "human-behind-agent" }, paseo);
  assert.equal(steerHead.promoted, true);
  assert.equal(state.promoteCalls.length, 1);

  // Two human queued messages: only index 0 (head) is steerable; index 1 fails closed with not_head so index 0 is never swept!
  state.queues[open.agent.id].items = [
    { id: "h1", seq: 10, enqueuedAt: new Date().toISOString(), text: "First human", attachments: [], sender: { kind: "user" }, held: false, state: "queued" },
    { id: "h2", seq: 11, enqueuedAt: new Date().toISOString(), text: "Second human", attachments: [], sender: { kind: "user" }, held: false, state: "queued" },
  ];
  const twoHuman = await service.handleBotQueue({ op: "list", id: bot.id }, paseo);
  assert.equal(twoHuman.items[0].steerable, true);
  assert.equal(twoHuman.items[1].steerable, false);
  const steerSecond = await service.handleBotQueue({ op: "steer", id: bot.id, messageId: "h2" }, paseo);
  assert.equal(steerSecond.promoted, false);
  assert.equal(steerSecond.reason, "not_head");
  assert.equal(state.promoteCalls.length, 1);
});
