import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import {
  NATIVE_WORKSPACE_MODE,
  SHARED_BOTS_WORKSPACE_MARKER,
  SHARED_BOTS_WORKSPACE_TITLE,
} from "../server/native-bots.ts";
import { BOT_ID_LABEL_KEY, PET_HOST_KEY, PET_ID_KEY } from "../shared/pets.ts";

function createDualModeMockPaseo({ workspaces = [], agents = [], providers } = {}) {
  let wsSeq = 0;
  let agtSeq = 0;
  const state = {
    workspaces: workspaces.map((w) => structuredClone(w)),
    agents: agents.map((a) => structuredClone(a)),
    listAgentsCalls: [],
    createdWorkspaces: [],
    createdAgents: [],
    archivedAgents: [],
    archivedWorkspaces: [],
  };

  const providerCatalog = providers ?? {
    async listAvailable() {
      return {
        providers: [
          { provider: "claude", available: true },
          { provider: "antigravity", available: true },
        ],
      };
    },
    async listModels(provider) {
      if (provider === "claude") {
        return {
          models: [
            {
              id: "claude-opus-5-5",
              label: "Claude Opus",
              isDefault: true,
              thinkingOptions: [{ id: "high", label: "High" }, { id: "max", label: "Max" }],
            },
            {
              id: "claude-sonnet-5-5",
              label: "Claude Sonnet",
              thinkingOptions: [{ id: "medium", label: "Medium" }],
            },
          ],
        };
      }
      if (provider === "antigravity") {
        return {
          models: [
            {
              id: "gemini-4-neon",
              label: "Gemini 4 Neon",
              isDefault: true,
              thinkingOptions: [{ id: "high", label: "High" }],
            },
          ],
        };
      }
      return { models: [] };
    },
    async listModes(provider) {
      if (provider === "claude") {
        return { modes: [{ id: "plan", label: "Plan" }, { id: "bypassPermissions", label: "Bypass" }] };
      }
      return { modes: [{ id: "plan", label: "Plan" }, { id: "full-access", label: "Full access" }] };
    },
  };

  function makeWorkspaceHandle(ws) {
    return {
      id: ws.id,
      async refresh() {
        const current = state.workspaces.find((item) => item.id === ws.id);
        return current ? structuredClone(current) : null;
      },
      async archive() {
        const current = state.workspaces.find((item) => item.id === ws.id);
        if (current) current.archivingAt = new Date().toISOString();
        state.archivedWorkspaces.push(ws.id);
        return { archivedAt: current?.archivingAt ?? null };
      },
      agents: {
        async create(opts) {
          agtSeq += 1;
          const [provider, model] = String(opts.config.provider).split("/");
          const created = {
            id: `agt_native_${agtSeq}`,
            workspaceId: ws.id,
            cwd: ws.workspaceDirectory,
            title: opts.title ?? null,
            provider,
            model: model ?? null,
            thinkingOptionId: opts.config.thinkingOptionId ?? null,
            currentModeId: opts.config.modeId ?? null,
            background: Boolean(opts.background),
            archivedAt: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            metadata: structuredClone(opts.metadata ?? {}),
            labels: structuredClone(opts.labels ?? {}),
          };
          state.agents.push(created);
          state.createdAgents.push({ workspaceId: ws.id, opts: structuredClone(opts), agent: structuredClone(created) });
          return { id: created.id };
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
    providers: providerCatalog,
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
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          metadata: structuredClone(opts.metadata ?? {}),
        };
        state.workspaces.push(created);
        state.createdWorkspaces.push({ opts: structuredClone(opts), workspace: structuredClone(created) });
        return makeWorkspaceHandle(created);
      },
      ref(id) {
        return makeWorkspaceHandle({ id, workspaceDirectory: state.workspaces.find((w) => w.id === id)?.workspaceDirectory ?? "" });
      },
    },
    agents: {
      async list(opts = {}) {
        state.listAgentsCalls.push(structuredClone(opts));
        const includeBackground = Boolean(opts.includeBackground);
        const wsById = new Map(state.workspaces.map((w) => [w.id, w]));
        // Mirror Paseo's agent/directory.js:69-94 trap: non-background agents inside a
        // background: true workspace are hidden when includeBackground is false.
        const entries = state.agents
          .filter((agent) => {
            const ws = wsById.get(agent.workspaceId);
            const inBgWorkspace = Boolean(ws?.background);
            if (!includeBackground && (agent.background || inBgWorkspace)) return false;
            return true;
          })
          .map((agent) => ({ agent: structuredClone(agent) }));
        return { entries, pageInfo: { nextCursor: null } };
      },
      ref(id) {
        return {
          id,
          async refresh() {
            const current = state.agents.find((a) => a.id === id);
            return current ? { agent: structuredClone(current) } : null;
          },
          async archive() {
            const current = state.agents.find((a) => a.id === id);
            if (current) current.archivedAt = new Date().toISOString();
            state.archivedAgents.push(id);
            return { archivedAt: current?.archivedAt ?? new Date().toISOString() };
          },
        };
      },
    },
  };

  return { paseo, state };
}

