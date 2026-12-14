import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBotService } from "../index.server.ts";
import { botRpc } from "../shared/bots.ts";

// Shared Paseo mock for chat management and project tests (not a test file itself).
export function createMockPaseo() {
  let wsSeq = 0;
  let agtSeq = 0;
  const state = { workspaces: [], agents: [], createdAgents: [], archivedAgents: [], reloaded: [], sent: [] };
  const models = [
    { id: "claude-opus-5-5", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }, { id: "low", label: "Low" }] },
    { id: "claude-sonnet-5-5", label: "Sonnet", thinkingOptions: [{ id: "medium", label: "Medium" }] },
  ];
  const providers = {
    async listAvailable() { return { providers: [{ provider: "claude", available: true }, { provider: "codex", available: true }] }; },
    async listModels() { return { models }; },
    async listModes() { return { modes: [{ id: "bypassPermissions", label: "Bypass" }] }; },
  };
  function workspaceHandle(id) {
    return {
      id,
      async refresh() { const ws = state.workspaces.find((w) => w.id === id); return ws ? structuredClone(ws) : null; },
      async archive() { return { archivedAt: null }; },
      agents: {
        async create(opts) {
          const ws = state.workspaces.find((w) => w.id === id);
          const [provider, model] = String(opts.config.provider).split("/");
          const agent = {
            id: opts.agentId ?? `agt_${++agtSeq}`,
            workspaceId: id, cwd: ws.workspaceDirectory, title: opts.title, provider, model: model ?? null,
            thinkingOptionId: opts.config.thinkingOptionId ?? null, currentModeId: opts.config.modeId ?? null,
            status: "idle", background: false, archivedAt: null, pendingPermissions: [],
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
          timeline: { async refetch() { return { entries: [] }; } },
        };
      },
    },
  };
  return { paseo, state };
}

/** Stands in for the daemon's agent.config.apply: model first, then thinking, never reloads. */
export function fakeLiveConfig(mock, behavior = {}) {
  const calls = [];
  async function apply(agentId, patch, expectedProvider) {
    calls.push({ agentId, patch: structuredClone(patch), expectedProvider });
    if (behavior.unsupported) throw new Error("LIVE_CONFIG_UNSUPPORTED");
    const agent = mock.state.agents.find((a) => a.id === agentId);
    if (!agent || agent.provider !== expectedProvider) throw new Error("provider mismatch");
    if (behavior.ignore) return;
    if (patch.modelId !== undefined) agent.model = patch.modelId;
    if (behavior.rejectThinking && patch.thinkingOptionId !== undefined) throw new Error("thinking rejected");
    if (patch.thinkingOptionId !== undefined) agent.thinkingOptionId = patch.thinkingOptionId;
  }
  return { apply, calls };
}

/** A bot service on temp dirs with the mock Paseo; chat-changes events land in `changes`. */
export async function setup(t, serviceOptions = {}) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "bots-mgmt-data-")));
  const botsDir = await realpath(await mkdtemp(join(tmpdir(), "bots-mgmt-store-")));
  const workDir = await realpath(await mkdtemp(join(tmpdir(), "bots-mgmt-cwd-")));
  t.after(() => Promise.all([dataDir, botsDir, workDir].map((dir) => rm(dir, { recursive: true, force: true }))));
  let clock = 1_000;
  const mock = createMockPaseo();
  const makeService = (extra = {}) => createBotService(Promise.resolve(dataDir), {
    botsDir, legacyPetsFile: null, now: () => ++clock, ...serviceOptions, ...extra,
  });
  const service = makeService();
  t.after(() => service.dispose());
  const changes = [];
  service.subscribeChats(async (change) => { changes.push(change); });
  const create = async (name, agentConfig = { provider: "claude" }) => (await service.handleRpc({
    op: "create", profile: { name, cwd: workDir, agentConfig, rolePrompt: `${name} persona` },
  }, mock.paseo)).bot;
  const rpc = (input, on = service) => on.handleRpc(botRpc.input.parse(input), mock.paseo);
  const agent = (id) => mock.state.agents.find((a) => a.id === id);
  return { dataDir, botsDir, workDir, mock, service, makeService, changes, create, rpc, agent };
}
