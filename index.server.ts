import { mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PluginHookEvents,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { listPetAgentOptions, resolvePetConfig, type ProviderCatalog } from "./server/agent-config.ts";
import { createInboxStore } from "./server/inbox.ts";
import { handleAgentOpenBefore as applyNativeBotMemoryOnOpen } from "./server/memory.ts";
import {
  archiveNativeBotResources,
  extractAgentConfigFromSnapshot,
  openOrCreateNativeAgent,
  rotateNativeBotSession,
  validateWorkingDirectory,
  type NativeWorkspaceMode,
} from "./server/native-bots.ts";
import { createRolloverController, type RolloverControllerOptions } from "./server/rollover.ts";
import { createPetStore, resolveBotsDir, type BotLockOptions, type StoredBot } from "./server/store.ts";
import { createTodoStore, resolveTodoFilePath, type TodoLockOptions } from "./server/todos.ts";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "./shared/briefings.ts";
import {
  DEFAULT_BOT_CWD,
  normalizeChannelName,
  nativeTurnPushBody,
  notifyRpc,
  petChanges,
  petRpc,
  pushBody,
  type Pet,
  type PetProfileUpdate,
} from "./shared/pets.ts";
import { todoChanges, todosRpc } from "./shared/todos.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];
type WorkspaceEntry = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

const readableErrors = new Set([
  "AGENT_UNAVAILABLE",
  "BOT_NOT_FOUND",
  "BOT_LOCK_TIMEOUT",
  "BRIEFING_NOT_FOUND",
  "CHANNEL_NOT_CONFIGURED",
  "CHANNEL_NOT_FOUND",
  "CHANNEL_NO_MAIN_TAB",
  "NOT_NATIVE_BOT",
  "INVALID_WORKING_DIRECTORY",
  "PET_AGENT_UNAVAILABLE",
  "PET_PROVIDER_UNAVAILABLE",
  "PET_MODEL_UNAVAILABLE",
  "PET_THINKING_UNAVAILABLE",
  "PET_MODE_UNAVAILABLE",
  "ROLLOVER_BUSY",
  "ROLLOVER_IN_PROGRESS",
  "ROLLOVER_PERMISSION_PENDING",
  "ROLLOVER_QUOTA_ERROR",
  "ROLLOVER_SUBAGENTS_ACTIVE",
  "ROLLOVER_WRAPUP_FAILED",
  "TODO_NOT_DONE",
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

// Note: includeBackground: true is required so non-background native bot agents inside
// background workspaces are visible (see Paseo agent/directory.js:69-94). Background helper
// agents themselves are still excluded via `!agent.background`.
async function listActiveAgents(paseo: Paseo): Promise<ListedAgent[]> {
  const found: ListedAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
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

function matchNativeBot(channel: string, bots: readonly StoredBot[]): StoredBot | undefined {
  const target = normalizeChannelName(channel);
  if (!target) return undefined;
  return bots.find((bot) => {
    if (bot.mode !== "native") return false;
    return (
      normalizeChannelName(bot.slug) === target ||
      normalizeChannelName(bot.name) === target ||
      (Boolean(bot.discordChannelName) && normalizeChannelName(bot.discordChannelName) === target)
    );
  });
}

async function resolveActiveAgentById(
  paseo: Paseo,
  agentId: string,
  listedById?: ReadonlyMap<string, ListedAgent>,
): Promise<ListedAgent | null> {
  const listed = listedById?.get(agentId);
  if (listed && !listed.archivedAt) return listed;
  const ref = paseo.agents.ref?.(agentId);
  if (!ref || typeof ref.refresh !== "function") return null;
  const snap = (await ref.refresh().catch(() => null))?.agent;
  if (!snap || snap.archivedAt) return null;
  return snap as ListedAgent;
}

export type PetServiceOptions = {
  now?: () => number;
  maxBriefings?: number;
  botsDir?: string;
  legacyPetsFile?: string | null;
  botLock?: BotLockOptions;
  workspaceMode?: NativeWorkspaceMode;
  rollover?: RolloverControllerOptions;
  todoFile?: string;
  todoLock?: TodoLockOptions;
  todoWatchPollMs?: number;
};

export function createPetService(dataPath: Promise<string>, options?: PetServiceOptions) {
  const storeReady = dataPath.then((path) => {
    const botsDir = options?.botsDir ?? path;
    const legacyFile = options?.legacyPetsFile !== undefined ? options.legacyPetsFile : join(path, "pets.json");
    return createPetStore(botsDir, { legacyFile, lock: options?.botLock });
  });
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

  // Several clients (sidebar on each device, screens) ask for the list at once after a change
  // event; share one resolution per burst instead of walking Paseo's agents once per caller.
  let listInFlight: Promise<Pet[]> | null = null;

  function notify() {
    listInFlight = null;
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

  const rollover = createRolloverController({
    storeReady,
    dataPath,
    currentHostId,
    notify,
    options: {
      now: options?.now,
      workspaceMode: options?.workspaceMode,
      ...options?.rollover,
    },
  });

  function errorCode(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    if (readableErrors.has(code)) return code;
    console.error("Bots:", error instanceof Error ? error.message : error);
    return "OPERATION_FAILED";
  }

  // A change (notify) drops the shared promise so callers after a write never get pre-write data.
  function listBotsCoalesced(paseo: Paseo, store: Awaited<typeof storeReady>): Promise<Pet[]> {
    if (listInFlight) return listInFlight;
    const pending: Promise<Pet[]> = (async () => resolveBotList(paseo, await store.list()))()
      .finally(() => { if (listInFlight === pending) listInFlight = null; });
    listInFlight = pending;
    return pending;
  }

  async function resolveBotList(paseo: Paseo, bots: StoredBot[]): Promise<Pet[]> {
    if (!bots.length) return [];
    let workspaces: WorkspaceEntry[] = [];
    let agents: ListedAgent[] = [];
    // Workspaces are only needed to find Discord channel main tabs.
    const needsWorkspaces = bots.some((bot) => bot.mode !== "native");
    try {
      [workspaces, agents] = await Promise.all([
        needsWorkspaces ? listActiveWorkspaces(paseo) : Promise.resolve([]),
        listActiveAgents(paseo),
      ]);
    } catch {
      return bots.map((bot) => ({ ...bot, resolvedAgentId: null, liveAgentConfig: null }));
    }
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    return Promise.all(bots.map(async (bot) => {
      if (bot.mode === "native") {
        if (!bot.agentId) return { ...bot, resolvedAgentId: null, liveAgentConfig: null };
        const active = await resolveActiveAgentById(paseo, bot.agentId, agentsById);
        return {
          ...bot,
          resolvedAgentId: active ? active.id : null,
          liveAgentConfig: active ? extractAgentConfigFromSnapshot(active) : null,
        };
      }
      try {
        const { agent } = findChannelMainAgent(bot.discordChannelName, workspaces, agents);
        return {
          ...bot,
          resolvedAgentId: agent.id,
          liveAgentConfig: extractAgentConfigFromSnapshot(agent),
        };
      } catch {
        return { ...bot, resolvedAgentId: null, liveAgentConfig: null };
      }
    }));
  }

  async function openBot(paseo: Paseo, id: string) {
    const store = await storeReady;
    const [bot, hostId] = await Promise.all([store.get(id), currentHostId(paseo)]);

    if (bot.mode === "native") {
      const result = await openOrCreateNativeAgent(paseo, bot, {
        hostId,
        dataRoot: await dataPath,
        workspaceMode: options?.workspaceMode,
      });
      const updated = (result.created || bot.workspaceId !== result.workspaceId || bot.agentId !== result.agentId)
        ? await store.bind(bot.id, { workspaceId: result.workspaceId, agentId: result.agentId })
        : bot;
      if (result.created) notify();
      return {
        agent: { kind: "agent" as const, id: result.agentId, hostId, key: JSON.stringify([hostId, result.agentId]) },
        pet: { ...updated, resolvedAgentId: result.agentId, liveAgentConfig: result.liveAgentConfig },
      };
    }

    const [workspaces, agents] = await Promise.all([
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
        pet: { ...bot, resolvedAgentId: null, liveAgentConfig: null },
      };
    }
    const { agent } = found;
    return {
      agent: { kind: "agent" as const, id: agent.id, hostId, key: JSON.stringify([hostId, agent.id]) },
      pet: { ...bot, resolvedAgentId: agent.id, liveAgentConfig: extractAgentConfigFromSnapshot(agent) },
    };
  }

  async function newSession(paseo: Paseo, input: { id?: string; agentId?: string; wrapUp?: boolean }) {
    const store = await storeReady;
    let bot: StoredBot | undefined;
    if (input.id) {
      bot = await store.get(input.id);
    } else if (input.agentId) {
      bot = await store.findByAgentId(input.agentId);
      if (!bot) throw new Error("NOT_NATIVE_BOT");
    } else {
      throw new Error("BOT_NOT_FOUND");
    }

    if (bot.mode !== "native") throw new Error("NOT_NATIVE_BOT");
    const hostId = await currentHostId(paseo);

    if (input.wrapUp) {
      const rolled = await rollover.manualRollover(paseo, bot.id);
      return {
        agent: { kind: "agent" as const, id: rolled.agentId, hostId, key: JSON.stringify([hostId, rolled.agentId]) },
        pet: { ...rolled.pet, resolvedAgentId: rolled.agentId },
      };
    }

    const rotated = await rotateNativeBotSession(paseo, bot, {
      hostId,
      dataRoot: await dataPath,
      handoffsDir: store.paths.handoffsDir,
      workspaceMode: options?.workspaceMode,
    });
    const updated = await store.bind(bot.id, {
      workspaceId: rotated.workspaceId,
      agentId: rotated.agentId,
    });
    notify();
    return {
      agent: { kind: "agent" as const, id: rotated.agentId, hostId, key: JSON.stringify([hostId, rotated.agentId]) },
      pet: { ...updated, resolvedAgentId: rotated.agentId },
    };
  }

  async function handleReloadIdleBots(
    input: { slugs?: readonly string[] } | undefined,
    paseo: Paseo,
  ) {
    try {
      return await rollover.reloadIdleBots(paseo, { slugs: input?.slugs });
    } catch (error) {
      return { reloaded: [] as string[], skipped: [] as string[], error: errorCode(error) };
    }
  }

  async function handleRpc(input: typeof petRpc.input._output, paseo: Paseo) {
    try {
      const store = await storeReady;
      const root = await dataPath;
      switch (input.op) {
        case "list":
          return { pets: await listBotsCoalesced(paseo, store) };
        case "create": {
          const mode = input.profile.mode ?? "discord";
          let validatedCwd: string | undefined;
          if (mode === "native") {
            validatedCwd = await validateWorkingDirectory(input.profile.cwd ?? DEFAULT_BOT_CWD, root);
            if (input.profile.agentConfig) {
              await resolvePetConfig(paseo.providers as ProviderCatalog, validatedCwd, input.profile.agentConfig);
            }
          }
          const bot = await store.create({
            ...input.profile,
            ...(validatedCwd ? { cwd: validatedCwd } : {}),
          });
          notify();
          return { pet: { ...bot, resolvedAgentId: null } };
        }
        case "update": {
          const existing = await store.get(input.id);
          const nextMode = input.profile.mode ?? existing.mode;
          const patch: PetProfileUpdate = { ...input.profile };
          if (existing.mode === "discord" && nextMode === "native" && patch.agentConfig === undefined && !existing.agentConfig) {
            // Best-effort: inherit provider/model/thinking/mode from the live Discord main agent.
            try {
              const [workspaces, agents] = await Promise.all([listActiveWorkspaces(paseo), listActiveAgents(paseo)]);
              const { agent } = findChannelMainAgent(existing.discordChannelName, workspaces, agents);
              const detected = extractAgentConfigFromSnapshot(agent);
              if (detected) patch.agentConfig = detected;
            } catch { /* user can pick provider/model or rely on default */ }
          }
          if (nextMode === "native") {
            const targetCwd = await validateWorkingDirectory(patch.cwd ?? existing.cwd ?? DEFAULT_BOT_CWD, root);
            if (patch.cwd !== undefined) patch.cwd = targetCwd;
            if (patch.agentConfig) {
              await resolvePetConfig(paseo.providers as ProviderCatalog, targetCwd, patch.agentConfig);
            }
          }
          const bot = await store.update(input.id, patch);
          notify();
          return { pet: { ...bot, resolvedAgentId: bot.mode === "native" ? (bot.agentId ?? null) : null } };
        }
        case "delete": {
          const bot = await store.get(input.id);
          if (bot.mode === "native") {
            await archiveNativeBotResources(paseo, bot, options?.workspaceMode);
          }
          // Discord-linked bots remain shortcut-only: NEVER archive or mutate channel workspaces/agents.
          await store.remove(input.id);
          notify();
          return {};
        }
        case "reorder": {
          const { changed } = await store.reorder(input.ids);
          if (changed) notify();
          return { pets: await listBotsCoalesced(paseo, store) };
        }
        case "open":
          return await openBot(paseo, input.id);
        case "newSession":
          return await newSession(paseo, input);
        case "reloadIdleBots":
          return await rollover.reloadIdleBots(paseo, { slugs: input.slugs });
        case "agent-options": {
          const cwd = await validateWorkingDirectory(input.cwd ?? DEFAULT_BOT_CWD, root);
          return {
            agentOptions: await listPetAgentOptions(paseo.providers as ProviderCatalog, cwd, input.config),
          };
        }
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
        case "unread": {
          const { item, unread, changed } = await inbox.markUnread(input.id);
          if (changed) notifyBriefings();
          return { item, unread };
        }
        case "delete": {
          const { item, unread, changed } = await inbox.remove(input.id);
          if (changed) notifyBriefings();
          return { ...(item ? { item } : {}), unread };
        }
        case "restore": {
          const { item, unread, changed } = await inbox.restore(input.id);
          if (changed) notifyBriefings();
          return { item, unread };
        }
        case "purge": {
          const { unread, changed } = await inbox.purge(input.id);
          if (changed) notifyBriefings();
          return { unread };
        }
        case "emptyTrash": {
          const { removed, unread, changed } = await inbox.emptyTrash();
          if (changed) notifyBriefings();
          return { removed, unread };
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
        case "delete": {
          const result = await todoStore.remove(input.id);
          notifyTodos();
          return result;
        }
        case "clearDone": {
          const result = await todoStore.clearDone();
          if (result.removed > 0) notifyTodos();
          return result;
        }
        case "restore": {
          const result = await todoStore.restore(input.items);
          if (result.restored > 0) notifyTodos();
          return result;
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
      // Best effort: resolve matching native bot first, then fall back to Discord channel main chat.
      try {
        const [bots, workspaces, agents] = await Promise.all([
          storeReady.then((s) => s.list()).catch(() => [] as StoredBot[]),
          listActiveWorkspaces(paseo),
          listActiveAgents(paseo),
        ]);
        const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
        const nativeBot = matchNativeBot(input.channel, bots);
        if (nativeBot?.agentId) {
          const active = await resolveActiveAgentById(paseo, nativeBot.agentId, agentsById);
          if (active) {
            message.open = { type: "agent", agentId: active.id };
            openedAgent = true;
          }
        }
        if (!openedAgent) {
          const { agent } = findChannelMainAgent(input.channel, workspaces, agents);
          message.open = { type: "agent", agentId: agent.id };
          openedAgent = true;
        }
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

  async function handleAgentOpenBefore(request: PluginSessionOpenRequest) {
    const store = await storeReady;
    return applyNativeBotMemoryOnOpen(request, {
      botsFile: store.paths.file,
      memoryDir: store.paths.memoryDir,
      handoffsDir: store.paths.handoffsDir,
    });
  }

  async function handleAgentTurnAfter(
    event: PluginHookEvents["agent.turn.after"],
    paseo: Paseo,
    notifications?: PluginNotifications,
  ) {
    try {
      const agent = event?.agent as (PluginHookEvents["agent.turn.after"]["agent"] & {
        internal?: boolean;
        parentAgentId?: string | null;
        labels?: Record<string, unknown>;
      }) | undefined;
      const labels = agent?.labels ?? {};
      const turnId = event?.turnId ?? "";
      if (notifications && event?.outcome?.kind === "completed" && agent?.id && !agent.background &&
          !agent.internal && !agent.parentAgentId && !labels["paseo.parent-agent-id"] &&
          !labels["nexus-job"] && !labels["paseo.schedule-id"] &&
          !String(turnId).startsWith("system:rollover:")) {
        const store = await storeReady;
        const bot = await store.findByAgentId(agent.id);
        if (bot?.mode === "native") {
          const ref = paseo.agents.ref(agent.id);
          const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
          const entries = (page?.entries ?? []) as Array<{ turnId?: string; item?: { type?: string; text?: string; messageId?: string; clientMessageId?: string } }>;
          const last = entries.filter((entry) => entry.turnId === turnId && entry.item?.type === "assistant_message")
            .filter((entry) => !String(entry.item?.messageId ?? entry.item?.clientMessageId ?? "").startsWith("system:rollover:"))
            .at(-1);
          await notifications.send({
            title: bot.name,
            body: nativeTurnPushBody(last?.item?.text),
            open: { type: "agent", agentId: agent.id },
          });
        }
      }
    } catch (error) {
      console.error("Bots turn notification:", error instanceof Error ? error.message : error);
    }
    return rollover.handleAgentTurnAfter(event, paseo);
  }

  return {
    handleRpc,
    handleReloadIdleBots,
    handleBriefings,
    handleTodos,
    handleNotify,
    handleAgentOpenBefore,
    handleAgentTurnAfter,
    rolloverState: rollover._state,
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
      rollover.dispose();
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
  const service = createPetService(dataPath, {
    botsDir: resolveBotsDir(),
    legacyPetsFile: join(root, "pets.json"),
  });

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

  // Only native bot agents receive memory injection and rollover monitoring.
  const removeOpenHook = server.addHook("agent.open.before", ({ request }) => service.handleAgentOpenBefore(request));
  const removeTurnAfterHook = server.addHook("agent.turn.after", (event, { paseo }) => service.handleAgentTurnAfter(event, paseo, server.notifications));

  return () => {
    removeOpenHook();
    removeTurnAfterHook();
    service.dispose();
  };
}
