import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService, validateWorkingDirectory } from "../index.server.ts";
import { PET_HOST_KEY, PET_ID_KEY } from "../shared/pets.ts";

function createMockPaseo({ initialWorkspaces = [], initialAgents = [] } = {}) {
  const workspaces = new Map(initialWorkspaces.map((w) => [w.id, structuredClone(w)]));
  const agents = new Map(initialAgents.map((a) => [a.id, structuredClone(a)]));
  let wsSeq = 0;
  let agtSeq = 0;
  const archivedWorkspaces = [];
  const archivedAgents = [];
  const createdWorkspaces = [];
  const createdAgents = [];

  const providers = {
    async listAvailable() {
      return {
        providers: [
          { provider: "antigravity", available: true },
          { provider: "claude", available: true },
        ],
      };
    },
    async listModels(provider) {
      if (provider === "antigravity") {
        return {
          models: [
            {
              id: "claude-opus-5-5",
              label: "Claude Opus 5.5",
              isDefault: false,
              thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
            },
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              isDefault: true,
              thinkingOptions: [{ id: "low", label: "Low" }, { id: "medium", label: "Medium" }, { id: "high", label: "High" }],
            },
          ],
        };
      }
      return { models: [{ id: "default", label: "Default", isDefault: true }] };
    },
    async listModes() {
      return { modes: [{ id: "full-access", label: "Full access" }] };
    },
  };

  function makeWorkspaceHandle(id) {
    return {
      id,
      async refresh() {
        return workspaces.get(id) ?? null;
      },
      async archive() {
        const ws = workspaces.get(id);
        if (ws) ws.archivingAt = new Date().toISOString();
        archivedWorkspaces.push(id);
        return {};
      },
      agents: {
        async create(options) {
          const ws = workspaces.get(id);
          const agentId = `agt_pet_${++agtSeq}`;
          const record = {
            id: agentId,
            workspaceId: id,
            cwd: ws.workspaceDirectory,
            title: options.title,
            config: options.config,
            metadata: structuredClone(options.metadata ?? {}),
            archivedAt: null,
          };
          agents.set(agentId, record);
          createdAgents.push(record);
          return { id: agentId };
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
      ref: makeWorkspaceHandle,
      async create(options) {
        const id = `wks_pet_${++wsSeq}`;
        const record = {
          id,
          workspaceDirectory: options.source.path,
          title: options.title,
          background: Boolean(options.background),
          metadata: structuredClone(options.metadata ?? {}),
          archivingAt: null,
          pinnedAt: null,
        };
        workspaces.set(id, record);
        createdWorkspaces.push(record);
        return makeWorkspaceHandle(id);
      },
    },
    agents: {
      ref(id) {
        return {
          id,
          async refresh() {
            const agent = agents.get(id);
            return agent ? { agent: structuredClone(agent) } : null;
          },
          async archive() {
            const agent = agents.get(id);
            if (agent) agent.archivedAt = new Date().toISOString();
            archivedAgents.push(id);
            return {};
          },
        };
      },
    },
  };

  return { paseo, workspaces, agents, archivedWorkspaces, archivedAgents, createdWorkspaces, createdAgents };
}

test("rejects missing, file, relative, and plugin-data working directories without mkdir", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-pets-val-")));
  const dataDir = join(root, "plugin-data");
  const filePath = join(root, "plain.txt");
  const missingPath = join(root, "does-not-exist");
  await writeFile(filePath, "hello");
  try {
    await assert.rejects(() => validateWorkingDirectory(missingPath, dataDir), /INVALID_WORKING_DIRECTORY/);
    await assert.rejects(() => validateWorkingDirectory(filePath, dataDir), /INVALID_WORKING_DIRECTORY/);
    await assert.rejects(() => validateWorkingDirectory("relative/path", dataDir), /INVALID_WORKING_DIRECTORY/);
    await assert.rejects(() => validateWorkingDirectory("bad\0path", dataDir), /INVALID_WORKING_DIRECTORY/);
    await assert.rejects(() => validateWorkingDirectory(dataDir, dataDir), /INVALID_WORKING_DIRECTORY/);

    // Verify missingPath was never created
    const entries = await readdir(root);
    assert.deepEqual(entries.sort(), ["plain.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("read-only custom workingDirectory (0o555) is never written to, mkdir'd, or deleted across full pet lifecycle", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-pets-ro-")));
  const dataDir = join(root, "plugin-data");
  const vaultDir = join(root, "vault-ro");
  const sentinel = join(vaultDir, "AGENTS.md");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(vaultDir, { recursive: true }));
  await writeFile(sentinel, "# precious vault\n");
  await chmod(vaultDir, 0o555);
  try {
    const { paseo } = createMockPaseo();
    const service = createPetService(Promise.resolve(dataDir));

    const created = await service.handleRpc({
      op: "create",
      profile: {
        name: "Opus",
        avatar: "bits/hexo",
        workingDirectory: vaultDir,
        agentConfig: { provider: "antigravity", model: "claude-opus-5-5", thinkingOptionId: "medium" },
      },
    }, paseo);
    assert.equal(created.error, undefined);
    assert.equal(created.pet.workingDirectory, vaultDir);

    const opened = await service.handleRpc({ op: "open", id: created.pet.id }, paseo);
    assert.equal(opened.error, undefined);
    assert.ok(opened.agent?.id);

    const updated = await service.handleRpc({
      op: "update",
      id: created.pet.id,
      profile: { name: "Opus Renamed" },
    }, paseo);
    assert.equal(updated.error, undefined);

    const deleted = await service.handleRpc({ op: "delete", id: created.pet.id }, paseo);
    assert.equal(deleted.error, undefined);

    // Failed create with invalid model must also leave vaultDir untouched
    const failed = await service.handleRpc({
      op: "create",
      profile: {
        name: "Bad",
        workingDirectory: vaultDir,
        agentConfig: { provider: "antigravity", model: "nonexistent-model" },
      },
    }, paseo);
    assert.equal(failed.error, "PET_MODEL_UNAVAILABLE");

    assert.deepEqual(await readdir(vaultDir), ["AGENTS.md"]);
    assert.equal(await readFile(sentinel, "utf8"), "# precious vault\n");
  } finally {
    await chmod(vaultDir, 0o755).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("two pets sharing vault cwd are isolated from each other and never interfere with #claude channel workspace/agent", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paseo-pets-iso-")));
  const dataDir = join(root, "plugin-data");
  const vaultDir = join(root, "vault");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(vaultDir, { recursive: true }));

  const claudeWs = {
    id: "wks_1d77f328add7747b",
    workspaceDirectory: vaultDir,
    title: "#claude",
    background: false,
    metadata: { "discord-channel": "1578828910941044836", "discord-channel-name": "claude" },
    archivingAt: null,
    pinnedAt: null,
  };
  const claudeAgent = {
    id: "agt_claude_main",
    workspaceId: claudeWs.id,
    cwd: vaultDir,
    title: "#claude",
    labels: { bot: "claude", "discord-channel": "1578828910941044836" },
    metadata: {},
    archivedAt: null,
  };

  try {
    const mock = createMockPaseo({ initialWorkspaces: [claudeWs], initialAgents: [claudeAgent] });
    const service = createPetService(Promise.resolve(dataDir));

    const opus = (await service.handleRpc({
      op: "create",
      profile: {
        name: "Opus",
        avatar: "bits/hexo",
        workingDirectory: vaultDir,
        agentConfig: { provider: "antigravity", model: "claude-opus-5-5", thinkingOptionId: "medium", modeId: "full-access" },
      },
    }, mock.paseo)).pet;

    const neon = (await service.handleRpc({
      op: "create",
      profile: {
        name: "Neon",
        avatar: "classics/pinch",
        workingDirectory: vaultDir,
        agentConfig: { provider: "antigravity", model: "gemini-4-neon", thinkingOptionId: "medium", modeId: "full-access" },
      },
    }, mock.paseo)).pet;

    const opusOpen1 = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    const neonOpen1 = await service.handleRpc({ op: "open", id: neon.id }, mock.paseo);
    assert.equal(opusOpen1.error, undefined);
    assert.equal(neonOpen1.error, undefined);

    // Distinct workspaces & distinct agents, both background with explicit pet-id metadata
    assert.notEqual(opusOpen1.pet.workspaceId, neonOpen1.pet.workspaceId);
    assert.notEqual(opusOpen1.pet.workspaceId, claudeWs.id);
    assert.notEqual(neonOpen1.pet.workspaceId, claudeWs.id);
    assert.notEqual(opusOpen1.agent.id, neonOpen1.agent.id);

    const opusWsSnap = mock.workspaces.get(opusOpen1.pet.workspaceId);
    const neonWsSnap = mock.workspaces.get(neonOpen1.pet.workspaceId);
    assert.equal(opusWsSnap.background, true);
    assert.equal(neonWsSnap.background, true);
    assert.equal(opusWsSnap.metadata[PET_ID_KEY], opus.id);
    assert.equal(neonWsSnap.metadata[PET_ID_KEY], neon.id);

    const opusAgentSnap = mock.agents.get(opusOpen1.agent.id);
    const neonAgentSnap = mock.agents.get(neonOpen1.agent.id);
    assert.equal(opusAgentSnap.config.provider, "antigravity/claude-opus-5-5");
    assert.equal(opusAgentSnap.config.thinkingOptionId, "medium");
    assert.equal(opusAgentSnap.metadata[PET_ID_KEY], opus.id);
    assert.equal(opusAgentSnap.metadata[PET_HOST_KEY], "srv_test");
    assert.equal(neonAgentSnap.config.provider, "antigravity/gemini-4-neon");
    assert.equal(neonAgentSnap.config.thinkingOptionId, "medium");

    // Re-opening Opus resumes the exact same agent without creating a second one
    const opusOpen2 = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    assert.equal(opusOpen2.agent.id, opusOpen1.agent.id);
    assert.equal(mock.createdAgents.length, 2);

    // Archiving Opus's chat makes the next click open a fresh chat in Opus's same workspace
    mock.agents.get(opusOpen1.agent.id).archivedAt = new Date().toISOString();
    const opusOpen3 = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    assert.notEqual(opusOpen3.agent.id, opusOpen1.agent.id);
    assert.equal(opusOpen3.pet.workspaceId, opusOpen1.pet.workspaceId);

    // Deleting Opus archives ONLY Opus's agent & workspace — Neon and #claude are untouched
    const del = await service.handleRpc({ op: "delete", id: opus.id }, mock.paseo);
    assert.equal(del.error, undefined);
    assert.deepEqual(mock.archivedAgents, [opusOpen3.agent.id]);
    assert.deepEqual(mock.archivedWorkspaces, [opusOpen1.pet.workspaceId]);

    assert.equal(mock.workspaces.get(claudeWs.id).archivingAt, null);
    assert.deepEqual(mock.workspaces.get(claudeWs.id).metadata, claudeWs.metadata);
    assert.equal(mock.agents.get(claudeAgent.id).archivedAt, null);
    assert.deepEqual(mock.agents.get(claudeAgent.id).metadata, {});

    assert.equal(mock.workspaces.get(neonOpen1.pet.workspaceId).archivingAt, null);
    assert.equal(mock.agents.get(neonOpen1.agent.id).archivedAt, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
