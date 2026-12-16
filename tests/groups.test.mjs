import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotService } from "../index.server.ts";
import { buildRouterPrompt, parseRouterOutput } from "../server/group-router.ts";
import { plannedGroupMemberAgentId } from "../server/group-store.ts";
import { GROUP_UNSEEN_MAX_MESSAGES } from "../server/groups.ts";
import { botRpc, botWorkersRpc } from "../shared/bots.ts";
import {
  GROUP_ID_LABEL_KEY,
  GROUP_ID_METADATA_KEY,
  GROUP_MEMBER_METADATA_KEY,
  GROUP_SCREEN_ID,
  groupsRpc,
} from "../shared/groups.ts";

function createGroupMockPaseo() {
  let wsSeq = 0;
  let agtSeq = 0;
  const state = {
    workspaces: [],
    agents: [],
    archivedAgents: [],
    reloaded: [],
    sent: [],
    withdrawn: [],
    cancelled: [],
    timelines: new Map(),
    failCreateCount: 0,
    failSendAgents: new Set(),
    loseNextSendAck: new Set(),
    beforeSendAck: null,
    beforeTimelineRead: null,
    failTimelines: new Set(),
    queues: new Map(),
    resumePrompt: undefined,
  };

  const providers = {
    async listAvailable() { return { providers: [{ provider: "claude", available: true }] }; },
    async listModels() {
      return {
        models: [
          { id: "claude-opus-5-5", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
          { id: "claude-sonnet-5-5", label: "Sonnet", thinkingOptions: [{ id: "medium", label: "Medium" }] },
        ],
      };
    },
    async listModes() { return { modes: [{ id: "bypassPermissions", label: "Bypass" }] }; },
  };

  function workspaceHandle(id) {
    return {
      id,
      async refresh() {
        const ws = state.workspaces.find((w) => w.id === id);
        return ws ? structuredClone(ws) : null;
      },
      async archive() { return { archivedAt: null }; },
      agents: {
        async create(opts) {
          if (state.failCreateCount > 0) {
            state.failCreateCount -= 1;
            throw new Error("TRANSIENT_CREATE_ERROR");
          }
          const ws = state.workspaces.find((w) => w.id === id);
          const [provider, model] = String(opts.config.provider).split("/");
          const agent = {
            id: opts.agentId ?? `agt_${++agtSeq}`,
            workspaceId: id,
            cwd: ws.workspaceDirectory,
            title: opts.title,
            provider,
            model: model ?? null,
            thinkingOptionId: opts.config.thinkingOptionId ?? null,
            currentModeId: opts.config.modeId ?? null,
            status: "idle",
            background: false,
            archivedAt: null,
            pendingPermissions: [],
            updatedAt: new Date().toISOString(),
            metadata: structuredClone(opts.metadata ?? {}),
            labels: structuredClone(opts.labels ?? {}),
          };
          state.agents.push(agent);
          return { id: agent.id };
        },
      },
    };
  }

  const paseo = {
    hosts: { async list() { return { self: { serverId: "srv_test" }, hosts: [] }; } },
    providers,
    config: { async get() { return { requestId: "r", config: { resumePrompt: state.resumePrompt } }; } },
    workspaces: {
      async list() {
        return { entries: state.workspaces.map((w) => structuredClone(w)), pageInfo: { nextCursor: null } };
      },
      async create(opts) {
        const ws = {
          id: `wks_${++wsSeq}`,
          workspaceDirectory: opts.source.path,
          title: opts.title,
          background: Boolean(opts.background),
          archivingAt: null,
          pinnedAt: null,
          metadata: structuredClone(opts.metadata ?? {}),
        };
        state.workspaces.push(ws);
        return workspaceHandle(ws.id);
      },
      ref: workspaceHandle,
    },
    agents: {
      async list() {
        return {
          entries: state.agents.map((agent) => ({ agent: structuredClone(agent) })),
          pageInfo: { nextCursor: null },
        };
      },
      ref(id) {
        return {
          id,
          async refresh() {
            const a = state.agents.find((x) => x.id === id);
            return a ? { agent: structuredClone(a) } : null;
          },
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
          async send(text, opts) {
            if (state.failSendAgents.has(id)) throw new Error("AGENT_UNAVAILABLE");
            state.sent.push({ agentId: id, text, opts: structuredClone(opts ?? {}) });
            await state.beforeSendAck?.(id, opts);
            if (state.loseNextSendAck.delete(id)) {
              throw Object.assign(new Error("Timed out waiting for send acknowledgement"), { code: "DAEMON_REQUEST_TIMEOUT" });
            }
          },
          queue: {
            async list() { return { items: structuredClone(state.queues.get(id) ?? []) }; },
            async withdraw(messageId) {
              state.withdrawn.push({ agentId: id, messageId });
              const items = state.queues.get(id) ?? [];
              const item = items.find((entry) => entry.id === messageId && entry.state === "queued");
              if (!item) return { withdrawn: false, reason: "not_found" };
              state.queues.set(id, items.filter((entry) => entry.id !== messageId));
              return { withdrawn: true, item };
            },
          },
          timeline: {
            async refetch() {
              await state.beforeTimelineRead?.(id);
              if (state.failTimelines.has(id)) throw new Error("TIMELINE_UNAVAILABLE");
              return { entries: structuredClone(state.timelines.get(id) ?? []) };
            },
          },
        };
      },
    },
  };

  function pushTurnTimeline(agentId, turnId, messageId, assistantText, withToolCall = false) {
    const entries = state.timelines.get(agentId) ?? [];
    let seq = entries.length + 1;
    if (messageId) {
      entries.push({ turnId, seqStart: seq++, item: { type: "user_message", text: "prompt", messageId } });
    }
    if (withToolCall) {
      entries.push({ turnId, seqStart: seq++, item: { type: "assistant_message", text: "Working on it..." } });
      entries.push({ turnId, seqStart: seq++, item: { type: "tool_call", title: "tool" } });
    }
    if (assistantText !== null) {
      entries.push({ turnId, seqStart: seq++, item: { type: "assistant_message", text: assistantText } });
    }
    state.timelines.set(agentId, entries);
  }

  return { paseo, state, pushTurnTimeline };
}

async function setupGroups(t, extraOptions = {}) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "bots-groups-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "bots-groups-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "bots-groups-cwd-")));
  t.after(() => Promise.all([dataDir, botsDir, workDir].map((d) => rm(d, { recursive: true, force: true, maxRetries: 5 }))));

  let clock = 10_000;
  const mock = createGroupMockPaseo();
  const routerCalls = [];
  let routerImpl = async (input) => [input.roster[0].memberId];

  const groupChangesList = [];
  const notificationsSent = [];
  const notifications = {
    async send(msg) {
      notificationsSent.push(structuredClone(msg));
      return { status: "sent", notificationId: `notif_${notificationsSent.length}` };
    },
  };

  const makeService = (override = {}) => {
    const svc = createBotService(Promise.resolve(dataDir), {
      botsDir,
      legacyPetsFile: null,
      now: () => ++clock,
      groupRouter: async (input, signal) => {
        routerCalls.push(structuredClone(input));
        return routerImpl(input, signal);
      },
      cancelAgent: async (agentId) => {
        mock.state.cancelled.push(agentId);
      },
      ...extraOptions,
      ...override,
    });
    svc.subscribeGroups(async (change) => { groupChangesList.push(change); });
    return svc;
  };

  const service = makeService();
  t.after(() => service.dispose());

  const createBot = async (name, rolePrompt = `${name} specialist`) => {
    const res = await service.handleRpc({
      op: "create",
      profile: { name, cwd: workDir, agentConfig: { provider: "claude" }, rolePrompt },
    }, mock.paseo);
    return res.bot;
  };

  const groupRpc = (input, svc = service) =>
    svc.handleGroups(groupsRpc.input.parse(input), mock.paseo, notifications);

  async function completeLatestSent(agentId, assistantText, opts = {}) {
    const sent = [...mock.state.sent].reverse().find((s) => s.agentId === agentId);
    assert.ok(sent, `Expected sent prompt for agent ${agentId}`);
    const turnId = opts.turnId ?? `turn_${mock.state.sent.indexOf(sent) + 1}_${Math.random().toString(36).slice(2, 7)}`;
    mock.pushTurnTimeline(agentId, turnId, opts.overrideMessageId ?? sent.opts.messageId, assistantText, opts.withToolCall);
    const agent = mock.state.agents.find((a) => a.id === agentId);
    await (opts.service ?? service).handleAgentTurnAfter({
      agent: { id: agentId, background: false, metadata: agent?.metadata ?? {}, labels: agent?.labels ?? {} },
      turnId,
      outcome: opts.outcome ?? { kind: "completed" },
    }, mock.paseo, notifications);
    return sent;
  }

  return {
    dataDir,
    botsDir,
    workDir,
    mock,
    service,
    makeService,
    createBot,
    groupRpc,
    completeLatestSent,
    routerCalls,
    setRouter: (fn) => { routerImpl = fn; },
    groupChangesList,
    notificationsSent,
    notifications,
  };
}

