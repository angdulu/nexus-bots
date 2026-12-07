import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginNotifications, PluginNotificationSendInput, PluginServerContext } from "@getpaseo/plugin/server";
import { createInboxStore } from "./server/inbox.ts";
import { createPetStore, type StoredBot } from "./server/store.ts";
import { createTodoStore, resolveTodoFilePath, type TodoLockOptions } from "./server/todos.ts";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "./shared/briefings.ts";
import { normalizeChannelName, notifyRpc, petChanges, petRpc, pushBody, type Pet } from "./shared/pets.ts";
import { todoChanges, todosRpc } from "./shared/todos.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];
type WorkspaceEntry = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

const readableErrors = new Set([
  "BOT_NOT_FOUND",
  "BRIEFING_NOT_FOUND",
  "CHANNEL_NOT_CONFIGURED",
  "CHANNEL_NOT_FOUND",
  "CHANNEL_NO_MAIN_TAB",
  "TODO_NOT_FOUND",
  "UNSUPPORTED_TODO_VERSION",
  "INVALID_TODO_STORE",
  "INVALID_TODO_INPUT",
  "TODO_LOCK_TIMEOUT",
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

export type PetServiceOptions = {
  now?: () => number;
  todoFile?: string;
  todoLock?: TodoLockOptions;
  todoWatchPollMs?: number;
};

export function createPetService(dataPath: Promise<string>, options?: PetServiceOptions) {
  const storeReady = dataPath.then((path) => createPetStore(path));
  const inboxReady = dataPath.then((path) => createInboxStore(path, options));
  const todoStore = createTodoStore(options?.todoFile ?? resolveTodoFilePath(), {
    now: options?.now,
    lock: options?.todoLock,
  });
  const listeners = new Set<() => Promise<void>>();
  const briefingListeners = new Set<() => Promise<void>>();
  const todoListeners = new Set<() => Promise<void>>();
  let stopTodoWatch: (() => void) | null = null;
  let selfServerId: Promise<string> | undefined;

  function notify() {
    for (const listener of listeners) void listener().catch(() => undefined);
  }

  function notifyBriefings() {
    for (const listener of briefingListeners) void listener().catch(() => undefined);
  }

  function notifyTodos() {
    for (const listener of todoListeners) void listener().catch(() => undefined);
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

  async function handleBriefings(input: typeof briefingsRpc.input._output) {
    try {
      const inbox = await inboxReady;
      switch (input.op) {
        case "list":
          return await inbox.list();
        case "read": {
          const { item, unread, changed } = await inbox.markRead(input.id);
          if (changed) notifyBriefings();
          return { item, unread };
        }
        case "readAll": {
          const { unread, changed } = await inbox.markAllRead();
          if (changed) notifyBriefings();
          return { unread };
        }
      }
    } catch (error) {
      return { error: errorCode(error) };
    }
  }

  async function handleTodos(input: typeof todosRpc.input._output) {
    try {
      switch (input.op) {
        case "list":
          return await todoStore.list();
        case "add": {
          const result = await todoStore.add({
            title: input.title,
            due: input.due,
            note: input.note,
          });
          notifyTodos();
          return result;
        }
        case "done": {
          const result = await todoStore.done(input.id);
          notifyTodos();
          return result;
        }
        case "undo": {
          const { todo, urgentCount, changed } = await todoStore.undo(input.id);
          if (changed) notifyTodos();
          return { todo, urgentCount };
        }
        case "update": {
          const result = await todoStore.update(input.id, {
            title: input.title,
            due: input.due,
            note: input.note,
          });
          notifyTodos();
          return result;
        }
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
    let itemId: string | undefined;
    try {
      const inbox = await inboxReady;
      const item = await inbox.append({
        title: input.title,
        body: input.body,
        channel: input.channel,
      });
      itemId = item.id;
      notifyBriefings();
    } catch (error) {
      console.error("Bots inbox:", error instanceof Error ? error.message : error);
    }

    const message: PluginNotificationSendInput = { title: input.title.trim(), body: pushBody(input.body) };
    if (input.key) message.key = input.key;
    let openedAgent = false;
    if (input.channel) {
      // Best effort: when channel resolves, tapping the push opens that bot's main chat.
      try {
        const [workspaces, agents] = await Promise.all([listActiveWorkspaces(paseo), listActiveAgents(paseo)]);
        const { agent } = findChannelMainAgent(input.channel, workspaces, agents);
        message.open = { type: "agent", agentId: agent.id };
        openedAgent = true;
      } catch { /* fall back to briefings screen */ }
    }
    if (!openedAgent && itemId) {
      message.open = { type: "screen", screenId: BRIEFINGS_SCREEN_ID, params: { id: itemId } };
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
    handleBriefings,
    handleTodos,
    handleNotify,
    subscribe(listener: () => Promise<void>) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeBriefings(listener: () => Promise<void>) {
      briefingListeners.add(listener);
      return () => { briefingListeners.delete(listener); };
    },
    subscribeTodos(listener: () => Promise<void>) {
      todoListeners.add(listener);
      if (!stopTodoWatch) {
        stopTodoWatch = todoStore.watch(() => notifyTodos(), { pollMs: options?.todoWatchPollMs });
      }
      return () => {
        todoListeners.delete(listener);
        if (todoListeners.size === 0 && stopTodoWatch) {
          stopTodoWatch();
          stopTodoWatch = null;
        }
      };
    },
    dispose() {
      listeners.clear();
      briefingListeners.clear();
      todoListeners.clear();
      if (stopTodoWatch) {
        stopTodoWatch();
        stopTodoWatch = null;
      }
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const root = join(home, "plugin-data", "paseo-pets");
  const dataPath = mkdir(root, { recursive: true, mode: 0o700 }).then(() => realpath(root));
  const service = createPetService(dataPath);

  server.handle(petRpc, (input, { paseo }) => service.handleRpc(input, paseo));
  server.handle(briefingsRpc, (input) => service.handleBriefings(input));
  server.handle(todosRpc, (input) => service.handleTodos(input));
  server.handle(notifyRpc, (input, { paseo }) => service.handleNotify(input, paseo, server.notifications));
  server.handle(petChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribe(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(briefingChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeBriefings(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(todoChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeTodos(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    service.dispose();
  };
}
