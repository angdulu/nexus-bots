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
import { createIdeaStore } from "./server/ideas.ts";
import { createInboxStore } from "./server/inbox.ts";
import { handleAgentOpenBefore as applyNativeBotMemoryOnOpen } from "./server/memory.ts";
import { createBotMemoryTool, createBotMemoryWatch } from "./server/bot-memory.ts";
import {
  archiveNativeBotResources,
  createSpaceRefreshAgent,
  isOwnedNativeAgent,
  readChatId,
  readGroupId,
  validateWorkingDirectory,
  type NativeWorkspaceMode,
} from "./server/native-bots.ts";
import { createPhotoPreviewStore } from "./server/photo-previews.ts";
import { createImageExportTool, imageExport, readExport } from "./server/image-export.ts";
import { assistantOutputName } from "./server/assistant-output.ts";
import { photoBelongs, type ScopedTimelineEntry } from "./server/photo-scope.ts";
import { createFeedPostTool } from "./server/feed-posts.ts";
import { withLocalDaemon, withLocalPaseo } from "./server/rollover-startup.ts";
import { eachAgent, readParentAgentId, type ListedAgent } from "./server/agents.ts";
import { COMPACT_MESSAGE_PREFIX, createRolloverController, type RolloverControllerOptions } from "./server/rollover.ts";
import { createWorkerOwnershipStore } from "./server/worker-ownership.ts";
import { createChatController, createChatStore } from "./server/chats.ts";
import { createClaudeCliRouter, type GroupRouter } from "./server/group-router.ts";
import { createGroupStore } from "./server/group-store.ts";
import { createGroupController } from "./server/groups.ts";
import { createProjectStore } from "./server/projects.ts";
import { projectsRpc } from "./shared/projects.ts";
import { createBotStore, createSerialQueue, writeJsonAtomic, resolveBotsDir, type BotLockOptions, type StoredBot } from "./server/store.ts";
import { createTodoStore, resolveTodoFilePath, type TodoLockOptions } from "./server/todos.ts";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "./shared/briefings.ts";
import { ideaChanges, ideasRpc } from "./shared/ideas.ts";
import { browserLiveViewRpc, browserSnapshotRpc } from "./shared/browser.ts";
import {
  DEFAULT_BOT_CWD,
  BOT_ID_LABEL_KEY,
  BOT_ID_METADATA_KEY,
  normalizeBotTarget,
  nativeTurnPushBody,
  notifyRpc,
  botChanges,
  chatChanges,
  type ChatChange,
  botRpc,
  workerOutcomesRpc,
  botWorkersRpc,
  type BotWorkerOwnership,
  sendToBotRpc,
  botQueueRpc,
  photoOriginalRpc,
  assistantImageRpc,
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
import { groupChanges, groupsRpc, type GroupChange } from "./shared/groups.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

const readableErrors = new Set([
  "AGENT_UNAVAILABLE",
  "BOT_NOT_FOUND",
  "CHAT_NOT_FOUND",
  "CHAT_ID_IN_USE",
  "CHAT_AGENT_UNAVAILABLE",
  "CHAT_AGENT_CONFLICT",
  "CHAT_ARCHIVED",
  "CHAT_BUSY",
  "CHAT_TITLE_INVALID",
  "PROJECT_NOT_FOUND",
  "PROJECT_INVALID",
  "PROJECT_ARCHIVED",
  "PROJECT_ASSIGNMENT_CHANGED",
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
  "IDEA_NOT_FOUND",
  "IDEA_INVALID_TRANSITION",
  "INVALID_WORKING_DIRECTORY",
  "BOT_AGENT_UNAVAILABLE",
  "BOT_PROVIDER_UNAVAILABLE",
  "BOT_MODEL_UNAVAILABLE",
  "BOT_THINKING_UNAVAILABLE",
  "BOT_MODE_UNAVAILABLE",
  "ROLLOVER_IN_PROGRESS",
  "TODO_NOT_DONE",
  "TODO_NOT_FOUND",
  "UNSUPPORTED_TODO_VERSION",
  "INVALID_TODO_STORE",
  "INVALID_TODO_INPUT",
  "TODO_LOCK_TIMEOUT",
  "GROUP_NOT_FOUND",
  "GROUP_ARCHIVED",
  "GROUP_NAME_INVALID",
  "GROUP_INVALID_MEMBERS",
  "GROUP_MIN_MEMBERS",
  "GROUP_MAX_MEMBERS",
  "GROUP_MEMBER_EXISTS",
  "GROUP_MEMBER_NOT_FOUND",
  "GROUP_NO_ACTIVE_MEMBERS",
  "GROUP_AGENT_UNAVAILABLE",
  "GROUP_AGENT_CONFLICT",
  "GROUP_EVENT_ID_IN_USE",
]);

// Note: includeBackground: true is required so non-background native bot agents inside
// background workspaces are visible (see Paseo agent/directory.js:69-94). Background helper
// agents themselves are still excluded via `!agent.background`.
/** Visible agents of every workspace; `includeArchived` also returns archived ones. */
async function listKnownAgents(paseo: Paseo, includeArchived: boolean): Promise<ListedAgent[]> {
  const found: ListedAgent[] = [];
  for await (const agent of eachAgent(paseo, { includeArchived })) {
    const { internal } = agent as ListedAgent & { internal?: boolean };
    if (!agent.background && !internal) found.push(agent);
  }
  return found;
}

async function listActiveAgents(paseo: Paseo): Promise<ListedAgent[]> {
  return (await listKnownAgents(paseo, false)).filter((agent) => !agent.archivedAt);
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
  /** Only enable after a trusted producer has a private output boundary. */
  trustedAssistantOutputs?: boolean;
  imageExports?: boolean;
  /** Routes unaddressed group messages; defaults to isolated local Claude Haiku CLI. */
  groupRouter?: GroupRouter;
  /** Best-effort cancel for active group member turns on stop/archive/remove. */
  cancelAgent?: (agentId: string) => Promise<void>;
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
  const ideaListeners = new Set<() => Promise<void>>();
  const todoListeners = new Set<() => Promise<void>>();
  const scheduleListeners = new Set<() => Promise<void>>();
  const chatListeners = new Set<(change: ChatChange) => Promise<void>>();
  const groupListeners = new Set<(change: GroupChange) => Promise<void>>();
  let stopTodoWatch: (() => void) | null = null;
  let selfServerId: Promise<string> | undefined;
  const now = options?.now ?? Date.now;
  const ideasReady = dataPath.then((path) => createIdeaStore(path, {
    now,
    onChange() {
      for (const listener of ideaListeners) void listener().catch(() => undefined);
    },
    async insertTodo(todo) {
      // restore is the existing locked insert-if-absent path; it never overwrites a match.
      const { restored } = await todoStore.restore([todo]);
      if (restored) notifyTodos();
    },
  }));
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
  const groupStore = createGroupStore(dataPath);
  const projectStore = createProjectStore(dataPath, now);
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
    chatByAgentId: (id) => chatStore.findByAgentId(id),
    isGroupAgent: async (id) => Boolean(await groupStore.findMemberByAgentId(id)),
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

  function notifyChatChange(change: ChatChange) {
    for (const listener of chatListeners) void listener(change).catch(() => undefined);
  }

  function notifyGroupChange(change: GroupChange) {
    for (const listener of groupListeners) void listener(change).catch(() => undefined);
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
    isChatAgent: async (agentId) =>
      Boolean(await chatStore.findByAgentId(agentId)) || Boolean(await groupStore.findMemberByAgentId(agentId)),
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
    chatChanged: notifyChatChange,
    now,
    workspaceMode: options?.workspaceMode,
  });

  const groupRouter = options?.groupRouter ?? createClaudeCliRouter({
    cwd: dataPath.then((dir) => join(dir, "group-router")),
  });

  const groups = createGroupController({
    groups: groupStore,
    getBot: async (id) => (await storeReady).get(id),
    dataPath,
    currentHostId,
    now,
    workspaceMode: options?.workspaceMode,
    router: groupRouter,
    cancelAgent: options?.cancelAgent,
    serializeForBot: chats.serializeForBot,
    groupChanged: notifyGroupChange,
  });

  /** The bot that owns a canonical, personal chat, or group member agent, or a worker recorded under one. */
  async function ownerBotIdForAgent(agentId: string): Promise<string | undefined> {
    const store = await storeReady;
    const canonical = await store.findByAgentId(agentId);
    if (canonical) return canonical.id;
    const chat = await chatStore.findByAgentId(agentId);
    if (chat) return chat.botId;
    const member = await groupStore.findMemberByAgentId(agentId);
    if (member && member.removedAt === null) {
      const botExists = await store.get(member.botId).then(() => true).catch(() => false);
      if (botExists) return member.botId;
    }
    return (await workerOwnership.get(agentId))?.botId;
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
          // The profile model is the default for new chats only; existing chats keep their own.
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
            await groups.handleBotDeleted(paseo, bot);
            await archiveNativeBotResources(paseo, bot, options?.workspaceMode);
            await store.remove(input.id);
            notify();
            if (await projectStore.removeForBot(bot.id).catch(() => 0)) {
              notifyChatChange({ reason: "projects", botId: bot.id, chatId: null });
            }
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
        case "renameChat":
          return await chats.renameChat(input.id, input.chatId, input.title);
        case "archiveChat":
          return await chats.archiveChat(paseo, input.id, input.chatId);
        case "restoreChat":
          return await chats.restoreChat(input.id, input.chatId);
        case "listArchivedChats":
          return { chats: await chats.listArchivedChats(input.id) };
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

  /** The bot and, for a personal chat, its ready, unarchived record; throws readable errors. */
  async function projectTarget(botId: string, chatId: string | undefined, forAssign: boolean) {
    const bot = await (await storeReady).get(botId);
    if (!chatId) return { botId: bot.id, chatId: null };
    const record = await chatStore.get(chatId);
    if (!record || record.botId !== bot.id || record.agentId === bot.agentId) throw new Error("CHAT_NOT_FOUND");
    if (forAssign && record.state !== "ready") throw new Error("CHAT_NOT_FOUND");
    if (forAssign && record.archivedAt) throw new Error("CHAT_ARCHIVED");
    return { botId: bot.id, chatId: record.chatId };
  }

  async function handleProjects(input: typeof projectsRpc.input._output) {
    try {
      switch (input.op) {
        case "list":
          return await projectStore.list(input.includeArchived);
        case "create": {
          const { op: _op, ...fields } = input;
          const result = await projectStore.create(fields);
          if (result.created) notifyChatChange({ reason: "projects", botId: null, chatId: null });
          return result;
        }
        case "update": {
          const { op: _op, projectId, ...patch } = input;
          const before = await projectStore.get(projectId);
          const project = await projectStore.update(projectId, patch);
          if (project.updatedAt !== before.updatedAt) notifyChatChange({ reason: "projects", botId: null, chatId: null });
          return { project };
        }
        case "archive":
        case "restore": {
          const before = await projectStore.get(input.projectId);
          const project = await projectStore.setArchived(input.projectId, input.op === "archive");
          if (project.isArchived !== before.isArchived) notifyChatChange({ reason: "projects", botId: null, chatId: null });
          return { project };
        }
        case "delete": {
          const result = await projectStore.remove(input.projectId);
          notifyChatChange({ reason: "projects", botId: null, chatId: null });
          return result;
        }
        case "assignChat":
          // Serialized with the bot's chat archive/restore so an archived chat is never assigned.
          return await chats.serializeForBot(input.botId, async () => {
            const target = await projectTarget(input.botId, input.chatId, true);
            const result = await projectStore.assign(target, input.projectId, input.expectedProjectId);
            if (result.previousProjectId !== input.projectId) {
              notifyChatChange({ reason: "projects", botId: target.botId, chatId: target.chatId });
            }
            return result;
          });
        case "removeChat":
          return await chats.serializeForBot(input.botId, async () => {
            const target = await projectTarget(input.botId, input.chatId, false);
            const { previousProjectId, changed } = await projectStore.unassign(target, input.expectedProjectId);
            if (changed) notifyChatChange({ reason: "projects", botId: target.botId, chatId: target.chatId });
            return { previousProjectId };
          });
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

  async function exportRoute(agentId: string, paseo: Paseo) {
    const store = await storeReady;
    const bot = await store.findByAgentId(agentId);
    const chat = await chatStore.findByAgentId(agentId);
    if (chat && (bot || chat.state !== "ready" || chat.archivedAt !== null)) return null;
    const botId = bot?.id ?? chat?.botId;
    if (!botId || (chat && !(await store.get(botId))) || await groupStore.findMemberByAgentId(agentId)) return null;
    const snap = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!snap || snap.id !== agentId || snap.background || snap.archivedAt || readParentAgentId(snap) ||
        readGroupId(snap) || readChatId(snap) !== (chat?.chatId ?? null) || !isOwnedNativeAgent(snap, { id: botId })) return null;
    return { botId, agentId, chatId: chat?.chatId };
  }
  const exportTool = createImageExportTool(dataPath, exportRoute);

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
        if (request.provider === "antigravity" && request.purpose === "interactive") {
          // agy ACP 1.5.32+ honors the native window per session.
          return {
            ...request,
            env: { ...request.env, AGY_CLI_AUTO_COMPACT_OVERRIDE: "512K" },
          };
        }
        if (request.provider === "claude" && request.purpose === "interactive") {
          return {
            ...request,
            env: { ...request.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "545000" },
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
    if (options?.imageExports && request.purpose === "interactive" && !request.background && !parentId) tools.push(exportTool);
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
      if (await groups.handleAgentTurnAfter(event, paseo, notifications)) {
        return;
      }
      if (event?.outcome?.kind === "completed" && agent?.id && !agent.background &&
          !agent.internal && !agent.parentAgentId && !labels["paseo.parent-agent-id"] &&
          !labels["nexus-job"] && !labels["paseo.schedule-id"] &&
          !String(turnId).startsWith("system:rollover:")) {
        const store = await storeReady;
        let bot = await store.findByAgentId(agent.id);
        let chatId: string | null = null;
        if (!bot) {
          const chat = await chatStore.findByAgentId(agent.id);
          if (chat?.state === "ready" && !chat.archivedAt) {
            await chats.touch(agent.id).catch(() => undefined);
            bot = await store.get(chat.botId).catch(() => undefined);
            chatId = chat.chatId;
          }
        }
        // Lets chat lists re-sort without polling; independent of push delivery.
        if (bot) notifyChatChange({ reason: "recency", botId: bot.id, chatId });
        if (bot && notifications) {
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
        for (const [agentId, botId] of await groupStore.botIdsByAgent()) {
          if (bots.some((bot) => bot.id === botId)) botByCurrentAgent.set(agentId, botId);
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
    async handleAssistantImage(input: typeof assistantImageRpc.input._output, paseo: Paseo) {
      const unavailable = { error: "PHOTO_UNAVAILABLE" };
      try {
        const { id, chatId, agentId, epoch, seq, original, worker, toolBlock, toolCallId } = assistantImageRpc.input.parse(input);
        if ((toolBlock !== undefined) !== (toolCallId !== undefined)) return unavailable;
        if (worker && toolBlock === undefined) return unavailable;
        if (toolBlock === undefined && !options?.trustedAssistantOutputs && !options?.imageExports) return unavailable;
        const currentAgent = async () => {
          const bot = await (await storeReady).get(id);
          if (!bot || bot.id !== id) return null;
          if (!chatId) return bot.agentId;
          const agent = await chats.chatAgentId(id, chatId);
          return agent && agent !== bot.agentId ? agent : null;
        };
        // A bounded indexed read works even when this entry is older than the 200-row tail.
        const ref = paseo.agents.ref(agentId);
        const matches = async () => {
          const root = await currentAgent();
          if (!root || (worker ? root === agentId : root !== agentId)) return false;
          const snap = (await ref.refresh())?.agent;
          if (!snap || snap.id !== agentId || snap.archivedAt || readGroupId(snap) !== null) return false;
          if (!worker) return !snap.background && readParentAgentId(snap) === null &&
            isOwnedNativeAgent(snap, {id}) && readChatId(snap) === (chatId ?? null);
          const claimed = snap.metadata?.[BOT_ID_METADATA_KEY];
          if (claimed != null && claimed !== id) return false;
          const claimedLabel = snap.labels?.[BOT_ID_LABEL_KEY];
          if (claimedLabel != null && claimedLabel !== id) return false;
          if (readChatId(snap) !== null && readChatId(snap) !== (chatId ?? null)) return false;
          const owner = await workerOwnership.get(agentId);
          const parent = readParentAgentId(snap);
          return owner?.workerId === agentId && owner.botId === id && owner.originParentAgentId === root &&
            (parent === root || (parent === null && owner.detachedAt !== null));
        };
        if (!await matches()) return unavailable;
        const page = await ref.timeline.refetch({
          direction: "before", cursor: { epoch, seq: seq + 1 }, limit: 1,
        });
        if (page.agentId !== agentId || page.epoch !== epoch || page.reset || page.staleCursor || page.gap ||
            page.entries.length !== 1) return unavailable;
        const [row] = page.entries;
        if (row.seqStart !== seq || row.seqEnd < seq) return unavailable;
        if (toolBlock !== undefined) {
          if (row.item.type !== "tool_call" || row.item.callId !== toolCallId || row.item.status !== "completed" ||
              row.item.detail.type !== "unknown") return unavailable;
          const out = row.item.detail.output;
          if (!out || typeof out !== "object" || !("content" in out) || !Array.isArray(out.content) || out.content.length > 32) return unavailable;
          const result = await photoPreviews.embedded(out.content[toolBlock], toolBlock, original);
          return await matches() ? result : unavailable;
        }
        if (row.item.type !== "assistant_message") return unavailable;
        const exported = options?.imageExports && imageExport(row.item.text);
        if (exported) {
          const authorized = async () => {
            const route = await exportRoute(agentId, paseo);
            return route?.botId === id && route.chatId === chatId;
          };
          if ((original && original !== exported.digest) || !await authorized()) return unavailable;
          const bytes = await readExport(await dataPath, { botId: id, chatId, agentId }, exported);
          if (!bytes) return unavailable;
          const result = await photoPreviews.exportedPng(exported.name, exported.digest, bytes, original);
          return await authorized() ? result : unavailable;
        }
        if (!options?.trustedAssistantOutputs) return unavailable;
        const name = assistantOutputName(row.item.text);
        if (!name) return unavailable;
        const result = await photoPreviews.assistantOutput({ botId: id, chatId, agentId, epoch, seq, name }, original);
        return await currentAgent() === agentId ? result : unavailable;
      } catch { return unavailable; }
    },

    async handlePhotoPreviews({ id, messageId, attachmentId, uploads, files }: typeof photoPreviewsRpc.input._output) {
      try {
        return { photos: await photoPreviews.read(id, messageId, attachmentId, uploads, files) };
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handlePhotoOriginal({ id, messageId, workerId, chatId, upload, file }: typeof photoOriginalRpc.input._output,
                              paseo: Paseo) {
      try {
        const store = await storeReady;
        const belongs = await photoBelongs({
          bot: (botId) => store.get(botId).catch(() => undefined),
          chatAgent: (botId, chat) => chats.chatAgentId(botId, chat),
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
        }, { botId: id, messageId, workerId, chatId, upload, file });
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
    async handleIdeas(input: typeof ideasRpc.input._output) {
      try {
        const handle = await ideasReady;
        return await handle(input);
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    async handleGroups(input: typeof groupsRpc.input._output, paseo: Paseo, notifications?: PluginNotifications) {
      try {
        return await groups.handleRpc(paseo, input, notifications);
      } catch (error) {
        return { error: errorCode(error) };
      }
    },
    handleProjects,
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
    hasGroupWork: groups.hasRecoveryWork,
    recoverGroups: groups.recover,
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
    subscribeIdeas(listener: () => Promise<void>) {
      ideaListeners.add(listener);
      return () => { ideaListeners.delete(listener); };
    },
    subscribeSchedules(listener: () => Promise<void>) {
      scheduleListeners.add(listener);
      return () => { scheduleListeners.delete(listener); };
    },
    subscribeChats(listener: (change: ChatChange) => Promise<void>) {
      chatListeners.add(listener);
      return () => { chatListeners.delete(listener); };
    },
    subscribeGroups(listener: (change: GroupChange) => Promise<void>) {
      groupListeners.add(listener);
      return () => { groupListeners.delete(listener); };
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
      groups.dispose();
      listeners.clear();
      stopBotWatch?.();
      stopBotWatch = undefined;
      briefingListeners.clear();
      ideaListeners.clear();
      todoListeners.clear();
      scheduleListeners.clear();
      chatListeners.clear();
      groupListeners.clear();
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
    imageExports: process.env.NEXUS_IMAGE_EXPORTS === "1",
    trustedAssistantOutputs: process.env.NEXUS_TRUSTED_ASSISTANT_OUTPUTS === "1",
    cancelAgent: (agentId) => withLocalDaemon(home, "nexus-bots-group-stop", (client) => client.cancelAgent(agentId)),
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
  server.handle(assistantImageRpc, (input, { paseo }) => service.handleAssistantImage(input, paseo));
  server.handle(photoOriginalRpc, (input, { paseo }) => service.handlePhotoOriginal(input, paseo));
  server.handle(coreFilesRpc, (input) => service.handleCoreFiles(input));
  server.handle(briefingsRpc, (input) => service.handleBriefings(input));
  server.handle(ideasRpc, (input) => service.handleIdeas(input));
  server.handle(todosRpc, (input) => service.handleTodos(input));
  server.handle(projectsRpc, (input) => service.handleProjects(input));
  server.handle(groupsRpc, (input, { paseo }) => service.handleGroups(input, paseo, server.notifications));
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
  server.handle(ideaChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeIdeas(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(todoChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeTodos(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(chatChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeChats((change) => push({ changed: true, ...change }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });
  server.handle(groupChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribeGroups((change) => push({ changed: true, ...change }));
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
      const [pendingRollover, pendingGroups] = await Promise.all([
        service.hasRolloverWork(),
        service.hasGroupWork(),
      ]);
      if (recoveryTimer === undefined) console.log("Bots rollover state loaded");
      if ((pendingRollover || pendingGroups) && !stopped) {
        await withLocalPaseo(home, async (paseo) => {
          if (pendingRollover) await service.recoverRollover(paseo);
          if (pendingGroups) await service.recoverGroups(paseo, server.notifications);
        });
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
