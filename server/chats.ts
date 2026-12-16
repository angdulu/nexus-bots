import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_CHAT_TITLE, cleanChatTitle, type BotChat, type ChatChange } from "../shared/bots.ts";
import {
  archiveNativeBotAgent,
  createNativeBotAgent,
  extractAgentConfigFromSnapshot,
  isOwnedNativeAgent,
  readChatId,
  type NativeWorkspaceMode,
  type PaseoClient,
} from "./native-bots.ts";
import { restoreArchivedAgent } from "./rollover.ts";
import { createSerialQueue, writeJsonAtomic, type StoredBot } from "./store.ts";

export const CHATS_FILE = "chats.json";

const chatRecordSchema = z.object({
  chatId: z.string().min(1),
  botId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().nullable().default(null),
  title: z.string(),
  // "pending" is written before the agent is created so a lost reply or crash
  // resumes against the same planned agent instead of creating a duplicate.
  state: z.enum(["pending", "ready"]),
  createdAt: z.number(),
  updatedAt: z.number(),
  // Archived chats leave the chat list and never resume until restored. Never deleted.
  archivedAt: z.number().nullable().default(null),
});
export type ChatRecord = z.infer<typeof chatRecordSchema>;

const chatFileSchema = z.object({ version: z.literal(1), chats: z.array(chatRecordSchema) });

export function normalizeChatTitle(raw: string | undefined): string {
  return cleanChatTitle(raw) || DEFAULT_CHAT_TITLE;
}