test("dual-mode coexistence: Discord bot stays untouched while native bot creates bg workspace + labeled agent, reuses it, and rolls newSession", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-p1-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-p1-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-p1-cwd-")));

  const discordWs = {
    id: "wks_discord_claude",
    workspaceDirectory: workDir,
    title: "#claude",
    background: false,
    archivingAt: null,
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
    metadata: { "discord-channel": "ch_claude", "discord-channel-name": "claude" },
  };
  const discordMain = {
    id: "agt_discord_main",
    workspaceId: "wks_discord_claude",
    cwd: workDir,
    provider: "claude",
    model: "claude-opus-5-5",
    thinkingOptionId: "high",
    currentModeId: "bypassPermissions",
    background: false,
    archivedAt: null,
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:30:00.000Z",
    labels: { source: "discord", bot: "claude", "discord-channel": "ch_claude", channel: "claude" },
  };

  try {
    assert.equal(NATIVE_WORKSPACE_MODE, "background-per-bot");
    const mock = createDualModeMockPaseo({ workspaces: [discordWs], agents: [discordMain] });
    const service = createPetService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });
    let changeEvents = 0;
    service.subscribe(async () => { changeEvents += 1; });

    // 1. Create Discord-bound Opus + Paseo-native Atlas
    const opus = (await service.handleRpc({
      op: "create",
      profile: { name: "Opus", discordChannelName: "claude" },
    }, mock.paseo)).pet;
    assert.equal(opus.mode, "discord");

    const atlas = (await service.handleRpc({
      op: "create",
      profile: {
        name: "Atlas",
        mode: "native",
        cwd: workDir,
        agentConfig: { provider: "antigravity" },
        rolePrompt: "Test persona",
      },
    }, mock.paseo)).pet;
    assert.equal(atlas.mode, "native");
    assert.equal(atlas.slug, "atlas");
    assert.equal(atlas.memoryFile, "atlas.md");
    assert.equal(mock.state.createdWorkspaces.length, 0);
    assert.equal(mock.state.createdAgents.length, 0);

    // 2. Open Discord Opus -> read-only, zero Paseo mutations
    const openOpus = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    assert.equal(openOpus.agent.id, "agt_discord_main");
    assert.equal(mock.state.createdWorkspaces.length, 0);

    // 3. Open native Atlas -> creates background workspace + non-background main agent with exact labels/metadata
    const openAtlas1 = await service.handleRpc({ op: "open", id: atlas.id }, mock.paseo);
    assert.equal(openAtlas1.error, undefined);
    assert.equal(openAtlas1.agent.id, "agt_native_1");
    assert.equal(mock.state.createdWorkspaces.length, 1);
    assert.equal(mock.state.createdAgents.length, 1);

    const createdWs = mock.state.createdWorkspaces[0];
    assert.equal(createdWs.opts.background, true);
    assert.equal(createdWs.opts.title, "Atlas");
    assert.equal(createdWs.opts.source.path, workDir);
    assert.deepEqual(createdWs.opts.metadata, { [PET_ID_KEY]: atlas.id });

    const createdAgt = mock.state.createdAgents[0];
    assert.equal(createdAgt.opts.background, undefined); // defaults to false
    assert.equal(createdAgt.opts.title, "Atlas");
    assert.deepEqual(createdAgt.opts.config, {
      provider: "antigravity/gemini-4-neon",
      modeId: "full-access",
    });
    assert.deepEqual(createdAgt.opts.metadata, {
      [PET_ID_KEY]: atlas.id,
      [PET_HOST_KEY]: "srv_test",
    });
    assert.deepEqual(createdAgt.opts.labels, {
      source: "paseo-bots",
      bot: "atlas",
      channel: "Atlas",
      [BOT_ID_LABEL_KEY]: atlas.id,
    });

    // 4. Re-opening Atlas reuses existing agent & workspace (zero extra creates)
    const openAtlas2 = await service.handleRpc({ op: "open", id: atlas.id }, mock.paseo);
    assert.equal(openAtlas2.agent.id, "agt_native_1");
    assert.equal(mock.state.createdWorkspaces.length, 1);
    assert.equal(mock.state.createdAgents.length, 1);

    // 5. list resolves BOTH Discord Opus and native Atlas (via includeBackground: true!)
    const list1 = await service.handleRpc({ op: "list" }, mock.paseo);
    assert.equal(list1.error, undefined);
    assert.equal(mock.state.listAgentsCalls.at(-1).includeBackground, true);
    const byName = new Map(list1.pets.map((p) => [p.name, p]));
    assert.equal(byName.get("Opus").resolvedAgentId, "agt_discord_main");
    assert.equal(byName.get("Atlas").resolvedAgentId, "agt_native_1");

    // 6. newSession: simulate live in-chat model switch on Atlas, write a handoff file, then rotate via agentId
    const liveAtlas = mock.state.agents.find((a) => a.id === "agt_native_1");
    liveAtlas.provider = "claude";
    liveAtlas.model = "claude-sonnet-5-5";
    liveAtlas.thinkingOptionId = "medium";
    liveAtlas.currentModeId = "bypassPermissions";

    const handoffFile = join(botsDir, "handoffs", "atlas.md");
    await writeFile(handoffFile, "<!-- targetAgentId: agt_native_1 -->\nold turns");

    const changesBefore = changeEvents;
    const rotated = await service.handleRpc({ op: "newSession", agentId: "agt_native_1" }, mock.paseo);
    assert.equal(rotated.error, undefined);
    assert.equal(rotated.agent.id, "agt_native_2");
    assert.deepEqual(mock.state.archivedAgents, ["agt_native_1"]);
    assert.equal(mock.state.createdWorkspaces.length, 1); // reuses same workspace
    assert.equal(mock.state.createdAgents.length, 2);
    assert.ok(changeEvents > changesBefore);

    // Inherited the live switched provider/model/thinking/mode and preserved labels
    const rotatedAgt = mock.state.createdAgents[1];
    assert.deepEqual(rotatedAgt.opts.config, {
      provider: "claude/claude-sonnet-5-5",
      thinkingOptionId: "medium",
      modeId: "bypassPermissions",
    });
    assert.deepEqual(rotatedAgt.opts.labels, {
      source: "paseo-bots",
      bot: "atlas",
      channel: "Atlas",
      [BOT_ID_LABEL_KEY]: atlas.id,
    });
    assert.equal(await readFile(handoffFile, "utf8"), "");

    // 7. newSession refuses Discord bots and unknown agents without mutations
    const badDiscord = await service.handleRpc({ op: "newSession", id: opus.id }, mock.paseo);
    assert.equal(badDiscord.error, "NOT_NATIVE_BOT");
    const badUnknown = await service.handleRpc({ op: "newSession", agentId: "agt_random" }, mock.paseo);
    assert.equal(badUnknown.error, "NOT_NATIVE_BOT");
    assert.equal(mock.state.archivedAgents.length, 1);

    // 8. Delete native Atlas archives its agent & bg workspace; delete Discord Opus mutates NOTHING in Paseo
    await service.handleRpc({ op: "delete", id: atlas.id }, mock.paseo);
    assert.deepEqual(mock.state.archivedAgents, ["agt_native_1", "agt_native_2"]);
    assert.deepEqual(mock.state.archivedWorkspaces, ["wks_native_1"]);

    await service.handleRpc({ op: "delete", id: opus.id }, mock.paseo);
    assert.deepEqual(mock.state.archivedAgents, ["agt_native_1", "agt_native_2"]);
    assert.deepEqual(mock.state.archivedWorkspaces, ["wks_native_1"]);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test("switching Discord bot to native inherits live Discord agent config and switching back is non-destructive", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-switch-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-switch-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-switch-cwd-")));

  const discordWs = {
    id: "wks_discord_claude",
    workspaceDirectory: workDir,
    title: "#claude",
    background: false,
    archivingAt: null,
    createdAt: "2026-12-06T10:00:00.000Z",
    updatedAt: "2026-12-06T12:00:00.000Z",
    metadata: { "discord-channel": "ch_claude", "discord-channel-name": "claude" },
  };
  const discordMain = {
    id: "agt_discord_main",
    workspaceId: "wks_discord_claude",
    cwd: workDir,
    provider: "claude",
    model: "claude-opus-5-5",
    thinkingOptionId: "max",
    currentModeId: "bypassPermissions",
    background: false,
    archivedAt: null,
    createdAt: "2026-12-06T12:00:00.000Z",
    updatedAt: "2026-12-06T12:30:00.000Z",
    labels: { source: "discord", bot: "claude", "discord-channel": "ch_claude", channel: "claude" },
  };

  try {
    const mock = createDualModeMockPaseo({ workspaces: [discordWs], agents: [discordMain] });
    const service = createPetService(Promise.resolve(dataDir), { botsDir, legacyPetsFile: null });

    const opus = (await service.handleRpc({
      op: "create",
      profile: { name: "Opus", discordChannelName: "claude", cwd: workDir },
    }, mock.paseo)).pet;

    // list exposes liveAgentConfig from the active Discord main agent
    const listed = await service.handleRpc({ op: "list" }, mock.paseo);
    assert.deepEqual(listed.pets[0].liveAgentConfig, {
      provider: "claude",
      model: "claude-opus-5-5",
      thinkingOptionId: "max",
      modeId: "bypassPermissions",
    });

    // Switch to native without passing explicit agentConfig -> auto-populates from live Discord agent
    const switched = await service.handleRpc({
      op: "update",
      id: opus.id,
      profile: { mode: "native" },
    }, mock.paseo);
    assert.equal(switched.error, undefined);
    assert.equal(switched.pet.mode, "native");
    assert.equal(switched.pet.discordChannelName, "claude");
    assert.deepEqual(switched.pet.agentConfig, {
      provider: "claude",
      model: "claude-opus-5-5",
      thinkingOptionId: "max",
      modeId: "bypassPermissions",
    });

    // Open lazily creates native agent using inherited config; Discord workspace untouched
    const openedNative = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    assert.equal(openedNative.agent.id, "agt_native_1");
    assert.deepEqual(mock.state.createdAgents[0].opts.config, {
      provider: "claude/claude-opus-5-5",
      thinkingOptionId: "max",
      modeId: "bypassPermissions",
    });
    assert.equal(mock.state.archivedWorkspaces.length, 0);

    // Switch back to discord -> immediately resolves Discord main tab again
    const reverted = await service.handleRpc({
      op: "update",
      id: opus.id,
      profile: { mode: "discord" },
    }, mock.paseo);
    assert.equal(reverted.error, undefined);
    const openedDiscord = await service.handleRpc({ op: "open", id: opus.id }, mock.paseo);
    assert.equal(openedDiscord.agent.id, "agt_discord_main");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test("shared-visible fallback workspace mode reuses one non-background Bots workspace and never archives it on bot delete", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-shared-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-shared-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-shared-cwd-")));

  try {
    const mock = createDualModeMockPaseo();
    const service = createPetService(Promise.resolve(dataDir), {
      botsDir,
      legacyPetsFile: null,
      workspaceMode: "shared-visible",
    });

    const botA = (await service.handleRpc({ op: "create", profile: { name: "Alpha", mode: "native", cwd: workDir } }, mock.paseo)).pet;
    const botB = (await service.handleRpc({ op: "create", profile: { name: "Beta", mode: "native", cwd: workDir } }, mock.paseo)).pet;

    await service.handleRpc({ op: "open", id: botA.id }, mock.paseo);
    await service.handleRpc({ op: "open", id: botB.id }, mock.paseo);

    assert.equal(mock.state.createdWorkspaces.length, 1);
    assert.equal(mock.state.createdWorkspaces[0].opts.background, false);
    assert.equal(mock.state.createdWorkspaces[0].opts.title, SHARED_BOTS_WORKSPACE_TITLE);
    assert.deepEqual(mock.state.createdWorkspaces[0].opts.metadata, { [PET_ID_KEY]: SHARED_BOTS_WORKSPACE_MARKER });

    // Deleting botA archives its agent but keeps the shared workspace intact
    await service.handleRpc({ op: "delete", id: botA.id }, mock.paseo);
    assert.deepEqual(mock.state.archivedAgents, ["agt_native_1"]);
    assert.deepEqual(mock.state.archivedWorkspaces, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(botsDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test("agent-options lists available providers, models, thinking options, and modes", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-opts-data-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-opts-cwd-")));

  try {
    const mock = createDualModeMockPaseo();
    const service = createPetService(Promise.resolve(dataDir));

    const providersRes = await service.handleRpc({ op: "agent-options", cwd: workDir }, mock.paseo);
    assert.deepEqual(providersRes.agentOptions.providers, ["claude", "antigravity"]);

    const detailsRes = await service.handleRpc({
      op: "agent-options",
      cwd: workDir,
      config: { provider: "claude" },
    }, mock.paseo);
    assert.equal(detailsRes.agentOptions.models.length, 2);
    assert.equal(detailsRes.agentOptions.modes.length, 2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});