test("router prompt builder and output parser handle bounds and structured/fallback JSON", () => {
  const prompt = JSON.parse(buildRouterPrompt({
    roster: [
      { memberId: "m1", handle: "atlas", name: "Atlas", role: "R".repeat(300) },
      { memberId: "m2", handle: "nova", name: "Nova", role: "Reviewer" },
    ],
    recent: Array.from({ length: 8 }, (_, idx) => ({
      author: `Author ${idx}`,
      text: `msg-${idx}-` + "x".repeat(700),
    })),
    message: "Please check this.",
  }));
  assert.equal(prompt.roster[0].handle, "@atlas");
  assert.equal(prompt.roster[0].role.length, 200);
  assert.equal(prompt.recentMessages.length, 5);
  assert.equal(prompt.recentMessages[0].author, "Author 3");
  assert.equal(prompt.recentMessages[0].text.length, 600);

  assert.deepEqual(parseRouterOutput(JSON.stringify({ structured_output: { memberIds: ["m2"] } })), ["m2"]);
  assert.deepEqual(parseRouterOutput(JSON.stringify({ result: `Here: {"memberIds":["m1","m2"]}` })), ["m1", "m2"]);
  assert.throws(() => parseRouterOutput(JSON.stringify({ is_error: true })));
  assert.throws(() => parseRouterOutput(JSON.stringify({ result: "no json" })));
});

test("group lifecycle, validation, idempotency, archive/restore, and incremental log pagination", async (t) => {
  const { createBot, groupRpc, mock, groupChangesList } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const opus = await createBot("Opus");

  // Reject invalid names and non-distinct members.
  assert.equal((await groupRpc({ op: "create", groupId: "g-bad", name: "   ", botIds: [atlas.id, nova.id] })).error, "GROUP_NAME_INVALID");
  assert.equal((await groupRpc({ op: "create", groupId: "g-dup", name: "Dup", botIds: [atlas.id, atlas.id] })).error, "GROUP_INVALID_MEMBERS");

  // Create group with 2 bots; repeated create is idempotent.
  const created = await groupRpc({ op: "create", groupId: "grp-1", name: "  Launch   Crew ", botIds: [atlas.id, nova.id] });
  assert.equal(created.group.name, "Launch Crew");
  assert.equal(created.group.members.length, 2);
  assert.deepEqual(created.group.members.map((m) => m.handle), ["atlas", "nova"]);
  assert.equal(created.group.members[0].agentId, plannedGroupMemberAgentId("grp-1", created.group.members[0].memberId));
  assert.equal(created.group.latestSeq, 1);

  const agentCountAfterCreate = mock.state.agents.length;
  const repeated = await groupRpc({ op: "create", groupId: "grp-1", name: "Different", botIds: [atlas.id, nova.id] });
  assert.equal(repeated.group.name, "Launch Crew");
  assert.equal(mock.state.agents.length, agentCountAfterCreate);

  // Rename, addMember, removeMember boundaries.
  const renamed = await groupRpc({ op: "rename", groupId: "grp-1", name: "Core Squad" });
  assert.equal(renamed.group.name, "Core Squad");

  // Cannot remove below 2 members.
  assert.equal((await groupRpc({
    op: "removeMember", groupId: "grp-1", memberId: created.group.members[0].memberId,
  })).error, "GROUP_MIN_MEMBERS");

  // Add 3rd member, duplicate add rejected, remove works, re-add gives fresh memberId.
  const added = await groupRpc({ op: "addMember", groupId: "grp-1", botId: opus.id });
  const opusMember = added.group.members.find((m) => m.botId === opus.id && !m.removedAt);
  assert.ok(opusMember);
  assert.equal((await groupRpc({ op: "addMember", groupId: "grp-1", botId: opus.id })).error, "GROUP_MEMBER_EXISTS");

  const removed = await groupRpc({ op: "removeMember", groupId: "grp-1", memberId: opusMember.memberId });
  assert.ok(removed.group.members.find((m) => m.memberId === opusMember.memberId).removedAt);
  assert.ok(mock.state.archivedAgents.includes(opusMember.agentId));

  const readded = await groupRpc({ op: "addMember", groupId: "grp-1", botId: opus.id });
  const opusMember2 = readded.group.members.find((m) => m.botId === opus.id && !m.removedAt);
  assert.notEqual(opusMember2.memberId, opusMember.memberId);
  assert.notEqual(opusMember2.agentId, opusMember.agentId);

  // Archive hides from default list, blocks mutations, archives agents; restore brings it back.
  const archived = await groupRpc({ op: "archive", groupId: "grp-1" });
  assert.ok(archived.group.archivedAt);
  assert.equal((await groupRpc({ op: "list" })).groups.length, 0);
  assert.equal((await groupRpc({ op: "list", includeArchived: true })).groups.length, 1);
  assert.equal((await groupRpc({ op: "rename", groupId: "grp-1", name: "Nope" })).error, "GROUP_ARCHIVED");
  assert.equal((await groupRpc({ op: "send", groupId: "grp-1", eventId: "e1", text: "hi" })).error, "GROUP_ARCHIVED");

  const restored = await groupRpc({ op: "restore", groupId: "grp-1" });
  assert.equal(restored.group.archivedAt, null);
  assert.equal((await groupRpc({ op: "list" })).groups.length, 1);

  // Incremental ordered read pagination.
  const page1 = await groupRpc({ op: "read", groupId: "grp-1", sinceSeq: 0, limit: 3 });
  assert.equal(page1.events.length, 3);
  assert.deepEqual(page1.events.map((e) => e.seq), [1, 2, 3]);
  assert.equal(page1.cursor, 3);
  assert.equal(page1.hasMore, true);

  const page2 = await groupRpc({ op: "read", groupId: "grp-1", sinceSeq: page1.cursor, limit: 50 });
  assert.deepEqual(page2.events.map((e) => e.seq), [4, 5, 6, 7]);
  assert.equal(page2.cursor, 7);
  assert.equal(page2.hasMore, false);
  assert.ok(groupChangesList.some((c) => c.reason === "groups" && c.groupId === "grp-1" && c.latestSeq === 7));
});

