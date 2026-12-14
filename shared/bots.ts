import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  avatarPresetById,
  avatarPresetIds,
  avatarPresets,
  avatarSets,
  isAvatarId,
  type AvatarId,
  type AvatarPreset,
  type AvatarSet,
  type AvatarSetId,
} from "./avatars.ts";

export {
  avatarPresetById,
  avatarPresetIds,
  avatarPresets,
  avatarSets,
  isAvatarId,
  type AvatarId,
  type AvatarPreset,
  type AvatarSet,
  type AvatarSetId,
};

// Kept unchanged for compatibility with existing bot workspaces.
export const BOT_ID_METADATA_KEY = "paseo-pets.pet-id";
export const BOT_HOST_METADATA_KEY = "paseo-pets.host-id";
// Label used to identify a bot's agents.
export const BOT_ID_LABEL_KEY = "paseo-pets.bot-id";
// Marks an additional personal chat agent. Never present on a bot's canonical agent.
export const CHAT_ID_METADATA_KEY = "nexus-bots.chat-id";
export const CHAT_ID_LABEL_KEY = "nexus-bots.chat-id";
export const DEFAULT_CHAT_TITLE = "New Chat";
// Paseo namespaces plugin timeline items by pluginId and enforces /^[a-z][a-z0-9-]*$/ on kind.
export const MANUAL_ROLLOVER_ENABLED = false;
export const ROLLOVER_TIMELINE_KIND = "rollover";
export const ROLLOVER_TIMELINE_VERSION = 1;
export const DEFAULT_BOT_CWD = "/home/ubuntu/vault";
export const defaultBotColor = "#83CBAC";
export const portraitChoices = ["bean", "square", "cushion", "bun", "diamond", "arch", "riverStone", "pudding"] as const;

/**
 * The sidebar order after a reorder: the requested ids first (unknown and repeated ids dropped),
 * then any bot the request did not mention, in its current order. A bot added while the user was
 * dragging therefore keeps its place at the end instead of vanishing.
 */
