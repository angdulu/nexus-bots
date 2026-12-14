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
  upload?: PhotoUpload;
  file?: string;
};

export type PhotoScopeDeps = {
  /** The stored bot, or undefined when there is none. */
  bot(botId: string): Promise<{ id: string; agentId?: string | null } | undefined>;
  /** The bot that owns a worker by the plugin's own record, if any. */
  workerOwner(workerId: string): Promise<string | undefined>;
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
 * stands in.
 */
export async function photoBelongs(deps: PhotoScopeDeps, request: PhotoScopeRequest): Promise<boolean> {
  const { botId, messageId, workerId, upload, file } = request;
  if (!messageId || Boolean(upload) === Boolean(file)) return false;
  const bot = await deps.bot(botId).catch(() => undefined);
  if (!bot || bot.id !== botId) return false;

  let agentId: string | null | undefined = bot.agentId;
  if (workerId) {
    const owner = await deps.workerOwner(workerId).catch(() => undefined);
    if (owner !== undefined) {
      if (owner !== bot.id) return false;
    } else {
      const parent = await deps.parentAgent(workerId).catch(() => null);
      if (!parent || !bot.agentId || parent !== bot.agentId) return false;
    }
    agentId = workerId;
  } else if (upload && await deps.sentUpload(bot.id, messageId, upload).catch(() => false)) {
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