/** Stable agent ID for a chat so creation retries always target the same Paseo agent. */
export function plannedChatAgentId(botId: string, chatId: string): string {
  const bytes = createHash("sha256").update(JSON.stringify(["nexus-bots:chat", botId, chatId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function toBotChat(record: ChatRecord): BotChat {
  return { chatId: record.chatId, agentId: record.agentId, title: record.title, updatedAt: record.updatedAt };
}

function toArchivedBotChat(record: ChatRecord): BotChat {
  return record.archivedAt ? { ...toBotChat(record), archivedAt: record.archivedAt } : toBotChat(record);
}

type ChatAgentSnapshot = {
  status?: string;
  archivedAt?: string | null;
  pendingPermissions?: readonly unknown[] | null;
};

/** Same rule as rollover: a running or starting turn, or a pending permission, is busy. */
function isBusyAgent(agent: ChatAgentSnapshot): boolean {
  return agent.status === "running" || agent.status === "initializing" || Boolean(agent.pendingPermissions?.length);
}

export function createChatStore(dataPath: Promise<string>) {
  const serialized = createSerialQueue();
  let cache: ChatRecord[] | undefined;

  async function load(): Promise<ChatRecord[]> {
    if (cache) return cache;
    try {
      cache = chatFileSchema.parse(JSON.parse(await readFile(join(await dataPath, CHATS_FILE), "utf8"))).chats;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      cache = [];
    }
    return cache;
  }

  async function save(next: ChatRecord[]): Promise<void> {
    await writeJsonAtomic(join(await dataPath, CHATS_FILE), { version: 1, chats: next });
    cache = next;
  }

  return {
    list: (botId?: string) => serialized(async () =>
      (await load()).filter((chat) => !botId || chat.botId === botId).map((chat) => ({ ...chat }))),
    get: (chatId: string) => serialized(async () => {
      const found = (await load()).find((chat) => chat.chatId === chatId);
      return found ? { ...found } : undefined;
    }),
    findByAgentId: (agentId: string) => serialized(async () => {
      const found = (await load()).find((chat) => chat.agentId === agentId);
      return found ? { ...found } : undefined;
    }),
    /** Inserts a record unless the chat ID already exists; always returns the stored record. */
    insert: (record: ChatRecord) => serialized(async () => {
      const current = await load();
      const existing = current.find((chat) => chat.chatId === record.chatId);
      if (existing) return { ...existing };
      await save([...current, record]);
      return { ...record };
    }),
    update: (chatId: string, patch: Partial<Pick<ChatRecord, "state" | "workspaceId" | "updatedAt" | "title" | "archivedAt">>) =>
      serialized(async () => {
        const current = await load();
        const index = current.findIndex((chat) => chat.chatId === chatId);
        if (index < 0) return undefined;
        const next = current.slice();
        next[index] = { ...next[index], ...patch };
        await save(next);
        return { ...next[index] };
      }),
    removeForBot: (botId: string) => serialized(async () => {
      const current = await load();
      const removed = current.filter((chat) => chat.botId === botId);
      if (removed.length) await save(current.filter((chat) => chat.botId !== botId));
      return removed;
    }),
  };
}

export type ChatStore = ReturnType<typeof createChatStore>;

type AgentRef = { kind: "agent"; id: string; hostId: string; key: string };

export function createChatController(deps: {
  chats: ChatStore;
  getBot: (botId: string) => Promise<StoredBot>;
  dataPath: Promise<string>;
  currentHostId: (paseo: PaseoClient) => Promise<string>;
  notify: () => void;
  /** Chat list and recency changes for the chat-changes subscription. */
  chatChanged?: (change: ChatChange) => void;
  now: () => number;
  workspaceMode?: NativeWorkspaceMode;
}) {
  // Deletion must wait for chat creation or resumption to finish before archiving.
  // Other bots remain independent.
  const pendingByBot = new Map<string, Promise<unknown>>();

  function serializeForBot<T>(botId: string, work: () => Promise<T>): Promise<T> {
    const next = (pendingByBot.get(botId) ?? Promise.resolve()).then(work, work);
    pendingByBot.set(botId, next);
    return next.finally(() => {
      if (pendingByBot.get(botId) === next) pendingByBot.delete(botId);
    });
  }

  function agentRef(hostId: string, agentId: string): AgentRef {
    return { kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) };
  }

  async function ownedRecord(botId: string, chatId: string): Promise<ChatRecord> {
    const record = await deps.chats.get(chatId);
    // A chat that belongs to a different bot is indistinguishable from a missing one.
    if (!record || record.botId !== botId) throw new Error("CHAT_NOT_FOUND");
    return record;
  }

  function isBoundAgent(snap: Parameters<typeof readChatId>[0] & { archivedAt?: string | null }, bot: StoredBot, chatId: string) {
    return isOwnedNativeAgent(snap, bot) && readChatId(snap) === chatId;
  }

  async function inheritedConfig(paseo: PaseoClient, bot: StoredBot) {
    if (!bot.agentId) return null;
    const snap = (await paseo.agents.ref(bot.agentId).refresh().catch(() => null))?.agent;
    return snap && isOwnedNativeAgent(snap, bot) ? extractAgentConfigFromSnapshot(snap) : null;
  }

  /** Creates the planned agent for a pending record, or adopts it if a previous attempt already did. */
  async function materialize(paseo: PaseoClient, bot: StoredBot, record: ChatRecord, hostId: string): Promise<ChatRecord> {
    if (record.agentId === bot.agentId) throw new Error("CHAT_AGENT_CONFLICT");
    const existing = (await paseo.agents.ref(record.agentId).refresh().catch(() => null))?.agent;
    let workspaceId = record.workspaceId;
    if (existing) {
      if (!isBoundAgent(existing, bot, record.chatId)) throw new Error("CHAT_AGENT_CONFLICT");
      workspaceId = existing.workspaceId ?? workspaceId;
    } else {
      const created = await createNativeBotAgent(paseo, bot, {
        hostId,
        dataRoot: await deps.dataPath,
        agentId: record.agentId,
        inheritedConfig: await inheritedConfig(paseo, bot),
        workspaceMode: deps.workspaceMode,
        chat: { chatId: record.chatId, title: record.title },
      });
      if (created.agentId !== record.agentId) {
        // The binding must stay on the planned ID; never keep an untracked agent around.
        await archiveNativeBotAgent(paseo, bot, created.agentId).catch(() => undefined);
        throw new Error("CHAT_AGENT_CONFLICT");
      }
      workspaceId = created.workspaceId;
    }
    const ready = await deps.chats.update(record.chatId, { state: "ready", workspaceId });
    if (!ready) throw new Error("CHAT_NOT_FOUND");
    notifyChats(bot.id, ready.chatId);
    return ready;
  }

  function notifyChats(botId: string, chatId: string) {
    deps.notify();
    deps.chatChanged?.({ reason: "chats", botId, chatId });
  }

  async function listChats(botId: string): Promise<BotChat[]> {
    const bot = await deps.getBot(botId);
    return (await deps.chats.list(bot.id))
      .filter((chat) => chat.state === "ready" && !chat.archivedAt && chat.agentId !== bot.agentId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(toBotChat);
  }

  /** Archived chats of the bot, most recently archived first. */
  async function listArchivedChats(botId: string): Promise<BotChat[]> {
    const bot = await deps.getBot(botId);
    return (await deps.chats.list(bot.id))
      .filter((chat) => chat.state === "ready" && chat.archivedAt && chat.agentId !== bot.agentId)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || b.updatedAt - a.updatedAt)
      .map(toArchivedBotChat);
  }

  /** The bot's own chat record, never one bound to its canonical agent. */
  async function managedRecord(bot: StoredBot, chatId: string): Promise<ChatRecord> {
    const record = await ownedRecord(bot.id, chatId);
    if (record.agentId === bot.agentId) throw new Error("CHAT_AGENT_CONFLICT");
    return record;
  }

  function renameChat(botId: string, chatId: string, rawTitle: string) {
    return serializeForBot(botId, async () => {
      const bot = await deps.getBot(botId);
      const record = await managedRecord(bot, chatId);
      const title = cleanChatTitle(rawTitle);
      if (!title) throw new Error("CHAT_TITLE_INVALID");
      if (title === record.title) return { chat: toArchivedBotChat(record) };
      // A rename is not activity, so the chat keeps its place in the recency order.
      const renamed = await deps.chats.update(record.chatId, { title });
      if (!renamed) throw new Error("CHAT_NOT_FOUND");
      notifyChats(bot.id, renamed.chatId);
      return { chat: toArchivedBotChat(renamed) };
    });
  }

  /**
   * Archives the chat's agent (history kept) and hides the chat until restored. A chat with a
   * running turn or a pending permission is refused instead of interrupted.
   */
  function archiveChat(paseo: PaseoClient, botId: string, chatId: string) {
    return serializeForBot(botId, async () => {
      const bot = await deps.getBot(botId);
      const record = await managedRecord(bot, chatId);
      if (record.archivedAt) return { chat: toArchivedBotChat(record) };
      let refreshed: Awaited<ReturnType<ReturnType<PaseoClient["agents"]["ref"]>["refresh"]>>;
      try {
        refreshed = await paseo.agents.ref(record.agentId).refresh();
      } catch {
        // Unknown agent state: never archive the record over an agent that may still be running.
        throw new Error("CHAT_AGENT_UNAVAILABLE");
      }
      const snap = refreshed?.agent;
      // A missing agent (never created, or gone) leaves only the record to archive; a tampered
      // binding is never archived on the chat's behalf.
      if (snap && isBoundAgent(snap, bot, record.chatId) && !snap.archivedAt) {
        if (isBusyAgent(snap as ChatAgentSnapshot)) throw new Error("CHAT_BUSY");
        await archiveNativeBotAgent(paseo, bot, record.agentId, refreshed);
      }
      const archived = await deps.chats.update(record.chatId, { archivedAt: deps.now() });
      if (!archived) throw new Error("CHAT_NOT_FOUND");
      notifyChats(bot.id, archived.chatId);
      return { chat: toArchivedBotChat(archived) };
    });
  }

  /** Returns the chat to the list. Its agent is restored, history intact, on the next openChat. */
  function restoreChat(botId: string, chatId: string) {
    return serializeForBot(botId, async () => {
      const bot = await deps.getBot(botId);
      const record = await managedRecord(bot, chatId);
      if (!record.archivedAt) return { chat: toBotChat(record) };
      const restored = await deps.chats.update(record.chatId, { archivedAt: null });
      if (!restored) throw new Error("CHAT_NOT_FOUND");
      notifyChats(bot.id, restored.chatId);
      return { chat: toBotChat(restored) };
    });
  }

  function createChat(paseo: PaseoClient, botId: string, chatId: string, title?: string) {
    return serializeForBot(botId, async () => {
      const [bot, hostId] = await Promise.all([deps.getBot(botId), deps.currentHostId(paseo)]);
      const at = deps.now();
      const record = await deps.chats.insert({
        chatId,
        botId: bot.id,
        agentId: plannedChatAgentId(bot.id, chatId),
        workspaceId: null,
        title: normalizeChatTitle(title),
        state: "pending",
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
      });
      if (record.botId !== bot.id) throw new Error("CHAT_ID_IN_USE");
      if (record.archivedAt) throw new Error("CHAT_ARCHIVED");
      // A repeated create with the same client chat ID is idempotent: it resumes or reopens.
      const ready = record.state === "ready" ? await resume(paseo, bot, record) : await materialize(paseo, bot, record, hostId);
      return { agent: agentRef(hostId, ready.agentId), chat: toBotChat(ready) };
    });
  }

  async function resume(paseo: PaseoClient, bot: StoredBot, record: ChatRecord): Promise<ChatRecord> {
    const ref = paseo.agents.ref(record.agentId);
    const snap = (await ref.refresh().catch(() => null))?.agent;
    if (!snap || !isBoundAgent(snap, bot, record.chatId)) throw new Error("CHAT_AGENT_UNAVAILABLE");
    // Restores the archived agent with its own provider session, never another chat's.
    if (snap.archivedAt && !await restoreArchivedAgent(ref)) throw new Error("CHAT_AGENT_UNAVAILABLE");
    return record;
  }

  function openChat(paseo: PaseoClient, botId: string, chatId: string) {
    return serializeForBot(botId, async () => {
      const [bot, hostId] = await Promise.all([deps.getBot(botId), deps.currentHostId(paseo)]);
      const record = await ownedRecord(bot.id, chatId);
      // An archived chat is never resumed by opening it; restoreChat comes first.
      if (record.archivedAt) throw new Error("CHAT_ARCHIVED");
      const ready = record.state === "ready" ? await resume(paseo, bot, record) : await materialize(paseo, bot, record, hostId);
      return { agent: agentRef(hostId, ready.agentId), chat: toBotChat(ready) };
    });
  }

  /** Bumps a ready chat's recency; returns the chat when it was bumped. */
  async function touch(agentId: string): Promise<ChatRecord | undefined> {
    const record = await deps.chats.findByAgentId(agentId);
    if (record?.state !== "ready" || record.archivedAt) return undefined;
    return deps.chats.update(record.chatId, { updatedAt: deps.now() });
  }

  /** The agent of the bot's own ready personal chat (archived included), never the canonical one. */
  async function chatAgentId(botId: string, chatId: string): Promise<string | undefined> {
    const bot = await deps.getBot(botId).catch(() => undefined);
    const record = await deps.chats.get(chatId);
    if (!bot || !record || record.botId !== bot.id || record.state !== "ready" || record.agentId === bot.agentId) return undefined;
    return record.agentId;
  }

  async function archiveForBot(paseo: PaseoClient, bot: StoredBot): Promise<void> {
    for (const record of await deps.chats.list(bot.id)) {
      const snap = await paseo.agents.ref(record.agentId).refresh().catch(() => null);
      if (snap?.agent && isBoundAgent(snap.agent, bot, record.chatId)) {
        await archiveNativeBotAgent(paseo, bot, record.agentId, snap).catch(() => undefined);
      }
    }
    await deps.chats.removeForBot(bot.id);
  }

  return {
    listChats,
    listArchivedChats,
    createChat,
    openChat,
    renameChat,
    archiveChat,
    restoreChat,
    touch,
    chatAgentId,
    archiveForBot,
    serializeForBot,
  };
}