export function mergeBotOrder(currentIds: readonly string[], requestedIds: readonly string[]): string[] {
  const known = new Set(currentIds);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of requestedIds) {
    if (!known.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return [...ordered, ...currentIds.filter((id) => !seen.has(id))];
}

export function slugifyBotName(raw: string, fallbackId?: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (cleaned) return cleaned;
  const suffix = String(fallbackId ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8) || "bot";
  return `bot-${suffix}`;
}

const portrait = z.enum(portraitChoices);
const avatar = z.enum(avatarPresetIds);
const botId = z.string().regex(/^[0-9a-f-]{36}$/);
const shortId = z.string().min(1).max(160);
const name = z.string().trim().min(1).max(80);
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,79}$/);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
export function normalizeBotTarget(value: unknown): string {
  return String(value ?? "").trim().replace(/^#+/, "").trim().toLowerCase();
}

const botTargetInput = z.string().transform(normalizeBotTarget).pipe(z.string().min(1).max(100));
const workingDirectory = z.string().trim().min(1).max(4096);
const rolePromptInput = z.string().trim().max(4000);

export const botAgentConfig = z.object({
  provider: shortId,
  model: shortId.optional(),
  thinkingOptionId: shortId.optional(),
  modeId: shortId.optional(),
  useForRollover: z.literal(true).optional(),
});
export type BotAgentConfig = z.infer<typeof botAgentConfig>;

export const botRolloverSchema = z.object({
  enabled: z.boolean(),
  lastRolledOverAt: z.string().nullable().optional(),
});
export type BotRollover = z.infer<typeof botRolloverSchema>;

export const rolloverTimelineDataSchema = z.object({
  direction: z.enum(["continued", "archived"]),
  botId: z.string(),
  botName: z.string(),
  reason: z.enum(["threshold", "manual", "overflow", "closed"]),
  previousAgentId: z.string().nullable().optional(),
  nextAgentId: z.string().nullable().optional(),
  hostId: z.string(),
  handoffTurns: z.number().int().min(0).default(0),
  turns: z.array(z.object({ user: z.string(), assistant: z.string().min(1) })).max(4).optional(),
  latestAnswerSeqs: z.array(z.number().int().nonnegative()).nonempty().optional(),
  resumed: z.boolean().optional(),
  wrapUpSummary: z.string().nullable().optional(),
  usageUsedTokens: z.number().nullable().optional(),
  usageMaxTokens: z.number().nullable().optional(),
  rolledOverAt: z.string(),
});
export type RolloverTimelineData = z.infer<typeof rolloverTimelineDataSchema>;

export const botLookSchema = z.object({
  json: z.string().max(64_000).refine((value) => {
    try {
      const look: unknown = JSON.parse(value);
      return !!look && typeof look === "object" && !Array.isArray(look);
    } catch {
      return false;
    }
  }),
  png: z.base64().max(1_500_000).refine((value) => {
    // Fixed PNG signature, 13-byte IHDR and 512 × 512 dimensions.
    return value.startsWith("iVBORw0KGgoAAAANSUhEUgAAAgAAAAIA");
  }),
});
export type BotLook = z.infer<typeof botLookSchema>;

export const botProfile = z.object({
  name,
  portrait: portrait.optional(),
  color: color.optional(),
  avatar: avatar.nullable().optional(),
  // Main color of the character; null/absent keeps the character's own color.
  avatarColor: color.nullable().optional(),
  cwd: workingDirectory.optional(),
  agentConfig: botAgentConfig.nullable().optional(),
  rolePrompt: rolePromptInput.nullable().optional(),
  rollover: botRolloverSchema.optional(),
});
export type BotProfileInput = z.infer<typeof botProfile>;

export const botProfileUpdate = botProfile.partial();
export type BotProfileUpdate = z.infer<typeof botProfileUpdate>;

export const botSchema = z.object({
  id: botId,
  slug,
  name,
  portrait,
  color,
  avatar: avatar.optional(),
  avatarColor: color.optional(),
  look: botLookSchema.optional(),
  cwd: workingDirectory,
  workspaceId: shortId.nullable().optional(),
  agentId: shortId.nullable().optional(),
  agentConfig: botAgentConfig.nullable().optional(),
  memoryFile: z.string().min(1).max(120),
  rolePrompt: z.string().max(4000).optional(),
  rollover: botRolloverSchema.optional(),
  resolvedAgentId: shortId.nullable().optional(),
});
export type Bot = z.infer<typeof botSchema>;

const agentRef = z.object({
  kind: z.literal("agent"),
  id: shortId,
  hostId: shortId,
  key: z.string(),
});

export const chatIdSchema = z.string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)
  .transform((value) => value.toLowerCase());
export const botChatSchema = z.object({
  chatId: z.string(),
  agentId: z.string(),
  title: z.string(),
  updatedAt: z.number(),
  // Only on archived chats (listArchivedChats, archiveChat).
  archivedAt: z.number().optional(),
});
export type BotChat = z.infer<typeof botChatSchema>;
export const CHAT_TITLE_MAX = 120;
const chatTitleInput = z.string().max(200);

/** A chat title as stored: whitespace collapsed, trimmed and cut to CHAT_TITLE_MAX; "" when blank. */
export function cleanChatTitle(raw: string | null | undefined): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, CHAT_TITLE_MAX).trim();
}

/**
 * What a profile model or thinking change did to the bot's running canonical agent. The profile
 * itself is always saved first and is the default for new chats and new canonical agents.
 * - applied: the canonical agent runs the new model/thinking from its next turn.
 * - unchanged: it already did.
 * - no_agent: there is no canonical agent yet; the next one is created with the profile.
 * - archived: the canonical agent is archived and keeps its own config when restored.
 * - provider_mismatch: the profile names another provider; never switched live.
 * - unsupported: the daemon cannot change model/thinking on a live agent.
 * - partial / failed: what `applied` lists took effect, what `failed` lists did not.
 */
