import { createSpaces, SPACE_REFRESH_METADATA_KEY, SPACE_REFRESH_TICKET_KEY } from "./server/spaces.ts";
import { buildPrimaryUsageSpace, buildBotUsageSpace, buildBriefingsSpace, buildProviderUsageSpace, buildTodosSpace } from "./server/space-sources.ts";
import { spacesRpc } from "./shared/spaces.ts";
import { createCardTool } from "./server/cards.ts";
import { decisionsRpc } from "./shared/decisions.ts";
import { createDecisionStore, createDecisionTool } from "./server/decisions.ts";
import { botSchedulesRpc, scheduleChanges } from "./shared/schedules.ts";
import { createScheduleStore, createScheduleTools } from "./server/schedules.ts";
import { watchFile, unwatchFile } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PluginHookEvents,
  PluginNotifications,
  PluginNotificationSendInput,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { listBotAgentOptions, resolveBotConfig, type ProviderCatalog } from "./server/agent-config.ts";
import { captureBrowserSnapshot, startBrowserLiveView } from "./server/browser.ts";
import { createInboxStore } from "./server/inbox.ts";
import { handleAgentOpenBefore as applyNativeBotMemoryOnOpen } from "./server/memory.ts";
import { createBotMemoryTool, createBotMemoryWatch } from "./server/bot-memory.ts";
import {
  archiveNativeBotResources,
  createSpaceRefreshAgent,
  validateWorkingDirectory,
  type NativeWorkspaceMode,
} from "./server/native-bots.ts";
import { createPhotoPreviewStore } from "./server/photo-previews.ts";
import { photoBelongs, type ScopedTimelineEntry } from "./server/photo-scope.ts";
import { createFeedPostTool } from "./server/feed-posts.ts";
import { withLocalPaseo } from "./server/rollover-startup.ts";
import { COMPACT_MESSAGE_PREFIX, createRolloverController, type RolloverControllerOptions } from "./server/rollover.ts";
import { createWorkerOwnershipStore } from "./server/worker-ownership.ts";
import { createChatController, createChatStore } from "./server/chats.ts";
import { createBotStore, createSerialQueue, writeJsonAtomic, resolveBotsDir, type BotLockOptions, type StoredBot } from "./server/store.ts";
import { createTodoStore, resolveTodoFilePath, type TodoLockOptions } from "./server/todos.ts";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "./shared/briefings.ts";
import { browserLiveViewRpc, browserSnapshotRpc } from "./shared/browser.ts";
import {
  DEFAULT_BOT_CWD,
  BOT_ID_METADATA_KEY,
  normalizeBotTarget,
  nativeTurnPushBody,
  notifyRpc,
  botChanges,
  botRpc,
  workerOutcomesRpc,
  botWorkersRpc,
  type BotWorkerOwnership,
  sendToBotRpc,
  botQueueRpc,
  photoOriginalRpc,
  photoPreviewsRpc,
  type SendToBotInput,
  pushBody,
  type Bot,
} from "./shared/bots.ts";
import { todoChanges, todosRpc } from "./shared/todos.ts";
import { refreshUsage, readUsageHistory, resolveUsageFilePath } from "./server/usage.ts";
import { usageRpc } from "./shared/usage.ts";
import { coreFilesRpc } from "./shared/core-files.ts";
import { coreFileKinds, coreFilePaths, readCoreFile, type CoreFileKind } from "./server/core-files.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];
type ListedAgent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