test("group sessions are isolated from canonical/personal chats, handoffs, and rollover, while keeping bot identity/tools/memory", async (t) => {
  const { createBot, groupRpc, mock, service, botsDir } = await setupGroups(t);
  const atlas = await createBot("Atlas", "Atlas group role");
  const nova = await createBot("Nova", "Nova group role");

  // Open canonical Atlas first so canonical session exists.
  const canonical = await service.handleRpc({ op: "open", id: atlas.id }, mock.paseo);
  const groupRes = await groupRpc({ op: "create", groupId: "grp-iso", name: "Iso Group", botIds: [atlas.id, nova.id] });
  const atlasMember = groupRes.group.members.find((m) => m.botId === atlas.id);
  const atlasGroupAgent = mock.state.agents.find((a) => a.id === atlasMember.agentId);

  assert.notEqual(atlasMember.agentId, canonical.agent.id);
  assert.equal(atlasGroupAgent.metadata[GROUP_ID_METADATA_KEY], "grp-iso");
  assert.equal(atlasGroupAgent.metadata[GROUP_MEMBER_METADATA_KEY], atlasMember.memberId);
  assert.equal(atlasGroupAgent.labels[GROUP_ID_LABEL_KEY], "grp-iso");

  // Write memory and a handoff explicitly targeting the group agent; handoff must NEVER be injected.
  await mkdir(join(botsDir, "memory"), { recursive: true });
  await mkdir(join(botsDir, "handoffs"), { recursive: true });
  await writeFile(join(botsDir, "memory", "atlas.md"), "Shared Atlas memory fact.");
  await writeFile(
    join(botsDir, "handoffs", "atlas.md"),
    `<!-- targetAgentId: ${atlasGroupAgent.id} -->\n# Handoff\nPRIVATE CANONICAL HISTORY`,
  );

  const opened = await service.handleAgentOpenBefore({
    agentId: atlasGroupAgent.id,
    workspaceId: atlasGroupAgent.workspaceId,
    provider: "claude",
    cwd: atlasGroupAgent.cwd,
    reason: "create",
    purpose: "interactive",
    title: atlasGroupAgent.title,
    background: false,
    labels: atlasGroupAgent.labels,
    metadata: atlasGroupAgent.metadata,
    tools: [],
    env: {},
    mcpServers: {},
  });

  const sysPrompt = opened.appendSystemPrompt.join("\n");
  assert.match(sysPrompt, /Shared Atlas memory fact\./);
  assert.match(sysPrompt, /Atlas group role/);
  assert.match(sysPrompt, /## Group Chat/);
  assert.doesNotMatch(sysPrompt, /PRIVATE CANONICAL HISTORY/);
  assert.ok(opened.tools.some((tool) => tool.name === "send_to_bot"));
  assert.ok(opened.tools.some((tool) => tool.name === "decision_inbox"));

  // Even if bots.json canonical binding is tampered to point at group agent, canonical open never adopts it.
  const botsFile = join(botsDir, "bots.json");
  const raw = JSON.parse(await readFile(botsFile, "utf8"));
  const list = Array.isArray(raw) ? raw : raw.bots;
  list[0].agentId = atlasGroupAgent.id;
  list[0].workspaceId = atlasGroupAgent.workspaceId;
  await writeFile(botsFile, JSON.stringify(raw));

  const reopened = await service.handleRpc({ op: "open", id: atlas.id }, mock.paseo);
  assert.notEqual(reopened.agent.id, atlasGroupAgent.id);
  assert.equal(atlasGroupAgent.archivedAt, null);

  // High context usage on group member agent never triggers rollover or stale redirection.
  atlasGroupAgent.lastUsage = { contextWindowUsedTokens: 199_000, contextWindowMaxTokens: 200_000 };
  await service.handleAgentTurnAfter({
    agent: { id: atlasGroupAgent.id, background: false, metadata: atlasGroupAgent.metadata, labels: atlasGroupAgent.labels },
    turnId: "turn-high-usage",
    outcome: { kind: "completed" },
  }, mock.paseo);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(mock.state.archivedAgents, []);
  assert.deepEqual(mock.state.sent, []);
});

async function waitUntil(condition) {
  const deadline = Date.now() + 10_000;
  while (!condition() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

test("routing bypasses router for @handle, @all, and directed reply; unaddressed messages use async router with validation and fallback", async (t) => {
  const { createBot, groupRpc, completeLatestSent, mock, routerCalls, setRouter } = await setupGroups(t);
  const atlas = await createBot("Atlas", "Code reviewer");
  const nova = await createBot("Nova", "Planner");
  const opus = await createBot("Opus", "Writer");

  const { group } = await groupRpc({ op: "create", groupId: "grp-route", name: "Route Group", botIds: [atlas.id, nova.id, opus.id] });
  const [mAtlas, mNova, mOpus] = group.members;

  // 1. Explicit @handle bypasses router; idempotent resend returns duplicate: true.
  const send1 = await groupRpc({ op: "send", groupId: "grp-route", eventId: "u-1", text: "Hey @nova check this" });
  assert.equal(send1.duplicate, false);
  assert.equal(routerCalls.length, 0);
  assert.equal(mock.state.sent.length, 1);
  assert.equal(mock.state.sent[0].agentId, mNova.agentId);

  const dup = await groupRpc({ op: "send", groupId: "grp-route", eventId: "u-1", text: "Hey @nova check this" });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.event.eventId, "u-1");
  assert.equal(mock.state.sent.length, 1);

  await completeLatestSent(mNova.agentId, "Checked it, looks solid.");
  const afterNova = await groupRpc({ op: "read", groupId: "grp-route" });
  const novaMsg = afterNova.events.find((e) => e.kind === "message.member");
  assert.ok(novaMsg);

  // 2. Directed reply to Nova message bypasses router.
  await groupRpc({ op: "send", groupId: "grp-route", eventId: "u-2", text: "One more question", replyToEventId: novaMsg.eventId });
  assert.equal(routerCalls.length, 0);
  assert.equal(mock.state.sent.at(-1).agentId, mNova.agentId);
  await completeLatestSent(mNova.agentId, "Sure, updated.");

  // 3. @all bypasses router and hits all 3 active members.
  const sentBeforeAll = mock.state.sent.length;
  await groupRpc({ op: "send", groupId: "grp-route", eventId: "u-3", text: "@all thoughts?" });
  assert.equal(routerCalls.length, 0);
  assert.equal(mock.state.sent.length - sentBeforeAll, 3);
  await completeLatestSent(mAtlas.agentId, "Atlas ok");
  await completeLatestSent(mNova.agentId, "Nova ok");
  await completeLatestSent(mOpus.agentId, "Opus last");

  // 4. Quoted or code-fenced @mentions do NOT bypass router -> async Haiku router runs.
  setRouter(async (input) => {
    assert.equal(input.roster.length, 3);
    assert.ok(input.recent.length <= 5);
    return ["nonexistent-member", mAtlas.memberId];
  });
  const sentBeforeQuoted = mock.state.sent.length;
  const unaddressed = await groupRpc({
    op: "send",
    groupId: "grp-route",
    eventId: "u-4",
    text: "> @nova said hi\n`@opus` in code\nWho can summarize our plan?",
  });
  assert.equal(unaddressed.group.run.status, "routing");
  await waitUntil(() => mock.state.sent.length > sentBeforeQuoted);
  assert.equal(routerCalls.length, 1);
  assert.equal(mock.state.sent.length, sentBeforeQuoted + 1);
  assert.equal(mock.state.sent.at(-1).agentId, mAtlas.agentId);
  await completeLatestSent(mAtlas.agentId, "Summary ready.");

  // 5. Router failure falls back to single active member favoring last responder (Atlas).
  setRouter(async () => { throw new Error("ROUTER_TIMEOUT"); });
  await groupRpc({ op: "send", groupId: "grp-route", eventId: "u-5", text: "What next?" });
  await waitUntil(() => mock.state.sent.length > sentBeforeQuoted + 1);
  assert.equal(routerCalls.length, 2);
  assert.equal(mock.state.sent.at(-1).agentId, mAtlas.agentId);
  const log = await groupRpc({ op: "read", groupId: "grp-route" });
  assert.equal(log.events.filter((e) => e.kind === "route.selected").at(-1).reason, "fallback");
});

test("peer mentions run multi-round discussions bounded by 3 rounds and 10 replies, avoiding self/repeat loops, with Continue", async (t) => {
  const { createBot, groupRpc, completeLatestSent, routerCalls, mock } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const opus = await createBot("Opus");

  const { group } = await groupRpc({ op: "create", groupId: "grp-loop", name: "Loop Group", botIds: [atlas.id, nova.id, opus.id] });
  const [mAtlas, mNova, mOpus] = group.members;

  // Round 0: @atlas -> Atlas mentions self (@atlas), @all (ignored for bot-to-bot), and @nova.
  await groupRpc({ op: "send", groupId: "grp-loop", eventId: "u-loop", text: "@atlas start" });
  await completeLatestSent(mAtlas.agentId, "@atlas @all handing to @nova");
  assert.equal(routerCalls.length, 0);
  // Only Nova should get Round 1 turn (no self-loop, no @all fanout).
  assert.equal(mock.state.sent.at(-1).agentId, mNova.agentId);

  // Round 1 -> Round 2 -> Round 3 -> Paused at 3 rounds when Round 3 still mentions @nova.
  await completeLatestSent(mNova.agentId, "Over to @opus");
  assert.equal(mock.state.sent.at(-1).agentId, mOpus.agentId);
  await completeLatestSent(mOpus.agentId, "Back to @atlas");
  assert.equal(mock.state.sent.at(-1).agentId, mAtlas.agentId);
  await completeLatestSent(mAtlas.agentId, "One more round @nova");

  const pausedState = await groupRpc({ op: "read", groupId: "grp-loop" });
  assert.equal(pausedState.group.run.status, "paused");
  assert.equal(pausedState.group.run.rounds, 3);
  assert.equal(pausedState.group.run.replies, 4);
  assert.deepEqual(pausedState.group.run.deferredMemberIds, [mNova.memberId]);
  assert.equal(pausedState.events.at(-1).kind, "run.paused");
  assert.equal(pausedState.events.at(-1).reason, "rounds");
  assert.equal(routerCalls.length, 0);

  // Continue resumes deferred member Nova.
  const sentBeforeContinue = mock.state.sent.length;
  const cont = await groupRpc({ op: "continue", groupId: "grp-loop" });
  assert.equal(cont.event.kind, "run.continued");
  assert.equal(cont.group.run.status, "running");
  assert.equal(mock.state.sent.length, sentBeforeContinue + 1);
  assert.equal(mock.state.sent.at(-1).agentId, mNova.agentId);
  await completeLatestSent(mNova.agentId, "Done now, no mentions.");

  const idleState = await groupRpc({ op: "read", groupId: "grp-loop" });
  assert.equal(idleState.group.run.status, "idle");

  // Also test 10-reply cap (GROUP_MAX_REPLIES = 10) with 6 bots.
  const b4 = await createBot("Aria");
  const b5 = await createBot("Kairo");
  const b6 = await createBot("Vega");
  const { group: big } = await groupRpc({
    op: "create",
    groupId: "grp-cap10",
    name: "Big Group",
    botIds: [atlas.id, nova.id, opus.id, b4.id, b5.id, b6.id],
  });
  await groupRpc({ op: "send", groupId: "grp-cap10", eventId: "u-big", text: "@all brainstorm" });
  for (let i = 0; i < 6; i += 1) {
    const sender = big.members[i];
    const nextPeer = big.members[(i + 1) % 6];
    await completeLatestSent(sender.agentId, `Point ${i} @${nextPeer.handle}`);
  }
  const mid = await groupRpc({ op: "read", groupId: "grp-cap10" });
  assert.equal(mid.group.run.status, "running");
  assert.equal(mid.group.run.replies, 6);
  assert.equal(mid.group.run.pendingMemberIds.length, 4);
  assert.equal(mid.group.run.deferredMemberIds.length, 2);

  for (const pendingId of mid.group.run.pendingMemberIds) {
    const member = mid.group.members.find((m) => m.memberId === pendingId);
    await completeLatestSent(member.agentId, "Follow-up");
  }
  const paused10 = await groupRpc({ op: "read", groupId: "grp-cap10" });
  assert.equal(paused10.group.run.status, "paused");
  assert.equal(paused10.group.run.replies, 10);
  assert.equal(paused10.events.at(-1).kind, "run.paused");
  assert.equal(paused10.events.at(-1).reason, "replies");
  assert.equal(paused10.group.run.deferredMemberIds.length, 2);
});

test("stop aborts routing, cancels pending turns, and drops stale late replies", async (t) => {
  const { createBot, groupRpc, completeLatestSent, mock, setRouter, notificationsSent } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const { group } = await groupRpc({ op: "create", groupId: "grp-stop", name: "Stop Group", botIds: [atlas.id, nova.id] });
  const [mAtlas] = group.members;

  // 1. Stop during async routing aborts the router signal and prevents dispatch.
  let aborted = false;
  setRouter((_input, signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      resolve([mAtlas.memberId]);
    }, { once: true });
  }));
  await groupRpc({ op: "send", groupId: "grp-stop", eventId: "u-route-stop", text: "Who handles this?" });
  const stoppedRoute = await groupRpc({ op: "stop", groupId: "grp-stop" });
  assert.equal(aborted, true);
  assert.equal(stoppedRoute.group.run.status, "idle");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(mock.state.sent.length, 0);

  // 2. Stop during running turn cancels agent and drops late completion for that messageId.
  await groupRpc({ op: "send", groupId: "grp-stop", eventId: "u-turn-stop", text: "@atlas run task" });
  const sentTurn = mock.state.sent.at(-1);
  assert.equal(sentTurn.agentId, mAtlas.agentId);
  const active = mock.state.agents.find((agent) => agent.id === mAtlas.agentId);
  active.status = "running";
  active.activeTurn = { turnId: "active-group-turn" };
  mock.pushTurnTimeline(mAtlas.agentId, active.activeTurn.turnId, sentTurn.opts.messageId, null);

  const stoppedTurn = await groupRpc({ op: "stop", groupId: "grp-stop" });
  assert.equal(stoppedTurn.group.run.status, "idle");
  assert.ok(mock.state.cancelled.includes(mAtlas.agentId));
  assert.ok(mock.state.withdrawn.some((w) => w.messageId === sentTurn.opts.messageId));

  const seqBeforeLate = stoppedTurn.group.latestSeq;
  await completeLatestSent(mAtlas.agentId, "Late stale answer @nova");
  const afterLate = await groupRpc({ op: "read", groupId: "grp-stop" });
  assert.equal(afterLate.group.latestSeq, seqBeforeLate);
  assert.equal(afterLate.events.some((e) => e.kind === "message.member"), false);
  assert.equal(notificationsSent.length, 0);
});