export const botLiveConfigResultSchema = z.object({
  status: z.enum(["applied", "unchanged", "no_agent", "archived", "provider_mismatch", "unsupported", "partial", "failed"]),
  agentId: z.string().optional(),
  applied: z.array(z.enum(["model", "thinking"])).optional(),
  failed: z.array(z.enum(["model", "thinking"])).optional(),
  error: z.string().optional(),
});
export type BotLiveConfigResult = z.infer<typeof botLiveConfigResultSchema>;

const labeledOption = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

const agentOptions = z.object({
  providers: z.array(z.string()).optional(),
  models: z.array(labeledOption.extend({
    isDefault: z.boolean().optional(),
    thinkingOptions: z.array(labeledOption).optional(),
  })).optional(),
  modes: z.array(labeledOption).optional(),
});
export type BotAgentOptions = z.infer<typeof agentOptions>;

const uploadedAttachment = z.object({
  type: z.literal("uploaded_file"),
  id: shortId,
  fileName: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().positive().max(8 * 1024 * 1024),
  path: z.string().min(1).max(4096),
  role: z.literal("image").optional(),
});

export const activeTurnBehaviorSchema = z.enum(["queue", "steer"]);
export type BotActiveTurnBehavior = z.infer<typeof activeTurnBehaviorSchema>;

export const sendToBotRpc = defineRpc({
  name: "send-to-bot",
  input: z.object({
    id: botId,
    messageId: z.uuid(),
    text: z.string().max(1_000_000),
    activeTurnBehavior: activeTurnBehaviorSchema.optional(),
    images: z.array(z.object({
      data: z.string().min(1).max(12_000_000),
      mimeType: z.string().max(120),
    })).max(10).optional(),
    attachments: z.array(uploadedAttachment).max(10).optional(),
  }).refine(({ text, images, attachments }) => Boolean(text.trim() || images?.length || attachments?.length)),
  output: z.object({
    accepted: z.boolean().optional(),
    agentId: shortId.optional(),
    effectiveBehavior: activeTurnBehaviorSchema.optional(),
    deliveryStatus: z.enum(["sent", "steered", "queued"]).optional(),
    error: z.string().optional(),
  }),
});

export const botQueuedItemSchema = z.object({
  id: shortId,
  seq: z.number().int(),
  enqueuedAt: z.string(),
  text: z.string(),
  attachmentCount: z.number().int().min(0),
  attachmentNames: z.array(z.string()),
  held: z.boolean(),
  state: z.string(),
  senderKind: z.string(),
  editable: z.boolean(),
  deletable: z.boolean().optional(),
  steerable: z.boolean(),
});
export type BotQueuedItem = z.infer<typeof botQueuedItemSchema>;

export const botQueueRpc = defineRpc({
  name: "bot-queue",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list"), id: botId }),
    z.object({ op: z.literal("delete"), id: botId, messageId: shortId }),
    z.object({
      op: z.literal("edit"),
      id: botId,
      messageId: shortId,
      text: z.string().max(1_000_000),
      newMessageId: shortId.optional(),
    }),
    z.object({ op: z.literal("steer"), id: botId, messageId: shortId }),
  ]),
  output: z.object({
    agentId: shortId.optional(),
    held: z.boolean().optional(),
    isRollingOver: z.boolean().optional(),
    canSteerNow: z.boolean().optional(),
    items: z.array(botQueuedItemSchema).optional(),
    withdrawn: z.boolean().optional(),
    edited: z.boolean().optional(),
    promoted: z.boolean().optional(),
    newMessageId: shortId.optional(),
    reason: z.string().nullable().optional(),
    restored: z.boolean().optional(),
    restoredText: z.string().optional(),
    error: z.string().optional(),
  }),
});

export type SendToBotInput = z.infer<typeof sendToBotRpc.input>;

export const photoPreviewSchema = z.object({
  id: shortId,
  sourceName: z.string().min(1).max(255),
  fileName: z.string().min(1).max(255),
  data: z.string().min(1).max(131_072),
});
export type PhotoPreview = z.infer<typeof photoPreviewSchema>;

const photoUploadSchema = uploadedAttachment.pick({ id: true, fileName: true, mimeType: true, size: true });
export type PhotoUpload = z.infer<typeof photoUploadSchema>;

