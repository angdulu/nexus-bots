import type { PhotoUpload } from "../shared/bots.ts";

/** At most this many of an agent's latest timeline entries are read to verify one original. */
export const ORIGINAL_SCAN_ENTRIES = 200;

export type ScopedTimelineEntry = {
  item?: {
    type?: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    images?: ReadonlyArray<{ id?: string; fileName?: string }>;
  };
};

export type PhotoScopeRequest = {
  botId: string;
  messageId?: string;
  workerId?: string;
  /** A personal chat of the bot; absent means the canonical chat. */
  chatId?: string;
  upload?: PhotoUpload;
  file?: string;
};

export type PhotoScopeDeps = {
  /** The stored bot, or undefined when there is none. */
  bot(botId: string): Promise<{ id: string; agentId?: string | null } | undefined>;
  /** The bot that owns a worker by the plugin's own record, if any. */
  workerOwner(workerId: string): Promise<string | undefined>;
  /**
   * The agent of the bot's own ready personal chat, or undefined when the chat is missing, belongs
   * to another bot, is not ready, or is bound to the canonical agent.
   */
  chatAgent(botId: string, chatId: string): Promise<string | undefined>;
  /** The worker's parent agent as Paseo reports it, if any. */
  parentAgent(agentId: string): Promise<string | null>;
  /** The agent's latest timeline entries, at most `limit`. */
  timeline(agentId: string, limit: number): Promise<readonly ScopedTimelineEntry[]>;
  /** The plugin's own send receipt: this upload went to this bot in this message. */
  sentUpload(botId: string, messageId: string, upload: PhotoUpload): Promise<boolean>;
};

const same = (a: string | undefined, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Whether the original behind a preview belongs to this bot (or a worker it owns). The client's
 * references only say what to look for: the upload must be in the plugin's own send receipt for
 * that message, or in that exact message of the agent's timeline, and a tool photo must be in
 * the agent's timeline. A request without a message (older apps) is never served: the preview
 * stands in. With a chat ID only that personal chat's timeline (or a worker it owns) counts.
 */
export async function photoBelongs(deps: PhotoScopeDeps, request: PhotoScopeRequest): Promise<boolean> {
  const { botId, messageId, workerId, chatId, upload, file } = request;
  if (!messageId || Boolean(upload) === Boolean(file)) return false;
  const bot = await deps.bot(botId).catch(() => undefined);
  if (!bot || bot.id !== botId) return false;

  let agentId: string | null | undefined = bot.agentId;
  if (chatId) {
    agentId = await deps.chatAgent(bot.id, chatId).catch(() => undefined);
    if (!agentId || agentId === bot.agentId) return false;
  }
  if (workerId) {
    if (workerId === bot.agentId || workerId === agentId) return false;
    const owner = await deps.workerOwner(workerId).catch(() => undefined);
    if (owner !== undefined) {
      if (owner !== bot.id) return false;
    } else {
      const parent = await deps.parentAgent(workerId).catch(() => null);
      if (!parent || !agentId || parent !== agentId) return false;
    }
    agentId = workerId;
  } else if (!chatId && upload && await deps.sentUpload(bot.id, messageId, upload).catch(() => false)) {
    return true;
  }
  if (!agentId) return false;

  const entries = await deps.timeline(agentId, ORIGINAL_SCAN_ENTRIES).catch(() => []);
  for (const { item } of entries.slice(-ORIGINAL_SCAN_ENTRIES)) {
    if (!item) continue;
    if (upload) {
      if (item.type === "user_message" && (same(item.messageId, messageId) || same(item.clientMessageId, messageId)) &&
          item.images?.some((image) => image.id === upload.id && image.fileName === upload.fileName)) return true;
    } else if (file && item.type !== "user_message" && typeof item.text === "string" &&
               item.text.includes(`/paseo-attachments/${file})`)) {
      return true;
    }
  }
  return false;
}