const readableErrors = new Set([
  "AGENT_UNAVAILABLE",
  "BOT_NOT_FOUND",
  "CHAT_NOT_FOUND",
  "CHAT_ID_IN_USE",
  "CHAT_AGENT_UNAVAILABLE",
  "CHAT_AGENT_CONFLICT",
  "CHAT_ARCHIVED",
  "DECISION_NOT_FOUND",
  "DECISION_CLOSED",
  "DECISION_PENDING",
  "DECISION_CHANGED",
  "DECISION_MESSAGE_ID_IN_USE",
  "SCHEDULE_NOT_FOUND",
  "SCHEDULE_INVALID_DATE",
  "SCHEDULE_DELIVERY_PENDING",
  "SCHEDULE_DELIVERY_UNCONFIRMED",
  "SCHEDULE_ID_IN_USE",
  "SCHEDULE_MESSAGE_ID_IN_USE",
  "BOT_DELIVERY_UNCONFIRMED",
  "QUEUE_UNAVAILABLE",
  "QUEUE_EDIT_FAILED",
  "QUEUE_EDIT_UNCONFIRMED",
  "QUEUE_EDIT_RESTORE_FAILED",
  "EMPTY_MESSAGE",
  "BOT_LOCK_TIMEOUT",
  "BRIEFING_NOT_FOUND",
  "INVALID_WORKING_DIRECTORY",
  "BOT_AGENT_UNAVAILABLE",
  "BOT_PROVIDER_UNAVAILABLE",
  "BOT_MODEL_UNAVAILABLE",
  "BOT_THINKING_UNAVAILABLE",
  "BOT_MODE_UNAVAILABLE",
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

async function listKnownAgents(paseo: Paseo, includeArchived: boolean): Promise<ListedAgent[]> {
  const found: ListedAgent[] = [];
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({
      includeBackground: true,
      ...(includeArchived ? { includeArchived: true } : {}),
      page: { limit: 100, cursor },
    });
    for (const { agent } of page.entries) {
      const extra = agent as ListedAgent & { internal?: boolean };
      if (!agent.background && !extra.internal) found.push(agent);
    }
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
  return found;
}

function readParentAgentId(agent: { parentAgentId?: string | null; labels?: Record<string, unknown> } | undefined): string | null {
  if (!agent) return null;
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) return agent.parentAgentId.trim();
  const label = agent.labels?.["paseo.parent-agent-id"];
  return typeof label === "string" && label.trim() ? label.trim() : null;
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

export type BotServiceOptions = {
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
  photoUploadsDir?: string;
  photoAttachmentsDir?: string;
};

export function createBotService(dataPath: Promise<string>, options?: BotServiceOptions) {
  const photoPreviews = createPhotoPreviewStore(dataPath, dataPath.then((path) => options?.photoUploadsDir ?? join(path, "uploads")), options?.photoAttachmentsDir);
  const storeReady = dataPath.then((path) => {
    const botsDir = options?.botsDir ?? path;
    const legacyFile = options?.legacyPetsFile !== undefined ? options.legacyPetsFile : join(path, "pets.json");
    return createBotStore(botsDir, { legacyFile, lock: options?.botLock });
  });
  const inboxReady = dataPath.then((path) => createInboxStore(path, options));
  const todoStore = createTodoStore(options?.todoFile ?? resolveTodoFilePath(), {
    now: options?.now,
    lock: options?.todoLock,
  });
  const listeners = new Set<() => Promise<void>>();
  let stopBotWatch: (() => void) | undefined;
  const briefingListeners = new Set<() => Promise<void>>();
  const todoListeners = new Set<() => Promise<void>>();
  const scheduleListeners = new Set<() => Promise<void>>();
  let stopTodoWatch: (() => void) | null = null;
  let selfServerId: Promise<string> | undefined;
  const now = options?.now ?? Date.now;
  const decisions = createDecisionStore(dataPath, now);
  const schedules = createScheduleStore(dataPath, now, { onChange: () => notifySchedules() });
  const spaces = createSpaces(dataPath, now, async (source, title) => {
    if (source === "todos") return buildTodosSpace(title, (await todoStore.list()).todos);
    if (source === "briefings") return buildBriefingsSpace(title, (await (await inboxReady).list()).items);
    const usage = await readUsageHistory(resolveUsageFilePath());
    if (source === "primary_usage") return buildPrimaryUsageSpace(title, usage.providers);
    if (source === "usage" || source === "bot_usage") return buildBotUsageSpace(title, usage.providers);
    return buildProviderUsageSpace(title, usage.providers.find((p) => p.sourceId === source));
  }, async () => new Set((await (await storeReady).list()).map(bot => bot.id)));
  const workerOwnership = createWorkerOwnershipStore(dataPath);
  const chatStore = createChatStore(dataPath);
  const workerOutcomePath = dataPath.then((path) => join(path, "worker-outcomes.json"));
  const serializeOutcomes = createSerialQueue();
  type WorkerOutcome = PluginHookEvents["agent.turn.after"]["outcome"]["kind"];

  async function workerOutcomes(): Promise<Record<string, WorkerOutcome>> {
    try { return JSON.parse(await readFile(await workerOutcomePath, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return {};
    }
  }

  function recordWorkerOutcome(id: string, kind: WorkerOutcome) {
    return serializeOutcomes(async () => {
      const entries = Object.entries(await workerOutcomes()).filter(([key]) => key !== id);
      entries.push([id, kind]);
      await writeJsonAtomic(await workerOutcomePath, Object.fromEntries(entries.slice(-1_000)));
    });
  }
  const cardTool = createCardTool();
  const feedPostTool = createFeedPostTool({
    bot: async (id) => (await storeReady).get(id).catch(() => undefined),
    append: async (input) => (await inboxReady).append(input),
    changed: () => notifyBriefings(),
  });
  const memoryDir = async () => (await storeReady).paths.memoryDir;
  async function findBotForAgent(agent: { id: string; metadata?: Record<string, unknown> }) {
    const store = await storeReady;
    const metaId = agent.metadata?.[BOT_ID_METADATA_KEY];
    if (typeof metaId === "string") {
      const bot = await store.get(metaId).catch(() => undefined);
      if (bot) return bot;
    }
    const bound = await store.findByAgentId(agent.id);
    if (bound) return bound;
    const chat = await chatStore.findByAgentId(agent.id);
    return chat ? await store.get(chat.botId).catch(() => undefined) : undefined;
  }
  const botMemoryTool = createBotMemoryTool({ memoryDir, findBot: findBotForAgent });
  const checkBotMemory = createBotMemoryWatch({ memoryDir });
  const decisionTool = createDecisionTool(decisions, async (id) => (await storeReady).get(id), errorCode);
  // Several clients (sidebar on each device, screens) ask for the list at once after a change
  // event; share one resolution per burst instead of walking Paseo's agents once per caller.
  let listInFlight: Promise<Bot[]> | null = null;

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

  function notifySchedules() {
    for (const listener of scheduleListeners) void listener().catch(() => undefined);
  }

  function currentHostId(paseo: Paseo): Promise<string> {
    return selfServerId ??= paseo.hosts.list().then((dir) => dir.self.serverId)
      .catch((error) => { selfServerId = undefined; throw error; });
  }

  const rollover = createRolloverController({
    rememberPhotos: photoPreviews.remember,
    storeReady,
    dataPath,
    workerOwnership,
    currentHostId,
    notify,
    readyChatOwner: async (agentId) => {
      const chat = await chatStore.findByAgentId(agentId);
      return chat?.state === "ready" && chat.archivedAt === null ? chat.botId : undefined;
    },
    isChatAgent: async (agentId) => Boolean(await chatStore.findByAgentId(agentId)),
    options: {
      now: options?.now,
      workspaceMode: options?.workspaceMode,
      ...options?.rollover,
    },
  });

  const chats = createChatController({
    chats: chatStore,
    getBot: async (id) => (await storeReady).get(id),
    dataPath,
    currentHostId,
    notify,
    now,
    workspaceMode: options?.workspaceMode,
  });

  /** The bot that owns a canonical or personal chat agent, or a worker recorded under one. */
  async function ownerBotIdForAgent(agentId: string): Promise<string | undefined> {
    const store = await storeReady;
    return (await store.findByAgentId(agentId))?.id
      ?? (await chatStore.findByAgentId(agentId))?.botId
      ?? (await workerOwnership.get(agentId))?.botId;
  }

  function errorCode(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    if (readableErrors.has(code)) return code;
    console.error("Bots:", error instanceof Error ? error.message : error);
    return "OPERATION_FAILED";
  }

  const scheduleTools = createScheduleTools(
    schedules,
    async (id) => (await storeReady).get(id),
    (paseo, id, messageId, text) => rollover.sendToBot(paseo, { id, messageId, text }),
    errorCode,
  );

  // A change (notify) drops the shared promise so callers after a write never get pre-write data.
  function listBotsCoalesced(paseo: Paseo, store: Awaited<typeof storeReady>): Promise<Bot[]> {
    if (listInFlight) return listInFlight;
    const pending: Promise<Bot[]> = (async () => resolveBotList(paseo, await store.list()))()
      .finally(() => { if (listInFlight === pending) listInFlight = null; });
    listInFlight = pending;
    return pending;
  }

  async function resolveBotList(paseo: Paseo, bots: StoredBot[]): Promise<Bot[]> {
    if (!bots.length) return [];
    let agents: ListedAgent[];
    try {
      agents = await listActiveAgents(paseo);
    } catch {
      return bots.map((bot) => ({ ...bot, resolvedAgentId: null }));
    }
    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    return Promise.all(bots.map(async (bot) => {
      const active = bot.agentId ? await resolveActiveAgentById(paseo, bot.agentId, agentsById) : null;
      return { ...bot, resolvedAgentId: active?.id ?? null };
    }));
  }

  async function openBot(paseo: Paseo, id: string) {
    const result = await rollover.openBot(paseo, id, options?.workspaceMode);
    const { hostId } = result;
    return {
      agent: { kind: "agent" as const, id: result.agentId, hostId, key: JSON.stringify([hostId, result.agentId]) },
      bot: { ...result.bot, resolvedAgentId: result.agentId },
    };
  }

  async function rollOverBot(paseo: Paseo, input: { id?: string; agentId?: string }) {
    const store = await storeReady;
    let bot: StoredBot | undefined;
    if (input.id) {
      bot = await store.get(input.id);
    } else if (input.agentId) {
      bot = await store.findByAgentId(input.agentId);
    } else {
      throw new Error("BOT_NOT_FOUND");
    }

    if (!bot) throw new Error("BOT_NOT_FOUND");
    const hostId = await currentHostId(paseo);

    const rolled = await rollover.manualRollover(paseo, bot.id);
    return {
      agent: { kind: "agent" as const, id: rolled.agentId, hostId, key: JSON.stringify([hostId, rolled.agentId]) },
      bot: { ...rolled.bot, resolvedAgentId: rolled.agentId },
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

  async function handleRpc(input: typeof botRpc.input._output, paseo: Paseo) {
    try {
      const store = await storeReady;
      const root = await dataPath;
      switch (input.op) {
        case "list":
          return { bots: await listBotsCoalesced(paseo, store) };
        case "create": {
          const cwd = await validateWorkingDirectory(input.profile.cwd ?? DEFAULT_BOT_CWD, root);
          if (input.profile.agentConfig) {
            await resolveBotConfig(paseo.providers as ProviderCatalog, cwd, input.profile.agentConfig);
          }
          const bot = await store.create({ ...input.profile, cwd }, input.look);
          notify();
          return { bot: { ...bot, resolvedAgentId: null } };
        }
        case "update": {
          const existing = await store.get(input.id);
          const patch = { ...input.profile };
          const cwd = await validateWorkingDirectory(patch.cwd ?? existing.cwd, root);
          if (patch.cwd !== undefined) patch.cwd = cwd;
          if (patch.agentConfig) {
            await resolveBotConfig(paseo.providers as ProviderCatalog, cwd, patch.agentConfig);
          }
          const bot = await store.update(input.id, patch);
          notify();
          return { bot: { ...bot, resolvedAgentId: bot.agentId ?? null } };
        }
        case "set-look": {
          const bot = await store.setLook(input.id, input.look);
          notify();
          return { bot: { ...bot, resolvedAgentId: bot.agentId ?? null } };
        }
        case "delete":
          return await chats.serializeForBot(input.id, async () => {
            const bot = await store.get(input.id);
            await chats.archiveForBot(paseo, bot);
            await archiveNativeBotResources(paseo, bot, options?.workspaceMode);
            await store.remove(input.id);
            notify();
            return {};
          });
        case "reorder": {
          const { changed } = await store.reorder(input.ids);
          if (changed) notify();
          return { bots: await listBotsCoalesced(paseo, store) };
        }
        case "open":
          return await openBot(paseo, input.id);
        case "listChats":
          return { chats: await chats.listChats(input.id) };
        case "createChat":
          return await chats.createChat(paseo, input.id, input.chatId, input.title);
        case "openChat":
          return await chats.openChat(paseo, input.id, input.chatId);
        case "newSession":
          return await rollOverBot(paseo, input);
        case "reloadIdleBots":
          return await rollover.reloadIdleBots(paseo, { slugs: input.slugs });
        case "agent-options": {
          const cwd = await validateWorkingDirectory(input.cwd ?? DEFAULT_BOT_CWD, root);
          return {
            agentOptions: await listBotAgentOptions(paseo.providers as ProviderCatalog, cwd, input.config),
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
          const { todo, urgentCount, changed } = await todoStore.restoreFromTrash(input.id);
          if (changed) notifyTodos();
          return { todo, urgentCount, restored: changed ? 1 : 0 };
        }
        case "trash": {
          const { todo, urgentCount, changed } = await todoStore.trash(input.id);
          if (changed) notifyTodos();
          return { todo, urgentCount };
        }
        case "delete":
        case "purge": {
          const result = await todoStore.purge(input.id, input.op === "delete");
          if (result.removed > 0) notifyTodos();
          return result;
        }
        case "emptyTrash":
        case "clearDone": {
          const result = await todoStore.emptyTrash(input.op === "clearDone");
          if (result.removed > 0) notifyTodos();
          return result;
        }
        case "restore": {
          if (input.id) {
            const { todo, urgentCount, changed } = await todoStore.restoreFromTrash(input.id);
            if (changed) notifyTodos();
            return { todo, urgentCount, restored: changed ? 1 : 0 };
          }
          const result = await todoStore.restore(input.items ?? []);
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
        author: input.author,
      });
      itemId = item.id;
      notifyBriefings();
    } catch (error) {
      console.error("Bots inbox:", error instanceof Error ? error.message : error);
    }

    const message: PluginNotificationSendInput = { title: input.title.trim(), body: pushBody(input.body) };
    if (input.key) message.key = input.key;
    const target = normalizeBotTarget(input.channel);
    if (target) {
      try {
        const store = await storeReady;
        const bots = await store.list();
        const bot = bots.find((bot) => bot.slug === target || normalizeBotTarget(bot.name) === target);
        const active = bot?.agentId ? await resolveActiveAgentById(paseo, bot.agentId) : null;
        if (active) message.open = { type: "agent", agentId: active.id };
      } catch { /* fall back to briefings screen */ }
    }
    if (!message.open && itemId) {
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

  async function sendSpaceRefresh(
    paseo: Paseo,
    id: string,
    ticket: string,
    prompt: string,
    meta?: { spaceId: string; title: string },
  ) {
    const store = await storeReady;
    const bot = await store.get(id);
    const spaceId = meta?.spaceId ?? "";
    await createSpaceRefreshAgent(paseo, bot, {
      dataRoot: await dataPath,
      spaceId,
      ticket,
      title: meta?.title ? `Refresh ${meta.title}` : "Refresh Today space",
      prompt,
      metadata: {
        [SPACE_REFRESH_METADATA_KEY]: spaceId,
        [SPACE_REFRESH_TICKET_KEY]: ticket,
      },
      workspaceMode: options?.workspaceMode,
    });
  }

  async function handleAgentOpenBefore(request: PluginSessionOpenRequest) {
    const botId = request.metadata[BOT_ID_METADATA_KEY];
    if (request.background && request.purpose === "interactive" && typeof botId === "string" &&
        typeof request.metadata[SPACE_REFRESH_METADATA_KEY] === "string") {
      return {
        ...request,
        appendSystemPrompt: [
          ...(request.appendSystemPrompt ?? []),
          "You are running a quiet background refresh for an approved Today space. Call bighelp_refresh_space once with validated card data (and optional detail) and do not send chat replies to the user.",
        ],
        tools: [...request.tools, spaces.refreshTool],
      };
    }
    const store = await storeReady;
    const parentId = typeof request.labels?.["paseo.parent-agent-id"] === "string"
      ? request.labels["paseo.parent-agent-id"].trim()
      : "";
    if (request.agentId && parentId && typeof botId !== "string" &&
        typeof request.metadata?.[SPACE_REFRESH_METADATA_KEY] !== "string") {
      const ownerBotId = await ownerBotIdForAgent(parentId);
      if (ownerBotId) {
        await workerOwnership.record({
          workerId: request.agentId,
          botId: ownerBotId,
          originParentAgentId: parentId,
          detachedAt: null,
          now: now(),
        }).catch(() => undefined);
        // Launch overrides only for interactive Nexus workers. Preserve chat defaults.
        if (request.provider === "claude" && request.purpose === "interactive") {
          return {
            ...request,
            env: { ...request.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "512000" },
          };
        }
        if (request.provider === "codex" && request.purpose === "interactive" && !request.wrap) {
          // Some Codex models default to 272K. Leave headroom above the threshold.
          // Paseo supplies the executable and arguments as distinct positional values.
          return {
            ...request,
            wrap: [
              "/bin/sh", "-c",
              'exec "$@" -c model_context_window=640000 -c model_auto_compact_token_limit=512000',
              "nexus-codex-worker",
            ] as const,
          };
        }
      }
    }
    const opened = await applyNativeBotMemoryOnOpen(request, {
      botsFile: store.paths.file,
      memoryDir: store.paths.memoryDir,
      handoffsDir: store.paths.handoffsDir,
    });
    if (!opened) return;
    const tools = [...opened.tools, rollover.sendToBotTool, botMemoryTool];
    if (typeof botId !== "string") return { ...opened, tools };
    return { ...opened, tools: [...tools, {
      ...decisionTool,
      description: `${decisionTool.description} Your botId is ${botId}.`,
    }, cardTool, feedPostTool, ...spaces.tools, ...scheduleTools] };
  }

  async function handleStaleBotTurn(event: PluginHookEvents["agent.turn.before"], paseo: Paseo) {
    try {
      await rollover.handleStaleBotTurn(event, paseo);
    } catch (error) {
      console.error("Bots stale session:", error instanceof Error ? error.message : error);
    }
  }

  async function handleAgentTurnAfter(
    event: PluginHookEvents["agent.turn.after"],
    paseo: Paseo,
    notifications?: PluginNotifications,
  ) {
    if (event?.turnId?.startsWith("acp:" + COMPACT_MESSAGE_PREFIX)) return;
    await handleStaleBotTurn(event, paseo);
    try {
      const agent = event?.agent as (PluginHookEvents["agent.turn.after"]["agent"] & {
        internal?: boolean;
        parentAgentId?: string | null;
        labels?: Record<string, unknown>;
      }) | undefined;
      const labels = agent?.labels ?? {};
      const turnId = event?.turnId ?? "";
      const refreshBotId = agent?.metadata?.[BOT_ID_METADATA_KEY];
      const refreshSpaceId = agent?.metadata?.[SPACE_REFRESH_METADATA_KEY];
      const refreshTicket = agent?.metadata?.[SPACE_REFRESH_TICKET_KEY];
      if (agent?.background && typeof refreshBotId === "string" &&
          typeof refreshSpaceId === "string" && typeof refreshTicket === "string") {
        await spaces.markFailedIfPending(refreshBotId, refreshSpaceId, refreshTicket);
        return;
      }
      const turnParentId = readParentAgentId(agent);
      if (agent?.id && turnParentId && typeof refreshBotId !== "string" && typeof refreshSpaceId !== "string") {
        const ownerBotId = await ownerBotIdForAgent(turnParentId);
        if (ownerBotId) {
          await workerOwnership.record({
            workerId: agent.id,
            botId: ownerBotId,
            originParentAgentId: turnParentId,
            detachedAt: null,
            now: now(),
          }).catch(() => undefined);
        }
      }
      if (agent?.id && event.outcome) {
        const isOwnedWorker = Boolean(turnParentId) || Boolean(await workerOwnership.get(agent.id));
        if (isOwnedWorker && typeof refreshBotId !== "string") {
          await recordWorkerOutcome(agent.id, event.outcome.kind);
        }
      }
      if (notifications && event?.outcome?.kind === "completed" && agent?.id && !agent.background &&
          !agent.internal && !agent.parentAgentId && !labels["paseo.parent-agent-id"] &&
          !labels["nexus-job"] && !labels["paseo.schedule-id"] &&
          !String(turnId).startsWith("system:rollover:")) {
        const store = await storeReady;
        let bot = await store.findByAgentId(agent.id);
        if (!bot) {
          const chat = await chatStore.findByAgentId(agent.id);
          if (chat?.state === "ready" && chat.archivedAt === null) {
            await chats.touch(agent.id).catch(() => undefined);
            bot = await store.get(chat.botId).catch(() => undefined);
          }
        }
        if (bot) {
          const ref = paseo.agents.ref(agent.id);
          const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
          const entries = (page?.entries ?? []) as Array<{ turnId?: string; item?: { type?: string; text?: string; messageId?: string; clientMessageId?: string } }>;
          if (entries.some(({ turnId: id, item }) => id === turnId && item?.type === "user_message" &&
              (item.clientMessageId?.startsWith(COMPACT_MESSAGE_PREFIX) || item.messageId?.startsWith(COMPACT_MESSAGE_PREFIX)))) return;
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
    try {
      const agent = event?.agent as { id?: string; background?: boolean; parentAgentId?: string | null; metadata?: Record<string, unknown> } | undefined;
      if (event?.outcome?.kind === "completed" && agent?.id && !agent.background && !agent.parentAgentId) {
        const bot = await findBotForAgent({ id: agent.id, metadata: agent.metadata });
        if (bot) {
          await checkBotMemory(bot, (target, messageId, text) =>
            rollover.sendToBotDetailed(paseo, { id: target.id, messageId, text, activeTurnBehavior: "queue" }));
        }
      }
    } catch (error) {
      console.error("Bots memory check:", error instanceof Error ? error.message : error);
    }
    await rollover.handleAgentTurnAfter(event, paseo);
    await rollover.compactGeminiAfterTurn(event, paseo).catch(error => {
      console.error("Gemini auto-compact:", error instanceof Error ? error.message : error);
    });
  }

  return {
    handleRpc,
    async workerOutcomes(ids: string[]) {
      const outcomes = await workerOutcomes();
      return { outcomes: Object.fromEntries(ids.filter((id) => Object.hasOwn(outcomes, id)).map((id) => [id, outcomes[id]])) };
    },
    async handleBotWorkers(input: typeof botWorkersRpc.input._output, paseo: Paseo) {
      try {
        const store = await storeReady;
        const bots = await store.list();
        if (input.botId && !bots.some((bot) => bot.id === input.botId)) {
          throw new Error("BOT_NOT_FOUND");
        }
        const botByCurrentAgent = new Map<string, string>();
        for (const bot of bots) {
          if (bot.agentId) botByCurrentAgent.set(bot.agentId, bot.id);
        }
        for (const chat of await chatStore.list()) {
          if (chat.state === "ready" && bots.some((bot) => bot.id === chat.botId)) botByCurrentAgent.set(chat.agentId, chat.botId);
        }
        const includeArchived = Boolean(input.includeArchived);
        const listed = await listKnownAgents(paseo, true);
        const listedById = new Map(listed.map((agent) => [agent.id, agent]));
        const isMainOrSpaceAgent = (agent: ListedAgent | undefined) =>
          Boolean(agent?.metadata?.[BOT_ID_METADATA_KEY] || agent?.metadata?.[SPACE_REFRESH_METADATA_KEY]);

        const merged = new Map<string, BotWorkerOwnership>();
        for (const rec of await workerOwnership.list(input.botId)) {
          const live = listedById.get(rec.workerId);
          if (!live || isMainOrSpaceAgent(live)) continue;
          if (!includeArchived && live.archivedAt) continue;
          merged.set(rec.workerId, {
            workerId: rec.workerId,
            botId: rec.botId,
            originParentAgentId: rec.originParentAgentId,
            detachedAt: rec.detachedAt,
            updatedAt: Math.max(rec.updatedAt, Date.parse(live.updatedAt) || 0),
          });
        }
        for (const pending of await rollover.listPendingChildHandovers()) {
          if (input.botId && pending.botId !== input.botId) continue;
          if (merged.has(pending.workerId)) continue;
          const live = listedById.get(pending.workerId);
          if (!live || isMainOrSpaceAgent(live)) continue;
          if (!includeArchived && live.archivedAt) continue;
          merged.set(pending.workerId, {
            ...pending,
            updatedAt: Math.max(pending.updatedAt, Date.parse(live.updatedAt) || 0),
          });
        }

        // Also resolve any live Paseo native parent chains (including nested descendants).
        const allPersisted = await workerOwnership.list();
        const ownerByWorkerId = new Map<string, string>(allPersisted.map((rec) => [rec.workerId, rec.botId]));
        for (const [workerId, rec] of merged) ownerByWorkerId.set(workerId, rec.botId);

        const resolveLiveBotId = (agent: ListedAgent): string | null => {
          let cursor = readParentAgentId(agent as ListedAgent & { parentAgentId?: string | null });
          const seen = new Set<string>([agent.id]);
          while (cursor && !seen.has(cursor)) {
            const directBot = botByCurrentAgent.get(cursor);
            if (directBot) return directBot;
            const ownedBot = ownerByWorkerId.get(cursor);
            if (ownedBot) return ownedBot;
            const ancestor = listedById.get(cursor);
            if (!ancestor) return null;
            const metaBot = ancestor.metadata?.[BOT_ID_METADATA_KEY];
            if (typeof metaBot === "string" && bots.some((b) => b.id === metaBot) && !ancestor.metadata?.[SPACE_REFRESH_METADATA_KEY]) {
              return metaBot;
            }
            seen.add(cursor);
            cursor = readParentAgentId(ancestor as ListedAgent & { parentAgentId?: string | null });
          }
          return null;
        };

        for (const agent of listed) {
          if (isMainOrSpaceAgent(agent)) continue;
          if (!includeArchived && agent.archivedAt) continue;
          if (merged.has(agent.id)) continue;
          const parentId = readParentAgentId(agent as ListedAgent & { parentAgentId?: string | null });
          if (!parentId) continue;
          const ownerBotId = resolveLiveBotId(agent);
          if (!ownerBotId) continue;
          if (input.botId && ownerBotId !== input.botId) continue;
          merged.set(agent.id, {
            workerId: agent.id,
            botId: ownerBotId,
            originParentAgentId: parentId,
            detachedAt: null,
            updatedAt: Date.parse(agent.updatedAt) || now(),
          });
        }

        const workers = [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        return { workers };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    hasDueSchedules: async () => await schedules.hasDue() || await spaces.hasDue(),
    async tickSchedules(paseo: Paseo) {
      const send = (id: string, messageId: string, text: string) => rollover.sendToBot(paseo, { id, messageId, text });
      await schedules.tick(send);
      await spaces.tick((id, ticket, text, meta) => sendSpaceRefresh(paseo, id, ticket, text, meta));
    },
    async handleSpaces(input: typeof spacesRpc.input._output, paseo: Paseo) {
      const ids = new Set((await (await storeReady).list()).map(bot => bot.id));
      const sendRefresh = (id: string, ticket: string, text: string, meta?: { spaceId: string; title: string }) =>
        sendSpaceRefresh(paseo, id, ticket, text, meta);
      if (input.op === "list") {
        const result = await spaces.rpc({ ...input, agentIds: input.agentIds.filter(id => ids.has(id)) }, sendRefresh);
        return { ...result, agents: Object.fromEntries(input.agentIds.map(id => [id, ids.has(id) ? "ok" : "profile_not_found"])) };
      }
      if (!ids.has(input.agentId)) return { error: "profile_not_found" };
      return spaces.rpc(input, sendRefresh);
    },
    async handleSchedules(input: typeof botSchedulesRpc.input._output, paseo: Paseo) {
      try {
        return await schedules.rpc(input, async (id) => (await storeReady).get(id),
          (id, messageId, text) => rollover.sendToBot(paseo, { id, messageId, text }));
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handleDecisions(input: typeof decisionsRpc.input._output, paseo: Paseo) {
      try {
        if (input.op === "list") return { cards: await decisions.list() };
        return { card: await decisions.respond(input,
          (id, messageId, text) => rollover.sendToBot(paseo, { id, messageId, text })) };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async sendToBot(input: SendToBotInput, paseo: Paseo) {
      try {
        const result = await rollover.sendToBotDetailed(paseo, input);
        return input.activeTurnBehavior !== undefined
          ? { accepted: true, ...result }
          : { accepted: true, agentId: result.agentId };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handleBotQueue(input: typeof botQueueRpc.input._output, paseo: Paseo) {
      try {
        switch (input.op) {
          case "list":
            return await rollover.listBotQueue(paseo, input.id);
          case "delete":
            return await rollover.deleteBotQueuedMessage(paseo, input.id, input.messageId);
          case "edit":
            return await rollover.editBotQueuedMessage(paseo, input.id, input.messageId, input.text, input.newMessageId);
          case "steer":
            return await rollover.steerBotQueuedMessage(paseo, input.id, input.messageId);
        }
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handlePhotoPreviews({ id, messageId, attachmentId, uploads, files }: typeof photoPreviewsRpc.input._output) {
      try {
        return { photos: await photoPreviews.read(id, messageId, attachmentId, uploads, files) };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handlePhotoOriginal({ id, messageId, workerId, upload, file }: typeof photoOriginalRpc.input._output,
                              paseo: Paseo) {
      try {
        const store = await storeReady;
        const belongs = await photoBelongs({
          bot: (botId) => store.get(botId).catch(() => undefined),
          workerOwner: async (worker) => (await workerOwnership.get(worker))?.botId,
          parentAgent: async (agentId) => {
            const ref = paseo.agents.ref?.(agentId);
            if (!ref || typeof ref.refresh !== "function") return null;
            return readParentAgentId((await ref.refresh().catch(() => null))?.agent ?? undefined);
          },
          timeline: async (agentId, limit) => {
            const ref = paseo.agents.ref?.(agentId);
            if (!ref?.timeline || typeof ref.timeline.refetch !== "function") return [];
            const page = await ref.timeline.refetch({ direction: "tail", limit });
            return (page?.entries ?? []) as readonly ScopedTimelineEntry[];
          },
          sentUpload: photoPreviews.sentUpload,
        }, { botId: id, messageId, workerId, upload, file });
        if (!belongs) return { error: "PHOTO_UNAVAILABLE" };
        const photo = await photoPreviews.original(upload, file);
        return photo ? { photo } : { error: "PHOTO_UNAVAILABLE" };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handleCoreFiles({ id, kind }: { id: string; kind?: CoreFileKind }) {
      try {
        const store = await storeReady;
        const bot = await store.get(id);
        const paths = coreFilePaths(store.paths.memoryDir, bot.slug);
        if (kind) return { file: await readCoreFile(paths[kind], true) };
        const files = await Promise.all(coreFileKinds.map(async (kind) => ({
          kind,
          exists: (await readCoreFile(paths[kind], false)) !== null,
        })));
        return { files };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    handleReloadIdleBots,
    handleBriefings,
    handleTodos,
    migrateTodos: () => todoStore.migrateLegacyDone(),
    handleNotify,
    async handleAgentArchiveAfter({ agent }: PluginHookEvents["agent.archive.after"]) {
      if (agent.metadata[BOT_ID_METADATA_KEY] && !agent.background && !agent.parentAgentId) notify();
    },
    handleAgentOpenBefore,
    handleStaleBotTurn,
    handleAgentTurnAfter,
    rolloverState: rollover._state,
    recoverRollover: rollover.recover,
    hasRolloverWork: rollover.hasRecoveryWork,
    subscribe(listener: () => Promise<void>) {
      listeners.add(listener);
      if (listeners.size === 1) {
        void dataPath.then((path) => {
          if (!listeners.size || stopBotWatch) return;
          const file = join(options?.botsDir ?? path, "bots.json");
          watchFile(file, { interval: 2_000, persistent: false }, notify);
          stopBotWatch = () => unwatchFile(file, notify);
        }).catch(() => undefined);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stopBotWatch?.();
          stopBotWatch = undefined;
        }
      };
    },
    subscribeBriefings(listener: () => Promise<void>) {
      briefingListeners.add(listener);
      return () => { briefingListeners.delete(listener); };
    },
    subscribeSchedules(listener: () => Promise<void>) {
      scheduleListeners.add(listener);
      return () => { scheduleListeners.delete(listener); };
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
      stopBotWatch?.();
      stopBotWatch = undefined;
      briefingListeners.clear();
      todoListeners.clear();
      scheduleListeners.clear();
      if (stopTodoWatch) {
        stopTodoWatch();
        stopTodoWatch = null;
      }
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const root = join(home, "plugin-data", "nexus-bots");
  const dataPath = mkdir(root, { recursive: true, mode: 0o700 }).then(() => realpath(root));
  const service = createBotService(dataPath, {
    botsDir: resolveBotsDir(),
    legacyPetsFile: join(root, "pets.json"),
    photoUploadsDir: join(home, "uploads"),
    photoAttachmentsDir: join(home, "paseo-attachments"),
  });

  // Completed to-dos used to stay in a Completed list; they now live in Trash.
  void service.migrateTodos().then(({ migrated, backup }) => {
    if (migrated > 0) console.log(`To-dos: moved ${migrated} completed to Trash (backup ${backup})`);
  }).catch((error) => {
    console.error("To-dos migration:", error instanceof Error ? error.message : error);
  });

  server.handle(browserLiveViewRpc, () => startBrowserLiveView());
  server.handle(browserSnapshotRpc, () => captureBrowserSnapshot());
  server.handle(workerOutcomesRpc, ({ ids }) => service.workerOutcomes(ids));
  server.handle(botWorkersRpc, (input, { paseo }) => service.handleBotWorkers(input, paseo));
  server.handle(botSchedulesRpc, (input, { paseo }) => service.handleSchedules(input, paseo));
  server.handle(spacesRpc, (input, { paseo }) => service.handleSpaces(input, paseo));
  server.handle(decisionsRpc, (input, { paseo }) => service.handleDecisions(input, paseo));
  server.handle(botRpc, (input, { paseo }) => service.handleRpc(input, paseo));
  server.handle(sendToBotRpc, (input, { paseo }) => service.sendToBot(input, paseo));
  server.handle(botQueueRpc, (input, { paseo }) => service.handleBotQueue(input, paseo));
  server.handle(photoPreviewsRpc, (input) => service.handlePhotoPreviews(input));
  server.handle(photoOriginalRpc, (input, { paseo }) => service.handlePhotoOriginal(input, paseo));
  server.handle(coreFilesRpc, (input) => service.handleCoreFiles(input));
  server.handle(briefingsRpc, (input) => service.handleBriefings(input));
  server.handle(todosRpc, (input) => service.handleTodos(input));
  const usageFile = resolveUsageFilePath();
  server.handle(usageRpc, ({ refresh }) => refresh ? refreshUsage(usageFile) : readUsageHistory(usageFile));
  server.handle(notifyRpc, (input, { paseo }) => service.handleNotify(input, paseo, server.notifications));
  server.handle(botChanges, (_, { push, signal }) => {
    const publish = () => push({ changed: true });
    const unsubscribe = service.subscribe(publish);
    signal.addEventListener("abort", unsubscribe, { once: true });
    void publish().catch(() => undefined);
  });
  server.handle(briefingChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeBriefings(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(todoChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeTodos(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(scheduleChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeSchedules(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  // Only native bot agents receive memory injection and rollover monitoring.
  const removeArchiveHook = server.addHook("agent.archive.after", service.handleAgentArchiveAfter);
  const removeOpenHook = server.addHook("agent.open.before", ({ request }) => service.handleAgentOpenBefore(request));
  const removeTurnBeforeHook = server.addHook("agent.turn.before", (event, { paseo }) => service.handleStaleBotTurn(event, paseo));
  const removeTurnAfterHook = server.addHook("agent.turn.after", (event, { paseo }) => service.handleAgentTurnAfter(event, paseo, server.notifications));

  let stopped = false;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  async function recoverRollover() {
    try {
      const pending = await service.hasRolloverWork();
      if (recoveryTimer === undefined) console.log("Bots rollover state loaded");
      if (pending && !stopped) {
        await withLocalPaseo(home, (paseo) => service.recoverRollover(paseo));
      }
    } catch (error) {
      console.error("Bots rollover recovery:", error instanceof Error ? error.message : error);
    } finally {
      if (!stopped) {
        recoveryTimer = setTimeout(() => { recoveryRun = recoverRollover(); }, 60_000);
        recoveryTimer.unref();
      }
    }
  }
  let recoveryRun = recoverRollover();
  let scheduleTimer: ReturnType<typeof setTimeout> | undefined;
  async function runSchedules() {
    try {
      if (await service.hasDueSchedules() && !stopped) {
        await withLocalPaseo(home, (paseo) => service.tickSchedules(paseo));
      }
    } catch (error) {
      console.error("Bot schedules:", error instanceof Error ? error.message : error);
    } finally {
      if (!stopped) {
        scheduleTimer = setTimeout(() => { scheduleRun = runSchedules(); }, 15_000);
        scheduleTimer.unref();
      }
    }
  }
  let scheduleRun = runSchedules();

  return async () => {
    stopped = true;
    clearTimeout(recoveryTimer);
    clearTimeout(scheduleTimer);
    removeArchiveHook();
    removeOpenHook();
    removeTurnBeforeHook();
    removeTurnAfterHook();
    service.dispose();
    await Promise.all([recoveryRun, scheduleRun]);
  };
}