export const photoPreviewsRpc = defineRpc({
  name: "photo-previews",
  input: z.object({
    id: botId,
    messageId: shortId,
    attachmentId: shortId.optional(),
    uploads: photoUploadSchema.array().max(6).optional(),
    files: z.array(z.string().regex(/^[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|webp)$/)).max(6).optional(),
  }),
  output: z.object({ photos: z.array(photoPreviewSchema).max(6).optional(), error: z.string().optional() }),
});

/** An original photo (at most 8 MB) behind a chat preview, read from where the daemon keeps it. */
export const photoOriginalSchema = z.object({
  id: shortId,
  fileName: z.string().min(1).max(255),
  mimeType: z.enum(["image/jpeg", "image/png", "image/gif", "image/webp"]),
  data: z.string().min(1).max(Math.ceil((8 * 1024 * 1024) / 3) * 4),
});
export type PhotoOriginal = z.infer<typeof photoOriginalSchema>;

export const photoOriginalRpc = defineRpc({
  name: "photo-original",
  input: z.object({
    id: botId,
    // The chat message the preview is in. Without it (older apps) no original is served.
    messageId: shortId.optional(),
    // A worker chat of this bot: the photo is looked up in that worker's own timeline.
    workerId: shortId.optional(),
    // A personal chat of this bot: the photo is looked up in that chat's own timeline (with
    // workerId, a worker that chat started). Absent means the bot's canonical chat.
    chatId: chatIdSchema.optional(),
    upload: photoUploadSchema.optional(),
    file: z.string().regex(/^[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|webp)$/).optional(),
  }).refine((input) => Boolean(input.upload) !== Boolean(input.file), "Pass exactly one of upload or file"),
  output: z.object({ photo: photoOriginalSchema.optional(), error: z.string().optional() }),
});

export const botRpc = defineRpc({
  name: "bots",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("create"), profile: botProfile, look: botLookSchema.optional() }),
    z.object({ op: z.literal("update"), id: botId, profile: botProfileUpdate }),
    z.object({ op: z.literal("set-look"), id: botId, look: botLookSchema }),
    z.object({ op: z.literal("delete"), id: botId }),
    z.object({ op: z.literal("open"), id: botId }),
    z.object({ op: z.literal("listChats"), id: botId }),
    z.object({ op: z.literal("createChat"), id: botId, chatId: chatIdSchema, title: chatTitleInput.optional() }),
    z.object({ op: z.literal("openChat"), id: botId, chatId: chatIdSchema }),
    z.object({ op: z.literal("renameChat"), id: botId, chatId: chatIdSchema, title: chatTitleInput }),
    z.object({ op: z.literal("archiveChat"), id: botId, chatId: chatIdSchema }),
    z.object({ op: z.literal("restoreChat"), id: botId, chatId: chatIdSchema }),
    z.object({ op: z.literal("listArchivedChats"), id: botId }),
    z.object({ op: z.literal("reorder"), ids: z.array(botId).max(500) }),
    z.object({
      op: z.literal("newSession"),
      id: botId.optional(),
      agentId: shortId.optional(),
      wrapUp: z.literal(true).refine(() => MANUAL_ROLLOVER_ENABLED, "Manual rollover is disabled."),
    }),
    z.object({
      op: z.literal("reloadIdleBots"),
      slugs: z.array(slug).optional(),
    }),
    z.object({
      op: z.literal("agent-options"),
      cwd: workingDirectory.optional(),
      config: botAgentConfig.optional(),
    }),
  ]),
  output: z.object({
    bots: z.array(botSchema).optional(),
    bot: botSchema.optional(),
    agent: agentRef.optional(),
    chats: z.array(botChatSchema).optional(),
    chat: botChatSchema.optional(),
    // Only on an update that sets agentConfig.
    liveConfig: botLiveConfigResultSchema.optional(),
    agentOptions: agentOptions.optional(),
    reloaded: z.array(z.string()).optional(),
    skipped: z.array(z.string()).optional(),
    error: z.string().optional(),
  }),
});


