import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";

function createReadOnlyMockPaseo({ workspaces = [], agents = [] } = {}) {
  const state = {
    workspaces: workspaces.map((w) => structuredClone(w)),
    agents: agents.map((a) => structuredClone(a)),
  };
  const forbiddenCalls = [];
  const fail = (name) => () => {
    forbiddenCalls.push(name);
    throw new Error(`Forbidden Paseo mutation called: ${name}`);
  };

  const paseo = {
    hosts: {
      async list() {
        return { self: { serverId: "srv_test" }, hosts: [] };
      },
    },
    workspaces: {
      async list() {
        return { entries: state.workspaces.map((w) => structuredClone(w)), pageInfo: { nextCursor: null } };
      },
      create: fail("workspaces.create"),
      archive: fail("workspaces.archive"),
      ref: () => ({
        archive: fail("workspace.archive"),
        setMetadata: fail("workspace.setMetadata"),
        setTitle: fail("workspace.setTitle"),
        agents: { create: fail("workspace.agents.create") },
      }),
    },
    agents: {
      async list() {
        return { entries: state.agents.map((agent) => ({ agent: structuredClone(agent) })), pageInfo: { nextCursor: null } };
      },
      ref: () => ({
        archive: fail("agent.archive"),
        setMetadata: fail("agent.setMetadata"),
        setLabels: fail("agent.setLabels"),
        send: fail("agent.send"),
      }),
    },
  };

  return { paseo, state, forbiddenCalls };
}

