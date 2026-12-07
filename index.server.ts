import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginNotifications, PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { createPetStore, type StoredBot } from "./server/store.ts";
import { normalizeChannelName, notifyRpc, petChanges, petRpc, pushBody, type Pet } from "./shared/pets.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];
type WorkspaceEntry = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

const readableErrors = new Set([
  "BOT_NOT_FOUND",
  "CHANNEL_NOT_CONFIGURED",
  "CHANNEL_NOT_FOUND",
  "CHANNEL_NO_MAIN_TAB",
]);

class NoMainTabError extends Error {
  readonly workspace: WorkspaceEntry;
  constructor(workspace: WorkspaceEntry) {
    super("CHANNEL_NO_MAIN_TAB");
    this.workspace = workspace;
  }
}

function recencyKey(item: { updatedAt?: string | null; createdAt?: string | null }): string {
  return item.updatedAt ?? item.createdAt ?? "";
}

async function listActiveWorkspaces(paseo: Paseo): Promise<WorkspaceEntry[]> {
  const found: WorkspaceEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.workspaces.list({ includeBackground: false, page: { limit: 100, cursor } });
    for (const ws of page.entries) {
      if (!ws.archivingAt && !ws.background) found.push(ws);
    }
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
  return found;
}

async function listActiveAgents(paseo: Paseo): Promise<ListedAgent[]> {
  const found: ListedAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ includeBackground: false, page: { limit: 100, cursor } });
    for (const { agent } of page.entries) {
      const extra = agent as ListedAgent & { internal?: boolean };
      if (!agent.archivedAt && !agent.background && !extra.internal) found.push(agent);
    }
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
  return found;
}

export function findChannelMainAgent(
  channelName: string,
  workspaces: readonly WorkspaceEntry[],
  agents: readonly ListedAgent[],
): { workspace: WorkspaceEntry; agent: ListedAgent } {
  const target = normalizeChannelName(channelName);
  if (!target) throw new Error("CHANNEL_NOT_CONFIGURED");

  const matchingWorkspaces = workspaces
    .filter((ws) => {
      if (ws.archivingAt || ws.background) return false;
      const meta = ws.metadata ?? {};
      const discordChannelId = meta["discord-channel"];
      if (typeof discordChannelId !== "string" || !discordChannelId) return false;
      return normalizeChannelName(meta["discord-channel-name"]) === target;
    })
    .sort((a, b) => recencyKey(b).localeCompare(recencyKey(a)));

  if (!matchingWorkspaces.length) throw new Error("CHANNEL_NOT_FOUND");
  const workspace = matchingWorkspaces[0];
  const channelId = String(workspace.metadata?.["discord-channel"] ?? "");

  // Match discord-bots main-tab rules exactly: same workspace, unarchived,
  // non-background, non-internal, no parent agent, no discord-parent thread label,
  // and labels["discord-channel"] matches the channel workspace's discord-channel ID.
  const mainTabs = agents
    .filter((agent) => {
      const extra = agent as ListedAgent & { internal?: boolean; parentAgentId?: string | null };
      if (agent.archivedAt || agent.background || extra.internal) return false;
      if (agent.workspaceId !== workspace.id) return false;
      const labels = agent.labels ?? {};
      if (extra.parentAgentId || labels["paseo.parent-agent-id"]) return false;
      if (labels["discord-parent"] || labels["discord-parent-channel"]) return false;
      return labels["discord-channel"] === channelId;
    })
    .sort((a, b) => recencyKey(b).localeCompare(recencyKey(a)));

  if (!mainTabs.length) throw new NoMainTabError(workspace);
  return { workspace, agent: mainTabs[0] };
}