export const botChanges = defineSubscription({
  name: "bot-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

/**
 * Pushed after a change is persisted, so clients refetch only what `reason` names (no polling).
 * - chats: a personal chat was created, renamed, archived or restored (bot-changes fires too).
 * - recency: a canonical or personal chat finished a turn (`chatId` null for the canonical chat).
 * - projects: a project or a chat's project assignment changed (`botId` null unless one chat moved).
 */
export const chatChanges = defineSubscription({
  name: "chat-changes",
  input: z.object({}),
  event: z.object({
    changed: z.literal(true),
    reason: z.enum(["chats", "recency", "projects"]),
    botId: z.string().nullable(),
    chatId: z.string().nullable(),
  }),
});
export type ChatChange = { reason: "chats" | "recency" | "projects"; botId: string | null; chatId: string | null };

// Push to every Paseo client (phone via Expo). Called by VPS scripts (briefings, alerts)
// through the daemon client: invokePluginRpc("nexus-bots", "notify", input).
export const PUSH_BODY_MAX = 900;
export const notifyRpc = defineRpc({
  name: "notify",
  input: z.object({
    title: z.string().trim().min(1).max(120),
    body: z.string().max(20000),
    // Same key within 60 s is dropped by Paseo as a duplicate.
    key: z.string().min(1).max(200).optional(),
    // Optional bot slug or name. The channel key is retained for existing notification callers.
    channel: botTargetInput.optional(),
    // Optional bot slug or name shown as the author. Set only for an explicit bot post.
    author: botTargetInput.optional(),
  }),
  output: z.object({
    status: z.enum(["sent", "deduplicated", "rate_limited"]).optional(),
    error: z.string().optional(),
  }),
});

export function nativeTurnPushBody(text: string | null | undefined): string {
  const plain = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?(\[([^\]]*)\])\([^)]*\)/g, "$2")
    .replace(/[*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "Finished working.";
  return plain.length > 220 ? `${plain.slice(0, 219).trimEnd()}…` : plain;
}

export function pushBody(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > PUSH_BODY_MAX ? trimmed.slice(0, PUSH_BODY_MAX - 1).trimEnd() + "…" : trimmed;
}

export type DropdownOption = { value: string; label: string };

export function buildDropdownChoices(
  items: readonly { id: string; label?: string }[],
  fallbackLabel: string,
): DropdownOption[] {
  const used = new Set<string>([fallbackLabel.trim().toLowerCase()]);
  const seenValues = new Set<string>([""]);
  const choices: DropdownOption[] = [{ value: "", label: fallbackLabel }];

  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.id || seenValues.has(item.id)) continue;
    const key = (item.label?.trim() || item.id).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (const item of items) {
    if (!item.id || seenValues.has(item.id)) continue;
    seenValues.add(item.id);
    const rawLabel = item.label?.trim() || item.id;
    const key = rawLabel.toLowerCase();
    const needsId = used.has(key) || (counts.get(key) ?? 0) > 1;
    let label = needsId && rawLabel.toLowerCase() !== item.id.toLowerCase()
      ? `${rawLabel} (${item.id})`
      : rawLabel;
    if (used.has(label.toLowerCase())) {
      label = `${rawLabel} (${item.id})`;
    }
    used.add(label.toLowerCase());
    choices.push({ value: item.id, label });
  }
  return choices;
}

export const workerOutcomesRpc = defineRpc({
  name: "worker-outcomes",
  input: z.object({ ids: z.array(shortId).max(100) }),
  output: z.object({ outcomes: z.record(shortId, z.enum(["completed", "canceled", "failed"])) }),
});

export const botWorkerOwnershipSchema = z.object({
  workerId: shortId,
  botId,
  originParentAgentId: shortId,
  detachedAt: z.number().nullable().optional(),
  updatedAt: z.number(),
});
export type BotWorkerOwnership = z.infer<typeof botWorkerOwnershipSchema>;

export const botWorkersRpc = defineRpc({
  name: "bot-workers",
  input: z.object({
    botId: botId.optional(),
    includeArchived: z.boolean().optional(),
  }),
  output: z.object({
    workers: z.array(botWorkerOwnershipSchema).optional(),
    error: z.string().optional(),
  }),
});