test("durable bounded unseen context survives restart and restart recovers mid-flight and interrupted routing", async (t) => {
  const { createBot, groupRpc, completeLatestSent, makeService, mock, notifications, notificationsSent, setRouter } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");

  const { group } = await groupRpc({ op: "create", groupId: "grp-unseen", name: "Unseen Group", botIds: [atlas.id, nova.id] });
  const [mAtlas, mNova] = group.members;

  // Send 15 messages to @atlas (30 events total between user + Atlas reply) so Nova accumulates > GROUP_UNSEEN_MAX_MESSAGES unseen messages.
  for (let i = 1; i <= 15; i += 1) {
    await groupRpc({ op: "send", groupId: "grp-unseen", eventId: `u-m-${i}`, text: `@atlas msg #${i}` });
    await completeLatestSent(mAtlas.agentId, `Atlas reply #${i}`, { turnId: `t_${i}` });
  }

  // Restart service before sending to @nova so unseen context durability across restart is proven.
  const restarted = makeService();
  t.after(() => restarted.dispose());
  await groupRpc({ op: "send", groupId: "grp-unseen", eventId: "u-nova-1", text: "@nova catch up" }, restarted);
  const novaSent = mock.state.sent.at(-1);
  assert.equal(novaSent.agentId, mNova.agentId);

  // Nova prompt should contain bounded quoted unseen messages (capped to 20, oldest trimmed) and NOT msg #1.
  const quotedLines = novaSent.text.split("\n").filter((line) => line.startsWith("> "));
  assert.equal(quotedLines.length, GROUP_UNSEEN_MAX_MESSAGES);
  assert.doesNotMatch(novaSent.text, /msg #1\b/);
  assert.match(novaSent.text, /Atlas reply #15/);
  assert.match(novaSent.text, /Message to answer \(from Andrew\):\n@nova catch up/);

  // Simulate another restart while Nova turn is still running, then complete on the newly restarted instance.
  const restarted2 = makeService();
  t.after(() => restarted2.dispose());
  const turnIdNova = "t_nova_restart";
  mock.pushTurnTimeline(mNova.agentId, turnIdNova, novaSent.opts.messageId, "Nova caught up!");
  await restarted2.handleAgentTurnAfter({
    agent: { id: mNova.agentId, background: false },
    turnId: turnIdNova,
    outcome: { kind: "completed" },
  }, mock.paseo, notifications);

  const readAfter = await groupRpc({ op: "read", groupId: "grp-unseen" }, restarted2);
  assert.equal(readAfter.group.run.status, "idle");
  assert.equal(readAfter.events.at(-1).kind, "message.member");
  assert.equal(readAfter.events.at(-1).text, "Nova caught up!");
  assert.ok(notificationsSent.some((n) => n.data?.groupId === "grp-unseen"));

  // Restart during async routing: recoverGroups resumes routing and dispatches turn.
  setRouter(async (_input, signal) => {
    await new Promise((resolve) => {
      if (signal.aborted) return resolve([]);
      signal.addEventListener("abort", () => resolve([]), { once: true });
    });
    return [];
  });
  const interrupted = makeService();
  await groupRpc({ op: "send", groupId: "grp-unseen", eventId: "u-recover", text: "Unaddressed before crash" }, interrupted);
  interrupted.dispose();

  setRouter(async () => [mAtlas.memberId]);
  const recovered = makeService();
  t.after(() => recovered.dispose());
  assert.equal(await recovered.hasGroupWork(), true);
  const sentBeforeRecover = mock.state.sent.length;
  await recovered.recoverGroups(mock.paseo, notifications);
  assert.equal(mock.state.sent.length, sentBeforeRecover + 1);
  assert.equal(mock.state.sent.at(-1).agentId, mAtlas.agentId);
});

test("worker ownership, group notifications, unsolicited worker replies, and bot deletion isolation", async (t) => {
  const { createBot, groupRpc, service, mock, dataDir, notifications, notificationsSent } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const opus = await createBot("Opus");

  const { group } = await groupRpc({ op: "create", groupId: "grp-wrk", name: "Workers Group", botIds: [atlas.id, nova.id, opus.id] });
  const [mAtlas, mNova] = group.members;

  // Worker spawned by Atlas group member agent is owned by Atlas with originParentAgentId = mAtlas.agentId.
  const ws = mock.state.workspaces[0];
  await service.handleAgentOpenBefore({
    agentId: "wrk-group-1",
    workspaceId: ws.id,
    provider: "claude",
    cwd: ws.workspaceDirectory,
    reason: "create",
    purpose: "interactive",
    title: "Group Worker",
    background: false,
    labels: { "paseo.parent-agent-id": mAtlas.agentId },
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
  });
  mock.state.agents.push({
    id: "wrk-group-1",
    workspaceId: ws.id,
    cwd: ws.workspaceDirectory,
    title: "Group Worker",
    provider: "claude",
    status: "idle",
    background: false,
    archivedAt: null,
    updatedAt: new Date().toISOString(),
    metadata: {},
    labels: { "paseo.parent-agent-id": mAtlas.agentId },
  });

  const ownershipFile = JSON.parse(await readFile(join(dataDir, "worker-ownership.json"), "utf8"));
  assert.equal(ownershipFile["wrk-group-1"].botId, atlas.id);
  assert.equal(ownershipFile["wrk-group-1"].originParentAgentId, mAtlas.agentId);

  const workersRes = await service.handleBotWorkers(botWorkersRpc.input.parse({ botId: atlas.id }), mock.paseo);
  assert.deepEqual(workersRes.workers.map((w) => w.workerId), ["wrk-group-1"]);

  // Worker completion triggers an unsolicited turn on Atlas group member agent -> lands in the right group with unsolicited: true and group push notification.
  mock.pushTurnTimeline(mAtlas.agentId, "t-unsolicited", null, "Worker finished the analysis!", true);
  await service.handleAgentTurnAfter({
    agent: { id: mAtlas.agentId, background: false },
    turnId: "t-unsolicited",
    outcome: { kind: "completed" },
  }, mock.paseo, notifications);

  const logAfterUnsolicited = await groupRpc({ op: "read", groupId: "grp-wrk" });
  const unsolicitedEvt = logAfterUnsolicited.events.at(-1);
  assert.equal(unsolicitedEvt.kind, "message.member");
  assert.equal(unsolicitedEvt.unsolicited, true);
  assert.equal(unsolicitedEvt.text, "Worker finished the analysis!");
  assert.equal(notificationsSent.length, 1);
  assert.deepEqual(notificationsSent[0].open, { type: "screen", screenId: GROUP_SCREEN_ID, params: { groupId: "grp-wrk" } });
  assert.equal(notificationsSent[0].title, "Workers Group");
  assert.match(notificationsSent[0].body, /^Atlas: Worker finished the analysis!/);

  // Deleting Nova mid-run removes Nova from group, cancels its in-flight turn, archives its agent, and drops stale turns.
  await groupRpc({ op: "send", groupId: "grp-wrk", eventId: "u-del", text: "@nova start something" });
  const novaSent = mock.state.sent.at(-1);
  assert.equal(novaSent.agentId, mNova.agentId);

  await service.handleRpc(botRpc.input.parse({ op: "delete", id: nova.id }), mock.paseo);
  const afterDelete = await groupRpc({ op: "read", groupId: "grp-wrk" });
  assert.ok(afterDelete.group.members.find((m) => m.memberId === mNova.memberId).removedAt);
  assert.ok(mock.state.archivedAgents.includes(mNova.agentId));
  assert.equal(afterDelete.group.run.status, "idle");

  // Stale completion from deleted Nova is completely ignored.
  const seqBeforeStale = afterDelete.group.latestSeq;
  mock.pushTurnTimeline(mNova.agentId, "t-nova-stale", novaSent.opts.messageId, "Stale deleted reply");
  await service.handleAgentTurnAfter({
    agent: { id: mNova.agentId, background: false },
    turnId: "t-nova-stale",
    outcome: { kind: "completed" },
  }, mock.paseo, notifications);
  const afterStale = await groupRpc({ op: "read", groupId: "grp-wrk" });
  assert.equal(afterStale.group.latestSeq, seqBeforeStale);
  assert.equal(notificationsSent.length, 1);
});

// ---------- Turn attribution ----------

/** A two-bot group with one prompt in flight to Atlas, plus helpers to end turns and read the log. */
async function inFlightGroup(t) {
  const ctx = await setupGroups(t);
  const { createBot, groupRpc, mock, service, makeService, notifications } = ctx;
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const { group } = await groupRpc({ op: "create", groupId: "g", name: "Group", botIds: [atlas.id, nova.id] });
  const [mAtlas, mNova] = group.members;
  await groupRpc({ op: "send", groupId: "g", eventId: "u-1", text: "@atlas first question" });
  const promptId = mock.state.sent.at(-1).opts.messageId;
  const agent = mock.state.agents.find((a) => a.id === mAtlas.agentId);
  agent.status = "running";

  let time = 1_000_000;
  const restart = () => {
    const next = makeService({ now: () => time });
    t.after(() => next.dispose());
    return next;
  };
  const recover = (svc, advanceMs = 0) => {
    time += advanceMs;
    return svc.recoverGroups(mock.paseo, notifications);
  };
  const turnAfter = (turnId, outcome = { kind: "completed" }, svc = service) => svc.handleAgentTurnAfter({
    agent: { id: mAtlas.agentId, background: false }, turnId, outcome,
  }, mock.paseo, notifications);
  const read = async (svc = service) => {
    const { group: current, events } = await groupRpc({ op: "read", groupId: "g" }, svc);
    return {
      run: current.run,
      replies: events.filter((e) => e.kind === "message.member").map((e) => [e.text, Boolean(e.unsolicited)]),
      ended: events.filter((e) => e.kind === "turn.failed" || e.kind === "turn.cancelled").map((e) => [e.kind, e.reason]),
    };
  };
  const rows = (turnId, ...items) => {
    const entries = mock.state.timelines.get(mAtlas.agentId) ?? [];
    for (const item of items) entries.push({ ...(turnId ? { turnId } : {}), seqStart: entries.length + 1, item });
    mock.state.timelines.set(mAtlas.agentId, entries);
    return entries;
  };
  const prompt = (id, text = "prompt") => ({ type: "user_message", text, ...(id ? { messageId: id } : {}) });
  const says = (text) => ({ type: "assistant_message", text });
  return { ...ctx, mAtlas, mNova, promptId, agent, restart, recover, turnAfter, read, rows, prompt, says };
}

test("a turn without the group's prompt ID never settles the in-flight turn", async (t) => {
  const { turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);

  // A worker wake-up (no prompt row), then a prompt whose ID is missing, then someone else's prompt.
  rows("t-worker", says("Worker is done"));
  await turnAfter("t-worker");
  rows("t-noid", prompt(null), says("Answer to something else"));
  await turnAfter("t-noid");
  rows("t-direct", prompt("msg_direct"), says("Direct answer"));
  await turnAfter("t-direct");
  const during = await read();
  assert.equal(during.run.status, "running");
  assert.deepEqual(during.replies, [["Worker is done", true], ["Answer to something else", true], ["Direct answer", true]]);

  rows("t-group", prompt(promptId), says("The real answer"));
  await turnAfter("t-group");
  const after = await read();
  assert.equal(after.run.status, "idle");
  assert.deepEqual(after.replies.at(-1), ["The real answer", false]);
  assert.deepEqual(after.ended, []);
});

test("a turn that cannot be read is attributed to nothing and settled later from the timeline", async (t) => {
  const { mock, mAtlas, agent, restart, recover, turnAfter, read, rows, prompt, says, promptId, notificationsSent } = await inFlightGroup(t);
  rows("t-1", prompt(promptId), says("Real answer"));
  const svc = restart();

  mock.state.failTimelines.add(mAtlas.agentId);
  await turnAfter("t-1", { kind: "failed", error: { message: "from some turn" } }, svc);
  mock.state.failTimelines.clear();
  await turnAfter(null, undefined, svc);
  await turnAfter("t-not-in-page", undefined, svc);
  const unread = await read(svc);
  assert.equal(unread.run.status, "running");
  assert.deepEqual([unread.replies, unread.ended], [[], []]);

  agent.status = "idle";
  await recover(svc);
  await recover(svc, 60_000);
  assert.deepEqual((await read(svc)).replies, [["Real answer", false]]);
  assert.equal(notificationsSent.length, 1);
});

test("prompts released as one turn settle the group prompt wherever it sits, by either ID field", async (t) => {
  const { turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  rows("t-batch",
    { type: "user_message", text: "prompt", messageId: "provider-uuid", clientMessageId: promptId },
    prompt("msg_direct", "and one more thing"), says("Both answered"));
  await turnAfter("t-batch");
  const after = await read();
  assert.equal(after.run.status, "idle");
  assert.deepEqual(after.replies, [["Both answered", false]]);
});

// ---------- Restart reconciliation ----------

test("a lost initial send acknowledgement keeps the original group turn pending", async (t) => {
  const { createBot, groupRpc, mock, completeLatestSent } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const { group } = await groupRpc({ op: "create", groupId: "g", name: "Group", botIds: [atlas.id, nova.id] });
  const [member] = group.members;
  mock.state.loseNextSendAck.add(member.agentId);
  await groupRpc({ op: "send", groupId: "g", eventId: "ask", text: "@atlas What's ready?" });
  const pending = await groupRpc({ op: "read", groupId: "g" });
  assert.equal(pending.group.run.status, "running");
  assert.equal(pending.events.some((event) => event.kind === "turn.failed"), false);
  await completeLatestSent(member.agentId, "The report is ready.");
  const finished = await groupRpc({ op: "read", groupId: "g" });
  assert.equal(finished.group.run.status, "idle");
  assert.deepEqual(finished.events.filter((event) => event.kind === "message.member").map((event) => event.text),
    ["The report is ready."]);
});

test("stop withdraws its queued message without cancelling the member's other work", async (t) => {
  const { mock, mAtlas, agent, groupRpc, rows, prompt, promptId } = await inFlightGroup(t);
  agent.activeTurn = { turnId: "active-personal-turn" };
  rows(agent.activeTurn.turnId, prompt("personal-message"));
  mock.state.queues.set(mAtlas.agentId, [{ id: promptId, state: "queued" }]);
  await groupRpc({ op: "stop", groupId: "g" });
  assert.deepEqual(mock.state.queues.get(mAtlas.agentId), []);
  assert.deepEqual(mock.state.cancelled, []);
});

test("stop removes a group resend that reaches the queue while stop is in progress", async (t) => {
  const { mock, mAtlas, agent, groupRpc, restart, recover, read, promptId } = await inFlightGroup(t);
  const svc = restart();
  agent.status = "idle";
  await recover(svc);
  let startSend;
  const started = new Promise((resolve) => { startSend = resolve; });
  let finishSend;
  const sendMayFinish = new Promise((resolve) => { finishSend = resolve; });
  mock.state.beforeSendAck = async (id, options) => {
    startSend();
    await sendMayFinish;
    mock.state.queues.set(id, [{ id: options.messageId, state: "queued" }]);
  };
  const resending = recover(svc, 60_000);
  await started;
  const stopping = groupRpc({ op: "stop", groupId: "g" }, svc);
  let stoppedLocally = false;
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if ((await read(svc)).run.status === "idle") {
      stoppedLocally = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  finishSend();
  await Promise.all([resending, stopping]);
  assert.equal(stoppedLocally, true);
  assert.equal((await read(svc)).run.status, "idle");
  assert.deepEqual(mock.state.queues.get(mAtlas.agentId) ?? [], []);
  assert.deepEqual(mock.state.cancelled, []);
  assert.deepEqual(mock.state.sent.map((send) => send.opts.messageId), [promptId, promptId]);
});

test("a lost resend acknowledgement keeps the same ID until its reply arrives", async (t) => {
  const { mock, mAtlas, agent, restart, recover, turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  const svc = restart();
  agent.status = "idle";
  mock.state.loseNextSendAck.add(mAtlas.agentId);
  await recover(svc);
  await recover(svc, 60_000);
  assert.deepEqual(mock.state.sent.map((send) => send.opts.messageId), [promptId, promptId]);
  assert.deepEqual((await read(svc)).ended, []);
  rows("t-retry", prompt(promptId), says("Still the same question."));
  await turnAfter("t-retry", undefined, svc);
  assert.deepEqual((await read(svc)).replies, [["Still the same question.", false]]);
});

test("a definitive rejection fails the group turn immediately", async (t) => {
  const { createBot, groupRpc, mock } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const { group } = await groupRpc({ op: "create", groupId: "g", name: "Group", botIds: [atlas.id, nova.id] });
  mock.state.failSendAgents.add(group.members[0].agentId);
  await groupRpc({ op: "send", groupId: "g", eventId: "ask", text: "@atlas What's ready?" });
  const finished = await groupRpc({ op: "read", groupId: "g" });
  assert.equal(finished.group.run.status, "idle");
  assert.equal(finished.events.find((event) => event.kind === "turn.failed")?.reason, "AGENT_UNAVAILABLE");
});

test("a reply finished while the plugin was down is recorded once, even if its event arrives late", async (t) => {
  const { mock, mNova, agent, restart, recover, turnAfter, read, rows, prompt, says, promptId, notificationsSent } = await inFlightGroup(t);
  const svc = restart();
  assert.equal(await svc.hasGroupWork(), true);

  // Still running, then waiting on a permission: nothing is settled however long it takes.
  await recover(svc);
  await recover(svc, 600_000);
  agent.status = "idle";
  agent.pendingPermissions = [{ id: "p" }];
  await recover(svc, 600_000);
  agent.pendingPermissions = [];
  assert.equal((await read(svc)).run.status, "running");

  rows("t-1", prompt(promptId), says("Looking"), { type: "tool_call" }, says("Done, @nova please check"));
  await recover(svc);
  assert.deepEqual((await read(svc)).replies, []);
  const sentBefore = mock.state.sent.length;
  await recover(svc, 60_000);
  assert.deepEqual((await read(svc)).replies, [["Done, @nova please check", false]]);
  // The discussion goes on exactly as it would have after the event.
  assert.equal(mock.state.sent.length, sentBefore + 1);
  assert.equal(mock.state.sent.at(-1).agentId, mNova.agentId);

  await turnAfter("t-1", undefined, svc);
  await recover(svc, 60_000);
  assert.equal((await read(svc)).replies.length, 1);
  assert.equal(notificationsSent.length, 1);
});

test("a turn Paseo stamped complete settles on the first pass, and racing settles record one reply", async (t) => {
  const { agent, restart, recover, turnAfter, read, rows, prompt, says, promptId, notificationsSent } = await inFlightGroup(t);
  const svc = restart();
  rows("t-1", prompt(promptId), says("Finished")).at(-1).turnMetrics = [{ id: "duration" }];
  agent.status = "idle";
  await Promise.all([recover(svc), turnAfter("t-1", undefined, svc), recover(svc)]);
  const after = await read(svc);
  assert.deepEqual(after.replies, [["Finished", false]]);
  assert.equal(after.run.status, "idle");
  assert.equal(notificationsSent.length, 1);
  assert.equal(await svc.hasGroupWork(), false);
});

test("a queued prompt waits; a lost one is sent again once under its own ID, then fails visibly", async (t) => {
  const { mock, mAtlas, agent, restart, recover, read, promptId } = await inFlightGroup(t);
  const svc = restart();
  agent.status = "idle";
  mock.state.queues.set(mAtlas.agentId, [{ id: promptId, state: "queued" }]);
  await recover(svc);
  await recover(svc, 60_000);
  assert.equal(mock.state.sent.length, 1);

  mock.state.queues.clear();
  await recover(svc, 60_000);
  assert.equal(mock.state.sent.length, 1);
  await recover(svc, 60_000);
  assert.equal(mock.state.sent.length, 2);
  assert.equal(mock.state.sent[1].opts.messageId, promptId);
  assert.equal(mock.state.sent[1].text, mock.state.sent[0].text);
  assert.equal((await read(svc)).run.status, "running");

  await recover(svc, 60_000);
  const after = await read(svc);
  assert.equal(mock.state.sent.length, 2);
  assert.equal(after.run.status, "idle");
  assert.deepEqual(after.ended, [["turn.failed", "GROUP_DELIVERY_UNCONFIRMED"]]);
});

test("a turn that failed while the plugin was down is recorded as failed", async (t) => {
  const { agent, restart, recover, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  const svc = restart();
  rows("t-1", prompt(promptId), says("Partial"));
  agent.status = "error";
  agent.lastError = "Usage limit reached";
  await recover(svc);
  await recover(svc, 60_000);
  const after = await read(svc);
  assert.deepEqual([after.replies, after.ended], [[], [["turn.failed", "Usage limit reached"]]]);
});

for (const resumePrompt of [undefined, "Carry on."]) {
  test(`an ID-linked continuation answers the group after a daemon restart (${resumePrompt ?? "default"} settings)`, async (t) => {
    const { mock, agent, restart, recover, turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);
    mock.state.resumePrompt = resumePrompt;
    rows("t-1", prompt(promptId), says("Let me look"), { type: "tool_call" });

    // Shutdown cancels the turn while the agent closes; that is not the end of it.
    agent.status = "closed";
    await turnAfter("t-1", { kind: "canceled", reason: "agent closed" });
    const svc = restart();
    await recover(svc);
    assert.deepEqual((await read(svc)).ended, []);

    agent.status = "running";
    rows("t-2", prompt(promptId), says("Here is the answer"));
    await recover(svc, 60_000);
    assert.equal((await read(svc)).run.status, "running");
    agent.status = "idle";
    await turnAfter("t-2", undefined, svc);
    const after = await read(svc);
    assert.deepEqual([after.replies, after.ended], [[["Here is the answer", false]], []]);
    assert.equal(after.run.status, "idle");
    const replayed = restart();
    await turnAfter("t-2", undefined, replayed);
    assert.deepEqual((await read(replayed)).replies, [["Here is the answer", false]]);
  });
}

test("an ID-linked continuation whose event was missed is settled from the timeline", async (t) => {
  const { agent, restart, recover, turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  const svc = restart();
  rows("t-1", prompt(promptId), says("Half"));
  rows("t-2", prompt(promptId), says("And the rest")).at(-1).turnMetrics = [{ id: "duration" }];
  agent.status = "idle";
  await recover(svc);
  await recover(svc, 60_000);
  // Its late event must not post the same text again.
  await turnAfter("t-2", undefined, svc);
  assert.deepEqual((await read(svc)).replies, [["Half\n\nAnd the rest", false]]);
});

test("stopping a turn drops its resumed output, and a cancel in the member's own chat ends the turn", async (t) => {
  const { mock, groupRpc, agent, turnAfter, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  await groupRpc({ op: "stop", groupId: "g" });
  rows("t-1", prompt(promptId));
  rows("t-2", prompt("provider-uuid", "Resume working."), says("Stale"));
  await turnAfter("t-2");
  assert.deepEqual((await read()).replies, []);

  await groupRpc({ op: "send", groupId: "g", eventId: "u-2", text: "@atlas again" });
  rows("t-3", prompt(mock.state.sent.at(-1).opts.messageId), says("Par"));
  agent.status = "idle";
  await turnAfter("t-3", { kind: "canceled", reason: "interrupted" });
  const after = await read();
  assert.equal(after.run.status, "idle");
  assert.deepEqual(after.replies, []);
  assert.deepEqual(after.ended.at(-1), ["turn.cancelled", "interrupted"]);
});

test("a turn replaced while recovery reads the timeline is not settled with the old reply", async (t) => {
  const { mock, groupRpc, agent, restart, recover, read, rows, prompt, says, promptId } = await inFlightGroup(t);
  const svc = restart();
  rows("t-1", prompt(promptId), says("Old reply")).at(-1).turnMetrics = [{ id: "duration" }];
  agent.status = "idle";
  let replaced = false;
  mock.state.beforeTimelineRead = async () => {
    if (!replaced) {
      replaced = true;
      await groupRpc({ op: "stop", groupId: "g" }, svc);
      await groupRpc({ op: "send", groupId: "g", eventId: "u-2", text: "@atlas new question" }, svc);
    }
  };
  await recover(svc);
  const after = await read(svc);
  assert.equal(replaced, true);
  assert.deepEqual(after.replies, []);
  assert.equal(after.run.status, "running");
});

test("a completed worker turn is recorded only once across plugin restart", async (t) => {
  const { turnAfter, read, rows, says, restart, notificationsSent } = await inFlightGroup(t);
  rows("worker-finished", says("The scheduled check finished."));
  await turnAfter("worker-finished");
  const svc = restart();
  await turnAfter("worker-finished", undefined, svc);
  assert.deepEqual((await read(svc)).replies, [["The scheduled check finished.", true]]);
  assert.equal(notificationsSent.length, 1);
});

test("a Gemini group member compacts after its reply without publishing maintenance output", async (t) => {
  const { mock, mAtlas, agent, service, read, rows, prompt, says, promptId, notifications, notificationsSent } =
    await inFlightGroup(t);
  Object.assign(agent, {
    provider: "antigravity", model: "gemini-4-fixture", status: "idle",
    lastUsage: { contextWindowUsedTokens: 200_000 },
  });
  const finish = (turnId) => service.handleAgentTurnAfter({
    agent: { ...agent }, turnId, outcome: { kind: "completed" },
  }, mock.paseo, notifications);
  rows("group-reply", prompt(promptId), says("The fixture report is ready."));
  await finish("group-reply");
  const maintenance = mock.state.sent.filter((send) => send.text === "/compact");
  assert.equal(maintenance.length, 1);
  assert.equal(maintenance[0].agentId, mAtlas.agentId);
  assert.equal(maintenance[0].opts.activeTurnBehavior, "queue");
  // Some hosts use an opaque turn ID; the timeline message ID must still keep this out of the group.
  rows("opaque-maintenance", prompt(maintenance[0].opts.messageId, "/compact"), says("Maintenance complete."));
  await finish("opaque-maintenance");
  await finish("group-reply");
  assert.deepEqual((await read()).replies, [["The fixture report is ready.", false]]);
  assert.equal(notificationsSent.length, 1);
  assert.equal(mock.state.sent.filter((send) => send.text === "/compact").length, 1);
});

// ---------- Model defaults ----------

test("group members start with the profile model and keep it when the profile changes", async (t) => {
  const { createBot, groupRpc, mock, service } = await setupGroups(t);
  const atlas = await createBot("Atlas");
  const nova = await createBot("Nova");
  const opus = await createBot("Opus");
  const rpc = (input) => service.handleRpc(botRpc.input.parse(input), mock.paseo);
  const modelOf = (id) => {
    const found = mock.state.agents.find((a) => a.id === id);
    return [found.model, found.thinkingOptionId];
  };
  const primaryId = (await rpc({ op: "open", id: opus.id })).agent.id;
  Object.assign(mock.state.agents.find((a) => a.id === primaryId), { model: "claude-sonnet-5-5", thinkingOptionId: "medium" });

  const { group } = await groupRpc({ op: "create", groupId: "g", name: "Group", botIds: [atlas.id, opus.id] });
  await groupRpc({ op: "send", groupId: "g", eventId: "u-1", text: "@opus hi" });
  const member = group.members.find((m) => m.botId === opus.id).agentId;
  assert.deepEqual(modelOf(member), ["claude-opus-5-5", null]);

  const agentConfig = { provider: "claude", model: "claude-sonnet-5-5", thinkingOptionId: "medium" };
  for (const bot of [opus, nova]) await rpc({ op: "update", id: bot.id, profile: { agentConfig } });
  await groupRpc({ op: "send", groupId: "g", eventId: "u-2", text: "@opus again" });
  assert.deepEqual(modelOf(member), ["claude-opus-5-5", null]);

  const added = await groupRpc({ op: "addMember", groupId: "g", botId: nova.id });
  await groupRpc({ op: "send", groupId: "g", eventId: "u-3", text: "@nova hi" });
  assert.deepEqual(modelOf(added.group.members.find((m) => m.botId === nova.id).agentId), ["claude-sonnet-5-5", "medium"]);
});