export function createPetService(dataPath: Promise<string>) {
  const storeReady = dataPath.then((path) => createPetStore(path));
  const listeners = new Set<() => Promise<void>>();
  let selfServerId: Promise<string> | undefined;

  function notify() {
    for (const listener of listeners) void listener().catch(() => undefined);
  }

  function currentHostId(paseo: Paseo): Promise<string> {
    return selfServerId ??= paseo.hosts.list().then((dir) => dir.self.serverId)
      .catch((error) => { selfServerId = undefined; throw error; });
  }

  function errorCode(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    if (readableErrors.has(code)) return code;
    console.error("Bots:", error instanceof Error ? error.message : error);
    return "OPERATION_FAILED";
  }

  async function resolveBotList(paseo: Paseo, bots: StoredBot[]): Promise<Pet[]> {
    if (!bots.length) return [];
    let workspaces: WorkspaceEntry[] = [];
    let agents: ListedAgent[] = [];
    try {
      [workspaces, agents] = await Promise.all([listActiveWorkspaces(paseo), listActiveAgents(paseo)]);
    } catch {
      return bots.map((bot) => ({ ...bot, resolvedAgentId: null }));
    }
    return bots.map((bot) => {
      try {
        const { agent } = findChannelMainAgent(bot.discordChannelName, workspaces, agents);
        return { ...bot, resolvedAgentId: agent.id };
      } catch {
        return { ...bot, resolvedAgentId: null };
      }
    });
  }

  async function openBot(paseo: Paseo, id: string) {
    const store = await storeReady;
    const bot = await store.get(id);
    const [hostId, workspaces, agents] = await Promise.all([
      currentHostId(paseo),
      listActiveWorkspaces(paseo),
      listActiveAgents(paseo),
    ]);
    let found: ReturnType<typeof findChannelMainAgent>;
    try {
      found = findChannelMainAgent(bot.discordChannelName, workspaces, agents);
    } catch (error) {
      if (!(error instanceof NoMainTabError)) throw error;
      // No main chat yet (all tabs closed): open the channel workspace itself.
      return {
        workspace: { id: error.workspace.id, hostId },
        pet: { ...bot, resolvedAgentId: null },
      };
    }
    const { agent } = found;
    return {
      agent: { kind: "agent" as const, id: agent.id, hostId, key: JSON.stringify([hostId, agent.id]) },
      pet: { ...bot, resolvedAgentId: agent.id },
    };
  }

  async function handleRpc(input: typeof petRpc.input._output, paseo: Paseo) {
    try {
      const store = await storeReady;
      switch (input.op) {
        case "list":
          return { pets: await resolveBotList(paseo, await store.list()) };
        case "create": {
          const bot = await store.create(input.profile);
          notify();
          return { pet: { ...bot, resolvedAgentId: null } };
        }
        case "update": {
          const bot = await store.update(input.id, input.profile);
          notify();
          return { pet: { ...bot, resolvedAgentId: null } };
        }
        case "delete": {
          // Shortcut-only: NEVER archives or mutates any channel workspace or agent.
          await store.remove(input.id);
          notify();
          return {};
        }
        case "open":
          return await openBot(paseo, input.id);
      }
    } catch (error) {
      return { error: errorCode(error) };
    }
  }

  async function handleNotify(
    input: typeof notifyRpc.input._output,
    paseo: Paseo,
    notifications: PluginNotifications,
  ) {
    const message: PluginNotificationSendInput = { title: input.title, body: pushBody(input.body) };
    if (input.key) message.key = input.key;
    if (input.channel) {
      // Best effort: an unresolved channel still sends the push, just without a tap target.
      try {
        const [workspaces, agents] = await Promise.all([listActiveWorkspaces(paseo), listActiveAgents(paseo)]);
        const { agent } = findChannelMainAgent(input.channel, workspaces, agents);
        message.open = { type: "agent", agentId: agent.id };
      } catch { /* no tap target */ }
    }
    try {
      const result = await notifications.send(message);
      return { status: result.status };
    } catch (error) {
      console.error("Bots notify:", error instanceof Error ? error.message : error);
      return { error: "NOTIFY_FAILED" };
    }
  }

  return {
    handleRpc,
    handleNotify,
    subscribe(listener: () => Promise<void>) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      listeners.clear();
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const root = join(home, "plugin-data", "paseo-pets");
  const dataPath = mkdir(root, { recursive: true, mode: 0o700 }).then(() => realpath(root));
  const service = createPetService(dataPath);

  server.handle(petRpc, (input, { paseo }) => service.handleRpc(input, paseo));
  server.handle(notifyRpc, (input, { paseo }) => service.handleNotify(input, paseo, server.notifications));
  server.handle(petChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribe(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    service.dispose();
  };
}