test("opening linked bot selects channel main tab (ignoring threads/subagents), never mutates Paseo, and follows /new + channel recreation", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-srv-")));
  const claudeWs = {
    id: "wks_claude_1",
    workspaceDirectory: "/home/ubuntu/vault",
    title: "#claude",
    background: false,
    archivingAt: null,
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
    metadata: { "discord-channel": "ch_claude_1", "discord-channel-name": "claude" },
  };
  const mainOld = {
    id: "agt_claude_main_1",
    workspaceId: "wks_claude_1",
    cwd: "/home/ubuntu/vault",
    background: false,
    archivedAt: null,
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:30:00.000Z",
    labels: { source: "discord", bot: "claude", "discord-channel": "ch_claude_1", channel: "claude" },
  };
  const threadTab = {
    id: "agt_claude_thread",
    workspaceId: "wks_claude_1",
    cwd: "/home/ubuntu/vault",
    background: false,
    archivedAt: null,
    createdAt: "2026-12-06T13:00:00.000Z",
    updatedAt: "2026-12-06T14:00:00.000Z",
    labels: {
      source: "discord",
      bot: "claude",
      "discord-channel": "thread_999",
      "discord-parent": "ch_claude_1",
      "discord-parent-channel": "ch_claude_1",
    },
  };
  const subagentTab = {
    id: "agt_claude_sub",
    workspaceId: "wks_claude_1",
    cwd: "/home/ubuntu/vault",
    background: false,
    archivedAt: null,
    createdAt: "2026-12-06T13:30:00.000Z",
    updatedAt: "2026-12-06T14:10:00.000Z",
    labels: {
      "paseo.parent-agent-id": "agt_claude_main_1",
      "discord-channel": "ch_claude_1",
    },
  };

  try {
    const mock = createReadOnlyMockPaseo({
      workspaces: [claudeWs],
      agents: [mainOld, threadTab, subagentTab],
    });
    const service = createPetService(Promise.resolve(dataDir));

    const created = await service.handleRpc({
      op: "create",
      profile: { name: "Opus", avatar: "classics/inky", discordChannelName: "#Claude" },
    }, mock.paseo);
    assert.equal(created.error, undefined);

    // 1. Opens the main tab (NOT newer thread or subagent!)
    const open1 = await service.handleRpc({ op: "open", id: created.pet.id }, mock.paseo);
    assert.equal(open1.error, undefined);
    assert.equal(open1.agent.id, "agt_claude_main_1");
    assert.equal(open1.agent.hostId, "srv_test");

    // list resolves current main agent for live sidebar status dot / active highlight
    const list1 = await service.handleRpc({ op: "list" }, mock.paseo);
    assert.equal(list1.pets[0].resolvedAgentId, "agt_claude_main_1");

    // 2. Simulate Discord /new: old main tab archived, fresh main tab created
    mock.state.agents[0].archivedAt = "2026-12-06T14:20:00.000Z";
    mock.state.agents.push({
      id: "agt_claude_main_2",
      workspaceId: "wks_claude_1",
      cwd: "/home/ubuntu/vault",
      background: false,
      archivedAt: null,
      createdAt: "2026-12-06T14:20:05.000Z",
      updatedAt: "2026-12-06T14:20:05.000Z",
      labels: { source: "discord", bot: "claude", "discord-channel": "ch_claude_1", channel: "claude" },
    });
    const open2 = await service.handleRpc({ op: "open", id: created.pet.id }, mock.paseo);
    assert.equal(open2.error, undefined);
    assert.equal(open2.agent.id, "agt_claude_main_2");

    // 3. Simulate Discord channel delete + recreate (old ws archived, new ws with same name & new discord-channel ID)
    mock.state.workspaces[0].archivingAt = "2026-12-06T14:25:00.000Z";
    mock.state.workspaces.push({
      id: "wks_claude_2",
      workspaceDirectory: "/home/ubuntu/vault",
      title: "#claude",
      background: false,
      archivingAt: null,
      createdAt: "2026-12-06T14:26:00.000Z",
      updatedAt: "2026-12-06T14:26:00.000Z",
      metadata: { "discord-channel": "ch_claude_2", "discord-channel-name": "claude" },
    });
    mock.state.agents.push({
      id: "agt_claude_main_3",
      workspaceId: "wks_claude_2",
      cwd: "/home/ubuntu/vault",
      background: false,
      archivedAt: null,
      createdAt: "2026-12-06T14:26:05.000Z",
      updatedAt: "2026-12-06T14:26:05.000Z",
      labels: { source: "discord", bot: "claude", "discord-channel": "ch_claude_2", channel: "claude" },
    });
    const open3 = await service.handleRpc({ op: "open", id: created.pet.id }, mock.paseo);
    assert.equal(open3.error, undefined);
    assert.equal(open3.agent.id, "agt_claude_main_3");

    // 4. Deleting the bot shortcut NEVER archives or mutates any channel workspace/agent
    const del = await service.handleRpc({ op: "delete", id: created.pet.id }, mock.paseo);
    assert.equal(del.error, undefined);
    assert.deepEqual(mock.forbiddenCalls, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("missing channel or no active main tab returns readable errors with zero side effects", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-err-")));
  const geminiWs = {
    id: "wks_gemini",
    workspaceDirectory: "/home/ubuntu/vault",
    title: "#gemini",
    background: false,
    archivingAt: null,
    metadata: { "discord-channel": "ch_gemini", "discord-channel-name": "gemini" },
  };
  const onlyThread = {
    id: "agt_gemini_thread",
    workspaceId: "wks_gemini",
    cwd: "/home/ubuntu/vault",
    background: false,
    archivedAt: null,
    labels: { "discord-channel": "thread_1", "discord-parent": "ch_gemini" },
  };

  try {
    const mock = createReadOnlyMockPaseo({ workspaces: [geminiWs], agents: [onlyThread] });
    const service = createPetService(Promise.resolve(dataDir));

    const missingBot = (await service.handleRpc({
      op: "create",
      profile: { name: "Ghost", discordChannelName: "nonexistent" },
    }, mock.paseo)).pet;
    const missingRes = await service.handleRpc({ op: "open", id: missingBot.id }, mock.paseo);
    assert.equal(missingRes.error, "CHANNEL_NOT_FOUND");

    const noMainBot = (await service.handleRpc({
      op: "create",
      profile: { name: "Neon", discordChannelName: "gemini" },
    }, mock.paseo)).pet;
    const noMainRes = await service.handleRpc({ op: "open", id: noMainBot.id }, mock.paseo);
    // No main tab: falls back to opening the channel workspace itself.
    assert.equal(noMainRes.error, undefined);
    assert.equal(noMainRes.agent, undefined);
    assert.equal(noMainRes.workspace.id, geminiWs.id);

    // list still succeeds cleanly with resolvedAgentId: null
    const listRes = await service.handleRpc({ op: "list" }, mock.paseo);
    assert.equal(listRes.error, undefined);
    assert.equal(listRes.pets.length, 2);
    assert.equal(listRes.pets[0].resolvedAgentId, null);
    assert.equal(listRes.pets[1].resolvedAgentId, null);
    assert.deepEqual(mock.forbiddenCalls, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
