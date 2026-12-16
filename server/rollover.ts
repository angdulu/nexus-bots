import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool, type PluginHookEvents } from "@getpaseo/plugin/server";
import { z } from "zod";
import { normalizeBotTarget, type BotActiveTurnBehavior, type BotQueuedItem, type SendToBotInput } from "../shared/bots.ts";
import { appendRolloverItem, buildRolloverCardData, readHandoffTimeline, saveSessionHandoff } from "./handoff.ts";
import {
  HANDOFF_MAX_TURNS,
  MEMORY_SOFT_CAP_BYTES,
  clearHandoffFile,
  matchNativeBotForOpen,
  resolveBotMemoryPath,
} from "./memory.ts";
import {
  archiveNativeBotAgent,
  createNativeBotAgent,
  extractAgentConfigFromSnapshot,
  isChatAgent,
  isGroupAgent,
  isSecondaryAgent,
  isOwnedNativeAgent,
  openOrCreateNativeAgent,
  type NativeWorkspaceMode,
  type PaseoClient,
} from "./native-bots.ts";
import { createRolloverStore, ROLLOVER_STATE_TTL_MS } from "./rollover-store.ts";
import { createWorkerOwnershipStore, type WorkerOwnershipStore } from "./worker-ownership.ts";
import { writeJsonAtomic, type StoredBot } from "./store.ts";
import {
  extractCompletedTurnsFromTimeline,
  extractPromptText,
  hasMessageIdPrefix,
  isSyntheticRolloverMessage,
  type RawTimelineEntry,
} from "../shared/rollover-turns.ts";

export const COMPACT_MESSAGE_PREFIX = "system:gemini-compact:";
export const STANDARD_WINDOW_MAX_TOKENS = 200_000;
export const STANDARD_WINDOW_RATIO = 0.78;
export const LARGE_WINDOW_RATIO = 0.80;
export const LARGE_WINDOW_CAP_TOKENS = 200_000;
export const ROLLOVER_HARD_CEILING_RATIO = 0.90;
export const LARGE_WINDOW_HARD_CEILING_TOKENS = 230_000;
export const RECENT_CHILD_ACTIVITY_MS = 30 * 60 * 1000;
const HANDOVER_MESSAGE_LIMIT = 4_000;
type FinishedTurn = PluginHookEvents["agent.turn.after"];

export const DEFAULT_ROLLOVER_DEBOUNCE_MS = 5_000;
export const DEFAULT_ROLLOVER_COOLDOWN_MS = 30 * 60 * 1000;
export const DEFAULT_WRAPUP_TIMEOUT_MS = 180_000;
export const ROLLOVER_WRAPUP_PREFIX = "system:rollover:wrapup:";
// Export skips system:* turns entirely. The unanswered original has no exportable reply.
export const ROLLOVER_RESUME_PREFIX = "rollover:resume:";
export { buildRolloverCardData, ROLLOVER_CARD_MAX_BYTES } from "./handoff.ts";

// Matches the provider errors that signal context overflow.
export const OVERFLOW_PATTERN = /prompt is too long|context[_ ]length[_ ]exceeded|exceeds? the (model'?s? )?(maximum )?context|context window|maximum context length|input token count|too many (input )?tokens|ran out of room/i;

export const QUOTA_OR_AUTH_PATTERN = /quota|rate[_ -]?limit|\b429\b|too many requests|usage limit|credit|billing|exhausted|overloaded|capacity|unauthenticated|unauthorized|\b401\b|\b403\b|auth(?:entication)?\s+(?:failed|expired|error)|token expired|login required/i;

export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return OVERFLOW_PATTERN.test(message);
}

export function isQuotaOrAuthError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return QUOTA_OR_AUTH_PATTERN.test(message);
}

/**
 * Context thresholds:
 * - <= 200K context window: 78% of max tokens
 * - > 200K context window (e.g. 1M): whichever comes first, 80% of max tokens or 200,000 tokens
 */
export function computeRolloverThreshold(maxTokens: number): number | null {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;
  if (maxTokens <= STANDARD_WINDOW_MAX_TOKENS) {
    return Math.floor(maxTokens * STANDARD_WINDOW_RATIO);
  }
  return Math.min(Math.floor(maxTokens * LARGE_WINDOW_RATIO), LARGE_WINDOW_CAP_TOKENS);
}

export function computeRolloverHardCeiling(maxTokens: number): number | null {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;
  const ceiling = Math.floor(maxTokens * ROLLOVER_HARD_CEILING_RATIO);
  return maxTokens <= STANDARD_WINDOW_MAX_TOKENS
    ? ceiling
    : Math.min(ceiling, LARGE_WINDOW_HARD_CEILING_TOKENS);
}

export type RolloverUsageEvaluation = {
  shouldRollover: boolean;
  thresholdTokens: number | null;
  usedTokens: number | null;
  maxTokens: number | null;
  usageRatio: number | null;
};

export function evaluateRolloverUsage(
  usedTokens: number | null | undefined,
  maxTokens: number | null | undefined,
): RolloverUsageEvaluation {
  const validMax = typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : null;
  const thresholdTokens = validMax !== null ? computeRolloverThreshold(validMax) : null;
  const validUsed = typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0 ? usedTokens : null;
  if (validUsed === null || validMax === null || thresholdTokens === null) {
    return {
      shouldRollover: false,
      thresholdTokens,
      usedTokens: validUsed,
      maxTokens: validMax,
      usageRatio: null,
    };
  }
  return {
    shouldRollover: validUsed >= thresholdTokens,
    thresholdTokens,
    usedTokens: validUsed,
    maxTokens: validMax,
    usageRatio: validUsed / validMax,
  };
}

export function buildWrapUpPrompt(bot: Pick<StoredBot, "name" | "slug">, memoryPath: string): string {
  return [
    `[Session Rollover Wrap-up for ${bot.name}]`,
    "Your context window is ready to roll over to a fresh session.",
    "Save ONLY the minimum needed before the new session starts:",
    `1. Using the \`bot_memory\` tool, update your private bot memory (\`${memoryPath}\`) with active/unfinished threads and continuity context for this conversation (preserve any \`## Role & Tone\` section; stay under ${MEMORY_SOFT_CAP_BYTES} bytes).`,
    "2. If this conversation produced a confirmed durable decision, fact, or status change that belongs in shared long-term memory, save it to the right `nexus/` page per `AGENTS.md` and `nexus/schema.md` §4.6 step 8 (do not delete/rename pages or edit admissions prose without approval).",
    "3. For each delegated worker, record its Paseo agent ID, task, status, and any verification, reporting, or follow-up still owed in private bot memory.",
    "4. Reply in one short line stating what was saved (or 'Nothing new to save.').",
  ].join("\n");
}

function findFailedPrompt(entries: readonly RawTimelineEntry[], turnId: string | null) {
  const prompt = entries.findLast(({ item }) => extractPromptText(item).isPrompt);
  if (!prompt || (turnId !== null && prompt.turnId !== turnId)) return null;
  return prompt;
}

type BotStoreHandle = {
  paths: {
    dir: string;
    file: string;
    memoryDir: string;
    handoffsDir: string;
  };
  list(): Promise<StoredBot[]>;
  get(id: string): Promise<StoredBot>;
  findByAgentId(agentId: string): Promise<StoredBot | undefined>;
  bind(
    id: string,
    binding: { workspaceId?: string | null; agentId?: string | null; lastRolledOverAt?: string | null },
  ): Promise<StoredBot>;
};

export type RolloverControllerOptions = {
  debounceMs?: number;
  cooldownMs?: number;
  wrapUpTimeoutMs?: number;
  now?: () => number;
  workspaceMode?: NativeWorkspaceMode;
};

type AgentSnapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoClient["agents"]["ref"]>["refresh"]>>>["agent"];

function isDisallowedAgent(snap: AgentSnapshot, bot: Pick<StoredBot, "id">): boolean {
  const extra = snap as AgentSnapshot & { internal?: boolean; parentAgentId?: string | null };
  if (snap.archivedAt || snap.background || extra.internal || extra.parentAgentId) return true;
  if (!isOwnedNativeAgent(snap, bot)) return true;
  // Personal chats and group members must stay outside the canonical lifecycle on rollback.
  if (isSecondaryAgent(snap)) return true;
  const labels = snap.labels ?? {};
  if (labels["paseo.parent-agent-id"]) return true;
  // Keep historical linked chats out of the bot lifecycle even if their bot ID matches.
  if (labels["discord-channel"] || labels["discord-parent"] || labels["discord-parent-channel"]) return true;
  if (labels["nexus-job"] || labels["paseo.schedule-id"]) return true;
  return false;
}

function isBusy(agent: AgentSnapshot): boolean {
  return agent.status === "running" || agent.status === "initializing" || Boolean(agent.pendingPermissions?.length);
}

type RolloverReason = "threshold" | "manual" | "overflow";

function agentParentId(agent: { parentAgentId?: string | null; labels?: Record<string, unknown> }): string | null {
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) return agent.parentAgentId.trim();
  const label = agent.labels?.["paseo.parent-agent-id"];
  return typeof label === "string" && label.trim() ? label.trim() : null;
}

async function hasBlockingChild(
  paseo: PaseoClient,
  parentAgentId: string,
  nowMs: number,
  reason: RolloverReason,
  ownedDetachedIds?: ReadonlySet<string>,
): Promise<boolean> {
  let cursor: string | undefined;
  do {
    // Must pass includeBackground: true so agents in background bot workspaces are returned.
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
    for (const { agent } of page.entries) {
      if (agent.archivedAt) continue;
      const parent = agentParentId(agent as typeof agent & { parentAgentId?: string | null });
      const isDirectChild = parent === parentAgentId;
      const isDetachedOwned = !parent && Boolean(ownedDetachedIds?.has(agent.id));
      if (!isDirectChild && !isDetachedOwned) continue;
      if (isBusy(agent)) return true;
      if (reason === "manual" || isDetachedOwned) continue;
      // Paseo updates updatedAt for terminal turn events and exposes it in the agent list.
      const ageMs = nowMs - Date.parse(agent.updatedAt);
      if (ageMs >= 0 && ageMs < RECENT_CHILD_ACTIVITY_MS) return true;
    }
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
  return false;
}

type QueueListItem = Awaited<ReturnType<NonNullable<ReturnType<PaseoClient["agents"]["ref"]>["queue"]>["list"]>>["items"][number];

const UNSUPPORTED_QUEUE_ERROR_PATTERN = /not supported|not implemented|unknown method|unsupported|method not found/i;
const LEADING_SLASH_COMMAND_PATTERN = /^\/[A-Za-z0-9_-]+(?:\s|$)/;
const CODEX_SKILL_MENTION_PATTERN = /(?:^|\s)\$[A-Za-z0-9_-]+/;

export function isUnsafeSteerPrompt(text: string, provider?: string | null): boolean {
  const trimmed = text.trim();
  if (LEADING_SLASH_COMMAND_PATTERN.test(trimmed)) return true;
  const normalizedProvider = (provider ?? "").trim().toLowerCase();
  if ((normalizedProvider === "codex" || normalizedProvider.startsWith("codex/")) &&
      CODEX_SKILL_MENTION_PATTERN.test(trimmed)) {
    return true;
  }
  return false;
}

export function canSafelySteerSnapshot(
  snap: (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null | undefined,
  text?: string,
  options?: { isRollingOver?: boolean },
): boolean {
  if (options?.isRollingOver) return false;
  if (!snap || snap.archivedAt) return false;
  if (snap.status !== "running") return false;
  if (!snap.activeTurn?.turnId) return false;
  if (snap.capabilities?.supportsActiveTurnSteering !== true) return false;
  if ((snap.pendingPermissions?.length ?? 0) > 0) return false;
  if (snap.attentionReason === "permission") return false;
  if (typeof text === "string" && isUnsafeSteerPrompt(text, snap.provider)) return false;
  return true;
}

type QueueInspection =
  | { status: "ok"; held: boolean; items: readonly QueueListItem[] }
  | { status: "unsupported" }
  | { status: "error"; error: unknown };

async function inspectQueue(ref: ReturnType<PaseoClient["agents"]["ref"]>): Promise<QueueInspection> {
  const queueHandle = ref.queue;
  if (!queueHandle || typeof queueHandle.list !== "function") return { status: "unsupported" };
  try {
    const state = await queueHandle.list();
    return { status: "ok", held: Boolean(state?.held), items: state?.items ?? [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (UNSUPPORTED_QUEUE_ERROR_PATTERN.test(message)) {
      return { status: "unsupported" };
    }
    return { status: "error", error };
  }
}

async function hasQueuedMessages(ref: ReturnType<PaseoClient["agents"]["ref"]>): Promise<boolean> {
  const inspected = await inspectQueue(ref);
  if (inspected.status === "unsupported") return false;
  // Conservative on transient inspection errors: assume non-empty so rollover/reload never races a hidden queue.
  if (inspected.status === "error") return true;
  return inspected.items.length > 0;
}

function isEditableQueuedItem(item: QueueListItem): boolean {
  if (item.state !== "queued") return false;
  if (item.providerSwitch) return false;
  if (item.id.startsWith(ROLLOVER_WRAPUP_PREFIX)) return false;
  return item.sender?.kind === "user";
}

/**
 * Paseo's `promoteInQueue` promotes EVERY queued item at index <= targetIndex (human, agent_message,
 * agent_notification, etc.) and releases them as one steered batch. To never steer unrelated messages,
 * only the first waiting (`state === "queued"`) item in the queue is eligible for "Steer now".
 */
function isHeadQueuedItem(items: readonly QueueListItem[], targetIndex: number): boolean {
  if (targetIndex < 0 || targetIndex >= items.length) return false;
  if (items[targetIndex].state !== "queued") return false;
  for (let i = 0; i < targetIndex; i += 1) {
    if (items[i].state === "queued") return false;
  }
  return true;
}

function isSteerableQueuedItem(
  items: readonly QueueListItem[],
  targetIndex: number,
  provider?: string | null,
): boolean {
  if (!isHeadQueuedItem(items, targetIndex)) return false;
  const item = items[targetIndex];
  if (!isEditableQueuedItem(item)) return false;
  if (isUnsafeSteerPrompt(item.text ?? "", provider)) return false;
  return true;
}

function toBotQueuedItems(
  items: readonly QueueListItem[],
  snap: (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null | undefined,
  isRollingOver: boolean,
): BotQueuedItem[] {
  const baseSteerable = canSafelySteerSnapshot(snap, undefined, { isRollingOver });
  const lastIndex = items.length - 1;
  return items.map((item, index) => {
    const rawAttachments = Array.isArray(item.attachments) ? item.attachments : [];
    const attachmentNames = rawAttachments.map((att) => {
      if (att && typeof att === "object" && "fileName" in att && typeof (att as { fileName?: unknown }).fileName === "string") {
        return (att as { fileName: string }).fileName;
      }
      return "Attachment";
    });
    const deletable = !isRollingOver && isEditableQueuedItem(item);
    // Without an atomic in-place daemon edit RPC, only the tail queued item can be edited
    // without touching or reordering unrelated messages.
    const editable = deletable && index === lastIndex;
    const steerable = deletable && baseSteerable && isSteerableQueuedItem(items, index, snap?.provider);
    return {
      id: item.id,
      seq: item.seq,
      enqueuedAt: item.enqueuedAt,
      text: item.text ?? "",
      attachmentCount: rawAttachments.length,
      attachmentNames,
      held: Boolean(item.held),
      state: item.state,
      senderKind: item.sender?.kind ?? "unknown",
      editable,
      deletable,
      steerable,
    };
  });
}

function deterministicUuid(namespace: string, parts: readonly string[]): string {
  const bytes = createHash("sha256").update(JSON.stringify([namespace, ...parts])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function reconcileMessagePresence(
  ref: ReturnType<PaseoClient["agents"]["ref"]>,
  messageId: string,
): Promise<"present" | "absent" | "unknown"> {
  const inspected = await inspectQueue(ref);
  if (inspected.status === "ok" && inspected.items.some((item) => item.id === messageId)) {
    return "present";
  }
  if (inspected.status === "error") {
    return "unknown";
  }
  try {
    const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
    const entries = (page?.entries ?? []) as readonly RawTimelineEntry[];
    const inTimeline = entries.some((entry) => {
      const item = entry.item as { type?: string; messageId?: string; clientMessageId?: string } | undefined;
      return item?.type === "user_message"
        && (item.messageId === messageId || item.clientMessageId === messageId);
    });
    return inTimeline ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

async function resolveContextUsage(
  paseo: PaseoClient,
  snap: AgentSnapshot,
): Promise<{ usedTokens: number | null; maxTokens: number | null }> {
  const used = snap.lastUsage?.contextWindowUsedTokens;
  let max = snap.lastUsage?.contextWindowMaxTokens;
  const validUsed = typeof used === "number" && Number.isFinite(used) && used > 0 ? used : null;
  if (validUsed === null) {
    return { usedTokens: null, maxTokens: typeof max === "number" && max > 0 ? max : null };
  }

  if (!(typeof max === "number" && Number.isFinite(max) && max > 0)) {
    try {
      const catalog = await paseo.providers.listModels(snap.provider, { cwd: snap.cwd });
      const models = (catalog?.models ?? []) as readonly {
        id: string;
        aliases?: readonly string[];
        isDefault?: boolean;
        contextWindowMaxTokens?: number;
      }[];
      const matched = snap.model
        ? models.find((m) => m.id === snap.model || m.aliases?.includes(snap.model!))
        : models.find((m) => m.isDefault);
      if (matched && typeof matched.contextWindowMaxTokens === "number" && matched.contextWindowMaxTokens > 0) {
        max = matched.contextWindowMaxTokens;
      }
    } catch {
      // Missing model window metadata: skip rollover and rely on CLI auto-compact.
    }
  }

  return {
    usedTokens: validUsed,
    maxTokens: typeof max === "number" && Number.isFinite(max) && max > 0 ? max : null,
  };
}

/**
 * Restores an archived agent with its own provider session. Kept here because this module
 * owns every agent reload; personal chats use it to resume without touching other sessions.
 */
export async function restoreArchivedAgent(ref: Pick<ReturnType<PaseoClient["agents"]["ref"]>, "reload">): Promise<boolean> {
  const restored = (await ref.reload().catch(() => null))?.agent;
  return Boolean(restored && !restored.archivedAt);
}

export function createRolloverController(deps: {
  storeReady: Promise<BotStoreHandle>;
  dataPath: Promise<string>;
  workerOwnership?: WorkerOwnershipStore;
  rememberPhotos?: (input: SendToBotInput) => Promise<void>;
  currentHostId: (paseo: PaseoClient) => Promise<string>;
  notify: () => void;
  options?: RolloverControllerOptions;
  /** Durable personal chat binding lookup; such agents are never redirected or archived as stale. */
  readyChatOwner?: (agentId: string) => Promise<string | undefined>;
  isChatAgent?: (agentId: string) => Promise<boolean>;
}) {
  const debounceMs = deps.options?.debounceMs ?? DEFAULT_ROLLOVER_DEBOUNCE_MS;
  const cooldownMs = deps.options?.cooldownMs ?? DEFAULT_ROLLOVER_COOLDOWN_MS;
  const wrapUpTimeoutMs = deps.options?.wrapUpTimeoutMs ?? DEFAULT_WRAPUP_TIMEOUT_MS;
  const now = deps.options?.now ?? (() => Date.now());
  const workspaceMode = deps.options?.workspaceMode;

  const rollingOver = new Set<string>();
  const openingBots = new Map<string, ReturnType<typeof openNativeBot>>();
  const deferredRollover = new Set<string>();
  const cooldownUntil = new Map<string, number>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const recovery = createRolloverStore(deps.dataPath);
  const workerOwnership = deps.workerOwnership ?? createWorkerOwnershipStore(deps.dataPath);
  const pendingWork = new Map<string, Promise<unknown>>();
  const pendingBotWork = new Map<string, Promise<unknown>>();

  function serializeBot<T>(botId: string, work: () => Promise<T>): Promise<T> {
    const next = (pendingBotWork.get(botId) ?? Promise.resolve()).then(work, work);
    pendingBotWork.set(botId, next);
    return next.finally(() => {
      if (pendingBotWork.get(botId) === next) pendingBotWork.delete(botId);
    });
  }

  type SendToBotOutcome = {
    agentId: string;
    effectiveBehavior: BotActiveTurnBehavior;
    deliveryStatus: "sent" | "steered" | "queued";
  };

  type PromptSource = { sourceAgentId?: string; sourceAgentServerId?: string };

  async function sendToBotDetailed(paseo: PaseoClient, input: SendToBotInput, source?: PromptSource): Promise<SendToBotOutcome> {
    return serializeBot(input.id, () => sendToBoundBot(paseo, input, source));
  }

  async function sendToBoundBot(paseo: PaseoClient, input: SendToBotInput, source?: PromptSource): Promise<SendToBotOutcome> {
    const store = await deps.storeReady;
    const bot = await store.get(input.id);
    const directory = join(await deps.dataPath, "send-receipts");
    const key = createHash("sha256").update(JSON.stringify([bot.id, input.messageId])).digest("hex");
    const file = join(directory, key + ".json");
    let receipt: {
      agentId: string;
      accepted: boolean;
      effectiveBehavior?: BotActiveTurnBehavior;
      deliveryStatus?: "sent" | "steered" | "queued";
    };
    try {
      receipt = JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!bot.agentId) throw new Error("AGENT_UNAVAILABLE");
      receipt = { agentId: bot.agentId, accepted: false };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // Pin the target before sending. A lost reply can only retry against the
      // same agent's Paseo messageId deduplication, even after a rollover.
      await writeJsonAtomic(file, receipt);
    }
    if (!receipt.accepted) {
      if (receipt.agentId !== bot.agentId) throw new Error("BOT_DELIVERY_UNCONFIRMED");
      const ref = paseo.agents.ref(receipt.agentId);
      let effectiveBehavior: BotActiveTurnBehavior = receipt.effectiveBehavior ?? "queue";
      let snap: (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null = null;
      if (!receipt.effectiveBehavior && input.activeTurnBehavior === "steer") {
        snap = ((await ref.refresh().catch(() => null))?.agent ?? null) as
          (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null;
        if (canSafelySteerSnapshot(snap, input.text, { isRollingOver: rollingOver.has(bot.id) })) {
          const inspected = await inspectQueue(ref);
          const queueSafe = inspected.status === "unsupported"
            || (inspected.status === "ok" && inspected.items.length === 0);
          effectiveBehavior = queueSafe ? "steer" : "queue";
        } else {
          effectiveBehavior = "queue";
        }
        // Pin chosen effectiveBehavior before send so any retry after lost ack matches Paseo's request fingerprint.
        receipt = { ...receipt, effectiveBehavior };
        await writeJsonAtomic(file, receipt);
      }
      await ref.send(input.text, {
        messageId: input.messageId,
        activeTurnBehavior: effectiveBehavior,
        images: input.images,
        attachments: input.attachments,
        ...source,
      });
      await deps.rememberPhotos?.(input).catch(() => {
        console.error("Bots could not store photo previews for an accepted message.");
      });
      let deliveryStatus: "sent" | "steered" | "queued" = effectiveBehavior === "steer" ? "steered" : "sent";
      if (effectiveBehavior === "queue") {
        if (!snap && input.activeTurnBehavior !== undefined) {
          snap = ((await ref.refresh().catch(() => null))?.agent ?? null) as
            (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null;
        }
        if (snap && isBusy(snap)) deliveryStatus = "queued";
      }
      receipt = { ...receipt, accepted: true, effectiveBehavior, deliveryStatus };
      await writeJsonAtomic(file, receipt);
    }
    return {
      agentId: receipt.agentId,
      effectiveBehavior: receipt.effectiveBehavior ?? "queue",
      deliveryStatus: receipt.deliveryStatus ?? (receipt.effectiveBehavior === "steer" ? "steered" : "sent"),
    };
  }

  async function sendToBot(paseo: PaseoClient, input: SendToBotInput): Promise<string> {
    return (await sendToBotDetailed(paseo, input)).agentId;
  }

  const sendToBotTool = defineAgentTool({
    name: "send_to_bot",
    description: "Send a message to the current session of another bot by name or slug.",
    input: z.object({ bot: z.string().trim().min(1), message: z.string().min(1) }),
    async execute({ bot: target, message }, { agent, paseo }) {
      const name = normalizeBotTarget(target);
      const store = await deps.storeReady;
      const bots = await store.list();
      const bot = bots.find((bot) => bot.slug === name) ??
        bots.find((bot) => normalizeBotTarget(bot.name) === name);
      if (!bot) return { isError: true, text: `Unknown bot: ${target}` };
      if (!message.trim()) return { isError: true, text: "Message cannot be empty." };
      const result = await sendToBotDetailed(paseo, {
        id: bot.id,
        text: message,
        messageId: randomUUID(),
        activeTurnBehavior: "queue",
      }, { sourceAgentId: agent.id });
      return { text: `Message accepted for ${bot.name}.`, structuredContent: result };
    },
  });

  async function handleStaleBotTurn(
    { agent, turnId }: PluginHookEvents["agent.turn.before"],
    paseo: PaseoClient,
  ): Promise<void> {
    if (!agent?.id || agent.background || agent.parentAgentId || isGroupAgent(agent) ||
        turnId?.startsWith("system:rollover:")) return;
    const store = await deps.storeReady;
    const bots = await store.list();
    if (bots.some((bot) => bot.agentId === agent.id)) return;
    if (await deps.isChatAgent?.(agent.id)) return;

    const ref = paseo.agents.ref(agent.id);
    const snapshot = (await ref.refresh())?.agent;
    if (!snapshot || snapshot.archivedAt) return;
    const bot = matchNativeBotForOpen({
      background: snapshot.background === true,
      purpose: "interactive",
      labels: snapshot.labels ?? {},
      metadata: snapshot.metadata ?? {},
    }, bots);
    if (!bot || isDisallowedAgent(snapshot, bot) || !bot.agentId ||
        rollingOver.has(bot.id) || openingBots.has(bot.id)) return;

    await serializeBot(bot.id, async () => {
      const current = (await ref.refresh())?.agent;
      const binding = await store.get(bot.id);
      if (!current || isDisallowedAgent(current, bot) || !binding.agentId || binding.agentId === agent.id ||
          await recovery.get(agent.id) || await workerOwnership.get(agent.id)) return;

      // The start notification is asynchronous. Only replay prompts tied to this turn.
      const page = turnId ? await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true }) : null;
      const prompts = (page?.entries ?? []).filter((entry) => entry.turnId === turnId);
      let found = false;
      for (const { item, seqStart } of prompts) {
        const peer = item.type === "tool_call" && item.agentMessage?.event === "message" ? item.agentMessage : null;
        if (isSyntheticRolloverMessage(item)) continue;
        const text = peer?.text ?? (item.type === "user_message" ? item.text : "");
        if (!text?.trim()) continue;
        const id = peer && item.type === "tool_call"
          ? item.callId
          : item.type === "user_message" ? item.clientMessageId ?? item.messageId : undefined;
        const key = createHash("sha256").update(JSON.stringify([agent.id, id ?? [turnId, seqStart]])).digest("hex");
        const attribution = peer?.sender.title ?? peer?.sender.id;
        await sendToBoundBot(paseo, {
          id: bot.id,
          text: `[Redirected from the previous session${attribution ? ` · sent by ${attribution}` : ""}]\n${text}`,
          messageId: `nexus-bots:redirect:${key}`,
        }, { sourceAgentId: peer?.sender.id, sourceAgentServerId: peer?.sender.serverId });
        found = true;
      }
      if (!found || await hasQueuedMessages(ref)) return;

      await handOverChildren(paseo, binding, agent.id);
      await archiveNativeBotAgent(paseo, bot, agent.id);
    });
  }

  async function listBotQueue(paseo: PaseoClient, botId: string) {
    const store = await deps.storeReady;
    const bot = await store.get(botId);
    const isRolling = rollingOver.has(bot.id);
    if (!bot.agentId) {
      return {
        agentId: undefined,
        held: false,
        isRollingOver: isRolling,
        canSteerNow: false,
        items: [] as BotQueuedItem[],
      };
    }
    const ref = paseo.agents.ref(bot.agentId);
    const [snapRes, inspected] = await Promise.all([
      ref.refresh().catch(() => null),
      inspectQueue(ref),
    ]);
    if (inspected.status === "error") throw new Error("QUEUE_UNAVAILABLE");
    const snap = (snapRes?.agent ?? null) as
      (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null;
    const rawItems = inspected.status === "ok" ? inspected.items : [];
    const canSteerNow = canSafelySteerSnapshot(snap, undefined, { isRollingOver: isRolling });
    return {
      agentId: bot.agentId,
      held: inspected.status === "ok" ? inspected.held : false,
      isRollingOver: isRolling,
      canSteerNow,
      items: toBotQueuedItems(rawItems, snap, isRolling),
    };
  }

  async function deleteBotQueuedMessage(paseo: PaseoClient, botId: string, messageId: string) {
    return serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (rollingOver.has(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
      if (!bot.agentId) throw new Error("AGENT_UNAVAILABLE");
      const ref = paseo.agents.ref(bot.agentId);
      const inspected = await inspectQueue(ref);
      if (inspected.status !== "ok" || !ref.queue?.withdraw) throw new Error("QUEUE_UNAVAILABLE");
      const existing = inspected.items.find((item) => item.id === messageId);
      if (!existing) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, withdrawn: false, reason: "not_found" };
      }
      if (!isEditableQueuedItem(existing)) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, withdrawn: false, reason: existing.state === "dispatching" ? "already_dispatching" : "not_editable" };
      }
      const res = await ref.queue.withdraw(messageId);
      const latest = await listBotQueue(paseo, botId);
      return {
        ...latest,
        withdrawn: Boolean(res.withdrawn),
        reason: res.withdrawn ? null : (res.reason ?? "already_dispatching"),
      };
    });
  }

  type DurableQueueEditJournal = {
    botId: string;
    agentId: string;
    originalMessageId: string;
    replacementMessageId: string;
    rollbackMessageId: string;
    originalText: string;
    newText: string;
    attachments: unknown[];
    phase: "withdrawing" | "sending_replacement" | "restoring" | "uncertain" | "done";
    updatedAt: number;
  };

  async function queueEditJournalFile(botId: string, messageId: string): Promise<string> {
    const dir = join(await deps.dataPath, "queue-edits");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const key = createHash("sha256").update(JSON.stringify([botId, messageId])).digest("hex");
    return join(dir, `${key}.json`);
  }

  async function readQueueEditJournal(file: string): Promise<DurableQueueEditJournal | null> {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as DurableQueueEditJournal;
      return parsed.phase === "done" ? null : parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async function safeListBotQueue(paseo: PaseoClient, botId: string, fallbackAgentId?: string) {
    return listBotQueue(paseo, botId).catch(() => ({
      agentId: fallbackAgentId,
      held: false,
      isRollingOver: rollingOver.has(botId),
      canSteerNow: false,
      items: [] as BotQueuedItem[],
    }));
  }

  async function editBotQueuedMessage(
    paseo: PaseoClient,
    botId: string,
    messageId: string,
    text: string,
    newMessageId?: string,
  ) {
    return serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (rollingOver.has(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
      if (!bot.agentId) throw new Error("AGENT_UNAVAILABLE");
      const ref = paseo.agents.ref(bot.agentId);
      const journalFile = await queueEditJournalFile(bot.id, messageId);
      const priorJournal = await readQueueEditJournal(journalFile);

      // Reconcile any prior unfinished edit for this message before touching the queue.
      if (priorJournal && priorJournal.agentId === bot.agentId) {
        const repPresence = await reconcileMessagePresence(ref, priorJournal.replacementMessageId);
        if (repPresence === "present") {
          await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: true, newMessageId: priorJournal.replacementMessageId, reason: null };
        }
        const rbPresence = await reconcileMessagePresence(ref, priorJournal.rollbackMessageId);
        if (rbPresence === "present") {
          await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: false, restored: true, reason: "restored", error: "QUEUE_EDIT_FAILED" };
        }
        if (repPresence === "unknown" || rbPresence === "unknown") {
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return {
            ...latest,
            edited: false,
            restored: false,
            newMessageId: priorJournal.replacementMessageId,
            restoredText: priorJournal.originalText,
            reason: "outcome_unconfirmed",
            error: "QUEUE_EDIT_UNCONFIRMED",
          };
        }
        // Confirmed absent from queue & timeline: if the original is also gone (already withdrawn),
        // retry the exact pinned replacementMessageId idempotently rather than generating a fresh ID.
        const origInspected = await inspectQueue(ref);
        if (origInspected.status === "ok" && !origInspected.items.some((i) => i.id === messageId)) {
          if (priorJournal.newText === text) {
            try {
              await ref.send(priorJournal.newText, {
                messageId: priorJournal.replacementMessageId,
                activeTurnBehavior: "queue",
                attachments: priorJournal.attachments as NonNullable<Parameters<typeof ref.send>[1]>["attachments"],
              });
              await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: now() });
              const latest = await safeListBotQueue(paseo, botId, bot.agentId);
              return { ...latest, edited: true, newMessageId: priorJournal.replacementMessageId, reason: null };
            } catch {
              const after = await reconcileMessagePresence(ref, priorJournal.replacementMessageId);
              if (after === "present") {
                await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: now() });
                const latest = await safeListBotQueue(paseo, botId, bot.agentId);
                return { ...latest, edited: true, newMessageId: priorJournal.replacementMessageId, reason: null };
              }
              const latest = await safeListBotQueue(paseo, botId, bot.agentId);
              return {
                ...latest,
                edited: false,
                restored: false,
                newMessageId: priorJournal.replacementMessageId,
                restoredText: priorJournal.originalText,
                reason: after === "unknown" ? "outcome_unconfirmed" : "restore_failed",
                error: after === "unknown" ? "QUEUE_EDIT_UNCONFIRMED" : "QUEUE_EDIT_RESTORE_FAILED",
              };
            }
          }
        }
      }

      const inspected = await inspectQueue(ref);
      if (inspected.status !== "ok" || !ref.queue?.withdraw) throw new Error("QUEUE_UNAVAILABLE");

      const replacementId = newMessageId?.trim() || deterministicUuid("nexus-bots:queue-edit", [bot.id, messageId, text]);
      const rollbackId = deterministicUuid("nexus-bots:queue-rollback", [bot.id, messageId]);

      if (inspected.items.some((item) => item.id === replacementId)) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, edited: true, newMessageId: replacementId, reason: null };
      }

      const targetIndex = inspected.items.findIndex((item) => item.id === messageId);
      if (targetIndex < 0) {
        if ((await reconcileMessagePresence(ref, replacementId)) === "present") {
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: true, newMessageId: replacementId, reason: null };
        }
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, edited: false, reason: "not_found" };
      }

      const target = inspected.items[targetIndex];
      if (!isEditableQueuedItem(target)) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, edited: false, reason: target.state === "dispatching" ? "already_dispatching" : "not_editable" };
      }
      // Never withdraw unrelated trailing messages. Fail closed if this is not the tail queued item.
      if (targetIndex !== inspected.items.length - 1) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, edited: false, reason: "not_tail" };
      }
      const targetAttachments = Array.isArray(target.attachments) ? target.attachments : [];
      if (!text.trim() && targetAttachments.length === 0) {
        throw new Error("EMPTY_MESSAGE");
      }

      // Persist durable pre-withdraw recovery record with pinned stable replacement/rollback IDs.
      let journal: DurableQueueEditJournal = {
        botId: bot.id,
        agentId: bot.agentId,
        originalMessageId: messageId,
        replacementMessageId: replacementId,
        rollbackMessageId: rollbackId,
        originalText: target.text ?? "",
        newText: text,
        attachments: targetAttachments,
        phase: "withdrawing",
        updatedAt: now(),
      };
      await writeJsonAtomic(journalFile, journal);

      let withdrawTarget: Awaited<ReturnType<NonNullable<typeof ref.queue>["withdraw"]>>;
      try {
        withdrawTarget = await ref.queue.withdraw(messageId);
      } catch {
        // Withdraw outcome is ambiguous: verify whether original is still queued before reporting.
        const postWithdraw = await inspectQueue(ref);
        if (postWithdraw.status === "ok" && postWithdraw.items.some((item) => item.id === messageId)) {
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: false, restored: true, reason: "withdraw_failed", error: "QUEUE_EDIT_FAILED" };
        }
        await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: now() });
        const latest = await safeListBotQueue(paseo, botId, bot.agentId);
        return {
          ...latest,
          edited: false,
          restored: false,
          restoredText: journal.originalText,
          reason: "outcome_unconfirmed",
          error: "QUEUE_EDIT_UNCONFIRMED",
        };
      }

      if (!withdrawTarget.withdrawn) {
        await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: now() });
        const latest = await safeListBotQueue(paseo, botId, bot.agentId);
        return { ...latest, edited: false, reason: withdrawTarget.reason ?? "already_dispatching" };
      }

      const originalTarget = withdrawTarget.item ?? target;
      const originalAttachments = Array.isArray(originalTarget.attachments) ? originalTarget.attachments : targetAttachments;
      journal = {
        ...journal,
        originalText: originalTarget.text ?? journal.originalText,
        attachments: originalAttachments,
        phase: "sending_replacement",
        updatedAt: now(),
      };
      await writeJsonAtomic(journalFile, journal);

      try {
        await ref.send(text, {
          messageId: replacementId,
          activeTurnBehavior: "queue",
          attachments: originalAttachments as NonNullable<Parameters<typeof ref.send>[1]>["attachments"],
        });
        await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: now() });
        const latest = await safeListBotQueue(paseo, botId, bot.agentId);
        return { ...latest, edited: true, newMessageId: replacementId, reason: null };
      } catch {
        // Reconcile BEFORE any rollback so a lost ack after daemon acceptance never duplicates!
        const presence = await reconcileMessagePresence(ref, replacementId);
        if (presence === "present") {
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: true, newMessageId: replacementId, reason: null };
        }
        if (presence === "unknown") {
          await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return {
            ...latest,
            edited: false,
            restored: false,
            newMessageId: replacementId,
            restoredText: journal.originalText,
            reason: "outcome_unconfirmed",
            error: "QUEUE_EDIT_UNCONFIRMED",
          };
        }

        // Confirmed absent from both queue and timeline: attempt deterministic rollback with pinned rollbackId.
        await writeJsonAtomic(journalFile, { ...journal, phase: "restoring", updatedAt: now() });
        let restored = false;
        try {
          await ref.send(journal.originalText, {
            messageId: rollbackId,
            activeTurnBehavior: "queue",
            attachments: originalAttachments as NonNullable<Parameters<typeof ref.send>[1]>["attachments"],
          });
          restored = true;
        } catch {
          restored = (await reconcileMessagePresence(ref, rollbackId)) === "present";
        }
        if (restored) {
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return {
            ...latest,
            edited: false,
            restored: true,
            reason: "reenqueue_failed",
            error: "QUEUE_EDIT_FAILED",
          };
        }
        await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: now() });
        const latest = await safeListBotQueue(paseo, botId, bot.agentId);
        return {
          ...latest,
          edited: false,
          restored: false,
          restoredText: journal.originalText,
          reason: "restore_failed",
          error: "QUEUE_EDIT_RESTORE_FAILED",
        };
      }
    });
  }

  async function steerBotQueuedMessage(paseo: PaseoClient, botId: string, messageId: string) {
    return serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (rollingOver.has(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
      if (!bot.agentId) throw new Error("AGENT_UNAVAILABLE");
      const ref = paseo.agents.ref(bot.agentId);
      const [snapRes, inspected] = await Promise.all([
        ref.refresh().catch(() => null),
        inspectQueue(ref),
      ]);
      if (inspected.status !== "ok" || !ref.queue?.promote) throw new Error("QUEUE_UNAVAILABLE");
      const snap = (snapRes?.agent ?? null) as
        (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null;
      const targetIndex = inspected.items.findIndex((item) => item.id === messageId);
      if (targetIndex < 0) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, promoted: false, reason: "not_found" };
      }
      const target = inspected.items[targetIndex];
      if (!isEditableQueuedItem(target)) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, promoted: false, reason: target.state === "dispatching" ? "already_dispatching" : "not_editable" };
      }
      // Paseo promotes the entire queued prefix 0..targetIndex; fail closed if any queued item sits ahead
      // (human or agent/notification) so unrelated messages are never swept into a steer.
      if (!isHeadQueuedItem(inspected.items, targetIndex)) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, promoted: false, reason: "not_head" };
      }
      if (!canSafelySteerSnapshot(snap, target.text ?? "", { isRollingOver: rollingOver.has(bot.id) })) {
        const latest = await listBotQueue(paseo, botId);
        return { ...latest, promoted: false, reason: "steer_unavailable" };
      }
      const res = await ref.queue.promote(messageId, "steer");
      const latest = await listBotQueue(paseo, botId);
      return {
        ...latest,
        promoted: Boolean(res.promoted),
        reason: res.promoted ? null : (res.reason ?? "steer_unavailable"),
      };
    });
  }

  function serializeAgent<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const next = (pendingWork.get(agentId) ?? Promise.resolve()).catch(() => undefined).then(work);
    pendingWork.set(agentId, next);
    return next.finally(() => {
      if (pendingWork.get(agentId) === next) pendingWork.delete(agentId);
    });
  }

  function clearDebounceTimer(botId: string): void {
    const timer = pendingTimers.get(botId);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(botId);
    }
  }

  function setCooldown(botId: string): void {
    cooldownUntil.set(botId, now() + cooldownMs);
  }

  function isInCooldown(botId: string): boolean {
    const until = cooldownUntil.get(botId);
    if (until === undefined) return false;
    if (now() >= until) {
      cooldownUntil.delete(botId);
      return false;
    }
    return true;
  }

  async function handOverChildren(paseo: PaseoClient, bot: StoredBot, parentAgentId: string): Promise<void> {
    type ListedAgent = Awaited<ReturnType<PaseoClient["agents"]["list"]>>["entries"][number]["agent"];
    const activeAgents: ListedAgent[] = [];
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
      for (const { agent } of page.entries) {
        if (!agent.archivedAt) activeAgents.push(agent);
      }
      cursor = page.pageInfo?.nextCursor ?? undefined;
    } while (cursor);

    const byId = new Map(activeAgents.map((agent) => [agent.id, agent]));
    const isDescendant = (agent: ListedAgent): boolean => {
      let cur = agentParentId(agent as ListedAgent & { parentAgentId?: string | null });
      const seen = new Set<string>([agent.id]);
      while (cur && !seen.has(cur)) {
        if (cur === parentAgentId) return true;
        seen.add(cur);
        const next = byId.get(cur);
        if (!next) return false;
        cur = agentParentId(next as ListedAgent & { parentAgentId?: string | null });
      }
      return false;
    };

    const children: ListedAgent[] = [];
    // Record nested ownership before detaching any direct child, while the tree is still attached.
    for (const agent of activeAgents) {
      const parent = agentParentId(agent);
      if (parent === parentAgentId) {
        children.push(agent);
      } else if (parent && !isOwnedNativeAgent(agent, bot) && !agent.metadata?.["paseo-pets.pet-id"] && isDescendant(agent)) {
        await workerOwnership.record({
          workerId: agent.id,
          botId: bot.id,
          originParentAgentId: parent,
          detachedAt: null,
          now: now(),
        });
      }
    }

    for (const { id } of children) {
      await serializeAgent(id, async () => {
        const ref = paseo.agents.ref(id);
        // A worker can finish or be detached by recovery after the list snapshot.
        const agent = (await ref.refresh())?.agent;
        if (!agent || agent.archivedAt || agentParentId(agent) !== parentAgentId) return;

        const ts = now();
        // Record persistent stable bot ownership before detach so both active and finished workers
        // remain discoverable and accessible after rollover without relying on reserved Paseo labels.
        await workerOwnership.record({
          workerId: agent.id,
          botId: bot.id,
          originParentAgentId: parentAgentId,
          detachedAt: ts,
          now: ts,
        });
        if (isBusy(agent) && !await recovery.get(id)) {
          // Persist the relay before detach and preserve it if an earlier detach failed.
          await recovery.set(id, {
            kind: "child", botId: bot.id, parentAgentId, createdAt: ts,
            turnId: agent.activeTurn?.turnId ?? null,
          });
        }
        try {
          // Detach both busy and finished non-archived children so archiving the old session
          // does not cascade-archive them.
          await ref.detach();
        } catch (error) {
          console.error(`Bots rollover detach (${bot.slug}, ${agent.id}):`, error instanceof Error ? error.message : error);
          throw error;
        }
      });
    }
  }

  async function processRecovery(paseo: PaseoClient, agentId: string, finished?: FinishedTurn): Promise<string | null> {
    return serializeAgent(agentId, async () => {
      const entry = await recovery.get(agentId);
      if (!entry) return null;
      if (now() - entry.createdAt >= ROLLOVER_STATE_TTL_MS) {
        await recovery.set(agentId);
        return null;
      }

      const ref = paseo.agents.ref(agentId);
      const snapshot = await ref.refresh();
      const snap = snapshot?.agent;
      if (!snap || snap.archivedAt) {
        await recovery.set(agentId);
        return null;
      }

      const store = await deps.storeReady;
      const bot = await store.get(entry.botId).catch((error) => {
        if (error instanceof Error && error.message === "BOT_NOT_FOUND") return undefined;
        throw error;
      });
      if (!bot) {
        await recovery.set(agentId);
        return null;
      }

      if (entry.kind === "archive") {
        if (!bot.agentId || bot.agentId === agentId) return null;
        if (isSecondaryAgent(snap) || !isOwnedNativeAgent(snap, bot)) {
          await recovery.set(agentId);
          return null;
        }
        // Legacy clients can still queue against an agent ID. Withdraw each
        // waiting prompt before forwarding it, so it runs in only one session.
        if (ref.queue?.withdraw) {
          const forward = async (relay: NonNullable<typeof entry.relay>) => {
            await paseo.agents.ref(relay.targetAgentId).send(relay.text, {
              messageId: relay.messageId,
              activeTurnBehavior: "queue",
              attachments: relay.attachments as NonNullable<Parameters<typeof ref.send>[1]>["attachments"],
              sourceAgentId: relay.sourceAgentId,
              sourceAgentServerId: relay.sourceAgentServerId,
            });
            await recovery.set(agentId, { ...entry, relay: undefined });
          };
          if (entry.relay) await forward(entry.relay);
          const queue = await ref.queue.list();
          for (const item of queue.items) {
            if (item.state !== "queued" || item.providerSwitch ||
                item.id.startsWith(ROLLOVER_WRAPUP_PREFIX)) continue;
            if (item.sender.kind !== "user" && item.sender.kind !== "agent_message") continue;
            const result = await ref.queue.withdraw(item.id);
            if (!result.withdrawn) continue;
            const withdrawn = result.item ?? item;
            const relay = {
              targetAgentId: bot.agentId,
              messageId: withdrawn.id,
              text: withdrawn.text,
              attachments: withdrawn.attachments,
              sourceAgentId: withdrawn.sender.kind === "agent_message" ? withdrawn.sender.agentId : undefined,
              sourceAgentServerId: withdrawn.sender.kind === "agent_message" ? withdrawn.sender.serverId : undefined,
            };
            await recovery.set(agentId, { ...entry, relay });
            await forward(relay);
          }
          // A prompt that is already dispatching stays on its original agent.
          if ((await ref.queue.list()).items.length || isBusy((await ref.refresh())?.agent ?? snap)) return null;
        } else if (entry.waitForQueue && (isBusy(snap) || await hasQueuedMessages(ref))) {
          return null;
        }
        await handOverChildren(paseo, bot, agentId);
        const archivedId = await archiveNativeBotAgent(paseo, bot, agentId, snapshot);
        await recovery.set(agentId);
        return archivedId;
      }

      // Backfill persistent ownership for any pre-existing handover entry in rollover-state.json.
      await workerOwnership.record({
        workerId: agentId,
        botId: entry.botId,
        originParentAgentId: entry.parentAgentId,
        detachedAt: entry.createdAt,
        now: entry.createdAt,
      }).catch(() => undefined);

      if (!bot.agentId || bot.agentId === entry.parentAgentId || bot.agentId === agentId) return null;
      const parentAgentId = agentParentId(snap as AgentSnapshot & { parentAgentId?: string | null });
      if (parentAgentId === entry.parentAgentId) await ref.detach();

      let relay = entry.relay;
      if (!relay) {
        // A live hook carries the outcome. Recovery uses the snapshot and the recorded turn
        // (or the latest timeline turn if the worker was still initializing at handover).
        const activeTurnId = snap.activeTurn?.turnId;
        const laterTurnStarted = entry.turnId && activeTurnId && activeTurnId !== entry.turnId;
        if (!finished && isBusy(snap) && !laterTurnStarted) return null;
        if (finished && entry.turnId && finished.turnId && entry.turnId !== finished.turnId) return null;

        const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true }).catch((error) => {
          if (finished) return undefined;
          throw error;
        });
        const entries = (page?.entries ?? []) as readonly RawTimelineEntry[];
        const turnId = finished?.turnId ?? entry.turnId ?? entries.findLast((item) => item.turnId)?.turnId ?? null;
        const outcome = finished?.outcome;
        let status = "finished";
        if (outcome?.kind === "failed") status = `errored: ${outcome.error.message}`;
        else if (outcome?.kind === "canceled") status = `was canceled: ${outcome.reason}`;
        else if (!outcome && snap.lastError) status = `errored: ${snap.lastError}`;
        else if (!outcome && snap.status === "closed") status = "is closed (turn outcome unavailable)";
        const sections = [
          `Agent ${agentId} (${finished?.agent.title ?? snap.title ?? agentId}) ${status}.`,
          "It was started by your previous session and handed over at rollover.",
        ];
        let lastText = turnId === null ? "" : entries
          .filter((item) => item.turnId === turnId && item.item?.type === "assistant_message")
          .at(-1)?.item?.text?.trim() ?? "";
        if (lastText.length > HANDOVER_MESSAGE_LIMIT) {
          lastText = `${lastText.slice(0, HANDOVER_MESSAGE_LIMIT)}\n[truncated; use get_agent_activity for the full response]`;
        }
        if (lastText) sections.push(`<agent-response>\n${lastText}\n</agent-response>`);

        const targetSnap = ((await paseo.agents.ref(bot.agentId).refresh().catch(() => null))?.agent ?? null) as
          (AgentSnapshot & { capabilities?: { supportsActiveTurnSteering?: boolean } | null }) | null;
        const relayText = sections.join("\n\n");
        const relayBehavior: BotActiveTurnBehavior = canSafelySteerSnapshot(targetSnap, relayText, {
          isRollingOver: rollingOver.has(bot.id),
        }) ? "steer" : "queue";
        relay = {
          targetAgentId: bot.agentId,
          messageId: `nexus-bots:handover:${agentId}:${turnId ?? entry.createdAt}`,
          text: relayText,
          activeTurnBehavior: relayBehavior,
        };
        // Paseo deduplicates by recipient and message ID and checks the request fingerprint.
        // Freeze the entire request before sending, even if the bot rolls over again.
        await recovery.set(agentId, { ...entry, relay });
      }
      await paseo.agents.ref(relay.targetAgentId).send(relay.text, {
        messageId: relay.messageId,
        activeTurnBehavior: relay.activeTurnBehavior ?? "queue",
      });
      await recovery.set(agentId);
      return null;
    });
  }

  function logRecoveryError(kind: "archive" | "child", agentId: string, error: unknown) {
    const label = kind === "archive" ? "Bots rollover archive" : "Bots handover relay";
    console.error(`${label} (${agentId}):`, error instanceof Error ? error.message : error);
  }

  async function recover(paseo: PaseoClient): Promise<void> {
    const entries = await recovery.list();
    // A pending archive can detach more children. Include those in this pass.
    for (const [id, entry] of entries) {
      if (entry.kind !== "archive") continue;
      await serializeBot(entry.botId, () => processRecovery(paseo, id)).catch((error) => logRecoveryError(entry.kind, id, error));
    }
    for (const [id, entry] of await recovery.list()) {
      if (entry.kind !== "child") continue;
      await processRecovery(paseo, id).catch((error) => logRecoveryError(entry.kind, id, error));
    }
  }

  async function checkReadiness(
    paseo: PaseoClient,
    bot: StoredBot,
    agentId: string,
    { reason, allowOverflowStatus }: { reason: RolloverReason; allowOverflowStatus: boolean },
  ): Promise<
    | { ready: true; snap: AgentSnapshot; usage: Awaited<ReturnType<typeof resolveContextUsage>>; atHardCeiling: boolean }
    | { ready: false; code: string; deferrable: boolean }
  > {
    const ref = paseo.agents.ref(agentId);
    const snap = (await ref.refresh().catch(() => null))?.agent;
    if (!snap || isDisallowedAgent(snap, bot)) {
      return { ready: false, code: "AGENT_UNAVAILABLE", deferrable: false };
    }

    if (snap.status === "running" || snap.status === "initializing") {
      return { ready: false, code: "ROLLOVER_BUSY", deferrable: true };
    }
    if (snap.status !== "idle" && !(allowOverflowStatus && snap.status === "error")) {
      return { ready: false, code: "ROLLOVER_BUSY", deferrable: false };
    }

    if ((snap.pendingPermissions?.length ?? 0) > 0) {
      return { ready: false, code: "ROLLOVER_PERMISSION_PENDING", deferrable: true };
    }

    const usage = await resolveContextUsage(paseo, snap);
    const ceiling = computeRolloverHardCeiling(usage.maxTokens ?? 0);
    const atHardCeiling = ceiling !== null && usage.usedTokens !== null && usage.usedTokens >= ceiling;
    if (atHardCeiling) return { ready: true, snap, usage, atHardCeiling };

    const bgCount = snap.backgroundWork?.count ?? 0;
    const bgRunning = snap.backgroundWork?.runningCount ?? 0;
    if (bgCount > 0 || bgRunning > 0) {
      return { ready: false, code: "ROLLOVER_SUBAGENTS_ACTIVE", deferrable: true };
    }

    if (await hasQueuedMessages(ref)) {
      return { ready: false, code: "ROLLOVER_BUSY", deferrable: true };
    }

    const ownedDetached = new Set(
      (await workerOwnership.list(bot.id)).filter((item) => item.detachedAt !== null).map((item) => item.workerId),
    );
    for (const [workerId, rec] of await recovery.list()) {
      if (rec.kind === "child" && rec.botId === bot.id) ownedDetached.add(workerId);
    }
    if (await hasBlockingChild(paseo, agentId, now(), reason, ownedDetached)) {
      return { ready: false, code: "ROLLOVER_SUBAGENTS_ACTIVE", deferrable: true };
    }

    return { ready: true, snap, usage, atHardCeiling };
  }

  async function openNativeBot(
    paseo: PaseoClient,
    botId: string,
    restoreSession: Parameters<typeof openOrCreateNativeAgent>[2]["restoreSession"],
    openWorkspaceMode?: NativeWorkspaceMode,
  ) {
    const store = await deps.storeReady;
    const [bot, hostId] = await Promise.all([store.get(botId), deps.currentHostId(paseo)]);
    const result = await openOrCreateNativeAgent(paseo, bot, {
      hostId,
      dataRoot: await deps.dataPath,
      restoreSession,
      workspaceMode: openWorkspaceMode,
    });
    const updatedBot = result.created
      ? await store.bind(bot.id, { workspaceId: result.workspaceId, agentId: result.agentId })
      : bot;
    if (result.created) deps.notify();
    return { ...result, hostId, bot: updatedBot };
  }

  async function openBot(paseo: PaseoClient, botId: string, openWorkspaceMode?: NativeWorkspaceMode) {
    const pending = openingBots.get(botId);
    if (pending) return pending;
    let locked = false;
    const restoreSession: Parameters<typeof openOrCreateNativeAgent>[2]["restoreSession"] = async (agent) => {
      if (rollingOver.has(botId)) throw new Error("ROLLOVER_IN_PROGRESS");
      rollingOver.add(botId);
      locked = true;
      // Paseo reload restores archived agents with their original provider session.
      const restored = (await agent.reload())?.agent;
      if (!restored || restored.archivedAt) throw new Error("BOT_SESSION_RESTORE_FAILED");
    };
    const opening = serializeBot(botId, () => openNativeBot(paseo, botId, restoreSession, openWorkspaceMode)).finally(() => {
      openingBots.delete(botId);
      if (locked) rollingOver.delete(botId);
    });
    openingBots.set(botId, opening);
    return opening;
  }

  function executeRollover(
    paseo: PaseoClient,
    botId: string,
    params: Parameters<typeof rollOverBot>[2],
  ) {
    return serializeBot(botId, () => rollOverBot(paseo, botId, params));
  }

  async function rollOverBot(
    paseo: PaseoClient,
    botId: string,
    params: {
      expectedAgentId?: string;
      reason: RolloverReason;
      skipWrapUp?: boolean;
      failedTurnId?: string | null;
      usage?: { usedTokens: number | null; maxTokens: number | null };
    },
  ): Promise<{
    workspaceId: string;
    agentId: string;
    archivedAgentId: string | null;
    bot: StoredBot;
    handoffTurns: number;
    wrapUpSummary: string | null;
  }> {
    if (rollingOver.has(botId)) {
      throw new Error("ROLLOVER_IN_PROGRESS");
    }

    clearDebounceTimer(botId);
    rollingOver.add(botId);
    try {
      const store = await deps.storeReady;
      const bot = await store.get(botId);

      const oldAgentId = bot.agentId;
      if (params.expectedAgentId && oldAgentId !== params.expectedAgentId) {
        throw new Error("AGENT_UNAVAILABLE");
      }

      const hostId = await deps.currentHostId(paseo);
      const dataRoot = await deps.dataPath;

      // Manual rollover when no active agent exists yet: simply create a clean native agent.
      if (!oldAgentId) {
        if (params.reason !== "manual") throw new Error("AGENT_UNAVAILABLE");
        await clearHandoffFile(store.paths.handoffsDir, bot.slug);
        const created = await createNativeBotAgent(paseo, bot, { hostId, dataRoot, workspaceMode });
        const updated = await store.bind(bot.id, {
          workspaceId: created.workspaceId,
          agentId: created.agentId,
        });
        deps.notify();
        return {
          workspaceId: created.workspaceId,
          agentId: created.agentId,
          archivedAgentId: null,
          bot: updated,
          handoffTurns: 0,
          wrapUpSummary: null,
        };
      }

      const readiness = await checkReadiness(paseo, bot, oldAgentId, {
        reason: params.reason,
        allowOverflowStatus: params.reason === "overflow" || Boolean(params.skipWrapUp),
      });
      if (!readiness.ready) {
        if (params.reason !== "manual" && readiness.deferrable) {
          deferredRollover.add(bot.id);
        }
        throw new Error(readiness.code);
      }

      const oldRef = paseo.agents.ref(oldAgentId);
      let latestSnap = readiness.snap;
      let effectiveReason: RolloverReason = params.reason;
      let wrapUpSummary: string | null = null;
      const usage = readiness.usage.usedTokens === null ? params.usage ?? readiness.usage : readiness.usage;

      if (!params.skipWrapUp) {
        const memoryPath = resolveBotMemoryPath(store.paths.memoryDir, bot);
        const wrapUpPrompt = buildWrapUpPrompt(bot, memoryPath);
        let runResult: Awaited<ReturnType<typeof oldRef.run>>;
        try {
          runResult = await oldRef.run(wrapUpPrompt, {
            messageId: `${ROLLOVER_WRAPUP_PREFIX}${randomUUID()}`,
            activeTurnBehavior: "queue",
            timeoutMs: wrapUpTimeoutMs,
          });
        } catch (err) {
          if (isContextOverflowError(err)) {
            effectiveReason = "overflow";
            runResult = { status: "idle", final: latestSnap, error: null, lastMessage: null };
          } else {
            setCooldown(bot.id);
            const code = isQuotaOrAuthError(err) ? "ROLLOVER_QUOTA_ERROR" : "ROLLOVER_WRAPUP_FAILED";
            console.error(`Bots rollover wrap-up (${bot.slug}):`, err instanceof Error ? err.message : err);
            throw new Error(code);
          }
        }

        if (runResult.status === "permission") {
          setCooldown(bot.id);
          throw new Error("ROLLOVER_PERMISSION_PENDING");
        }
        if (runResult.status === "error" || runResult.status === "timeout") {
          const errText = runResult.error || runResult.final?.lastError || runResult.status;
          if (isContextOverflowError(errText)) {
            // Old session is wedged on context overflow: skip wrap-up and recover via handoff.
            effectiveReason = "overflow";
          } else {
            setCooldown(bot.id);
            const code = isQuotaOrAuthError(errText) ? "ROLLOVER_QUOTA_ERROR" : "ROLLOVER_WRAPUP_FAILED";
            console.error(`Bots rollover wrap-up (${bot.slug}):`, errText);
            throw new Error(code);
          }
        } else {
          wrapUpSummary = runResult.lastMessage?.trim() || null;
          if (runResult.final) latestSnap = runResult.final;
        }

        // Older clients may have queued on this agent during wrap-up. Recovery
        // withdraws those prompts after binding the replacement. If the daemon
        // cannot withdraw, preserve the original deferral behavior.
        if (!readiness.atHardCeiling && !oldRef.queue?.withdraw && await hasQueuedMessages(oldRef)) {
          if (params.reason !== "manual") deferredRollover.add(bot.id);
          throw new Error("ROLLOVER_BUSY");
        }
      }

      const entries = await readHandoffTimeline(oldRef, bot.slug);

      let resumeText = "";
      if (params.reason === "overflow" && params.failedTurnId !== undefined) {
        const failed = findFailedPrompt(entries, params.failedTurnId);
        const item = failed?.item;
        if (hasMessageIdPrefix(item, ROLLOVER_RESUME_PREFIX)) throw new Error("ROLLOVER_RESUME_OVERFLOW");

        // Replay a confirmed unanswered user turn only. The exporter ignores the original
        // because there is no assistant reply, and keeps the recovered prompt/reply pair.
        const hasReply = entries.some((entry) =>
          entry.turnId === params.failedTurnId && entry.item?.type === "assistant_message" && entry.item.text?.trim(),
        );
        if (params.failedTurnId && item?.type === "user_message" && !hasReply &&
            !item.images?.length && !isSyntheticRolloverMessage(item)) {
          resumeText = item.text ?? "";
        }
      }

      const turns = extractCompletedTurnsFromTimeline(entries, HANDOFF_MAX_TURNS);
      const rolledOverAt = new Date(now()).toISOString();
      const newAgentId = randomUUID();
      const handoffTurns = await saveSessionHandoff(store.paths.handoffsDir, bot.slug, {
        targetAgentId: newAgentId,
        previousAgentId: oldAgentId,
        rolledOverAt,
        turns,
      });

      const created = await createNativeBotAgent(paseo, bot, {
        hostId,
        dataRoot,
        agentId: newAgentId,
        inheritedConfig: extractAgentConfigFromSnapshot(latestSnap),
        workspaceMode,
      });

      const baseItem = {
        botId: bot.id,
        botName: bot.name,
        reason: effectiveReason,
        previousAgentId: oldAgentId,
        nextAgentId: created.agentId,
        hostId,
        handoffTurns,
        usageUsedTokens: usage.usedTokens,
        usageMaxTokens: usage.maxTokens,
        rolledOverAt,
      };

      const card = buildRolloverCardData({
        ...baseItem,
        direction: "continued",
        ...(resumeText.trim() ? { resumed: true } : {}),
      }, turns);
      await appendRolloverItem(paseo, created.agentId, card);
      await appendRolloverItem(paseo, oldAgentId, {
        ...baseItem,
        direction: "archived",
      });

      // Record the archive before switching the binding. Recovery checks the binding
      // before archiving, so a failed switch leaves the current session alone.
      await recovery.set(oldAgentId, {
        kind: "archive", botId: bot.id, createdAt: now(), waitForQueue: readiness.atHardCeiling,
      });
      const updated = await store.bind(bot.id, {
        workspaceId: created.workspaceId,
        agentId: created.agentId,
        lastRolledOverAt: rolledOverAt,
      });
      deferredRollover.delete(bot.id);
      cooldownUntil.delete(bot.id);
      deps.notify();

      const archivedAgentId = await processRecovery(paseo, oldAgentId).catch((error) => {
        logRecoveryError("archive", oldAgentId, error);
        return null;
      });

      if (card.resumed) {
        try {
          await paseo.agents.ref(created.agentId).send(resumeText, {
            messageId: `${ROLLOVER_RESUME_PREFIX}${created.agentId}`,
            activeTurnBehavior: "queue",
          });
        } catch (error) {
          console.error(`Bots rollover resume (${bot.slug}):`, error instanceof Error ? error.message : error);
          await appendRolloverItem(paseo, created.agentId, { ...card, resumed: false });
        }
      }

      return {
        workspaceId: created.workspaceId,
        agentId: created.agentId,
        archivedAgentId,
        bot: updated,
        handoffTurns,
        wrapUpSummary,
      };
    } finally {
      rollingOver.delete(botId);
    }
  }

  // Temporary workaround for google-antigravity/antigravity-cli#1812. ACP ignores
  // AGY_CLI_AUTO_COMPACT_OVERRIDE. Never rotate or replace a session here.
  async function compactGeminiAfterTurn(event: FinishedTurn, paseo: PaseoClient) {
    const { agent, turnId, outcome } = event;
    if (process.env.NEXUS_GEMINI_AUTO_COMPACT === "0" || !agent?.id || agent.provider !== "antigravity" || !turnId ||
        outcome?.kind !== "completed" || agent.background || agent.parentAgentId ||
        turnId.includes(COMPACT_MESSAGE_PREFIX)) return;
    const store = await deps.storeReady;
    const primary = await store.findByAgentId(agent.id);
    const botId = primary?.id ?? await deps.readyChatOwner?.(agent.id);
    if (!botId) return;
    await serializeBot(botId, async () => {
      if (rollingOver.has(botId) || await recovery.get(agent.id)) return;
      const bot = await store.get(botId);
      if (primary ? bot.agentId !== agent.id || bot.rollover?.enabled :
          await deps.readyChatOwner?.(agent.id) !== botId) return;
      const ref = paseo.agents.ref(agent.id);
      const snap = (await ref.refresh())?.agent;
      if (!snap || snap.id !== agent.id || snap.provider !== "antigravity" ||
          !/^gemini-/i.test(snap.model ?? "") || !isOwnedNativeAgent(snap, bot) ||
          isChatAgent(snap) !== (primary == null) || snap.archivedAt || snap.background ||
          agentParentId(snap) || snap.labels?.["nexus-job"] || snap.labels?.["paseo.schedule-id"] ||
          snap.status !== "idle" || snap.activeTurn || isBusy(snap)) return;
      const used = snap.lastUsage?.contextWindowUsedTokens;
      if (typeof used !== "number" || !Number.isFinite(used) || used <= 0) return;

      // A compaction itself can report the old, high usage. Re-arm only after
      // a subsequent regular turn reports a smaller context, even across reloads.
      const dir = join(await deps.dataPath, "gemini-compaction");
      const file = join(dir, createHash("sha256").update(agent.id).digest("hex") + ".json");
      const state = await readFile(file, "utf8").then(raw => JSON.parse(raw)).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (used < 200_000) {
        if (state?.latched) await writeJsonAtomic(file, { ...state, latched: false });
        return;
      }
      if (state?.latched || state?.turnId === turnId) return;
      const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
      const prompt = page?.entries.findLast(({ item }) => item.type === "user_message" ||
        (item.type === "tool_call" && item.agentMessage?.event === "message"));
      if (!prompt || prompt.turnId !== turnId) return;
      if (prompt.item.type === "user_message" &&
          (/^\/compact(?:\s|$)/i.test(prompt.item.text.trim()) ||
           hasMessageIdPrefix(prompt.item, COMPACT_MESSAGE_PREFIX))) return;
      const queue = await inspectQueue(ref);
      if (queue.status !== "ok" || queue.held || queue.items.length) return;
      const messageId = COMPACT_MESSAGE_PREFIX + createHash("sha256").update(JSON.stringify([agent.id, turnId])).digest("hex");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeJsonAtomic(file, { latched: true, turnId });
      try {
        await ref.send("/compact", { messageId, activeTurnBehavior: "queue" });
      } catch (error) {
        // Permit retry on a different turn, never on duplicate delivery.
        await writeJsonAtomic(file, { latched: false, turnId });
        throw error;
      }
    });
  }

  async function handleAgentTurnAfter(
    event: PluginHookEvents["agent.turn.after"],
    paseo: PaseoClient,
  ): Promise<void> {
    if (!event?.agent?.id) return;
    const entry = await recovery.get(event.agent.id);
    if (entry) {
      const recoverTurn = () => processRecovery(paseo, event.agent.id, event);
      const recoveryWork = entry.kind === "archive" ? serializeBot(entry.botId, recoverTurn) : recoverTurn();
      await recoveryWork.catch((error) => logRecoveryError(entry.kind, event.agent.id, error));
      if (entry.kind === "child") return;
    }
    // Fast-path exclusion for background helpers and child subagents.
    if (event.agent.background || event.agent.parentAgentId) return;

    const store = await deps.storeReady;
    const bot = await store.findByAgentId(event.agent.id);
    if (!bot) return;
    // Only threshold-based rotation is optional. Failed turns still need overflow recovery.
    if (event.outcome.kind === "completed" && !bot.rollover?.enabled) return;
    if (rollingOver.has(bot.id)) return;
    if (isInCooldown(bot.id)) return;

    const isOverflowOutcome = event.outcome.kind === "failed" && isContextOverflowError(event.outcome.error?.message);
    if (event.outcome.kind !== "completed" && !isOverflowOutcome) return;

    const ref = paseo.agents.ref(event.agent.id);
    const snap = (await ref.refresh().catch(() => null))?.agent;
    if (!snap || isDisallowedAgent(snap, bot)) return;

    const usage = await resolveContextUsage(paseo, snap);
    const evaluation = evaluateRolloverUsage(usage.usedTokens, usage.maxTokens);

    if (!isOverflowOutcome && !evaluation.shouldRollover) {
      if (deferredRollover.has(bot.id)) {
        // If usage is known and back below threshold (e.g. compaction occurred), clear deferred flag.
        if (evaluation.usedTokens !== null && evaluation.thresholdTokens !== null) {
          deferredRollover.delete(bot.id);
          return;
        }
      } else {
        return;
      }
    }

    const triggerReason: "threshold" | "overflow" = isOverflowOutcome ? "overflow" : "threshold";
    clearDebounceTimer(bot.id);

    const timer = setTimeout(() => {
      pendingTimers.delete(bot.id);
      void executeRollover(paseo, bot.id, {
        expectedAgentId: event.agent.id,
        reason: triggerReason,
        skipWrapUp: isOverflowOutcome,
        failedTurnId: isOverflowOutcome ? event.turnId : undefined,
        usage,
      }).catch((error) => {
        const code = error instanceof Error ? error.message : String(error);
        const quietCodes = new Set([
          "ROLLOVER_BUSY",
          "ROLLOVER_SUBAGENTS_ACTIVE",
          "ROLLOVER_PERMISSION_PENDING",
          "ROLLOVER_IN_PROGRESS",
          "ROLLOVER_RESUME_OVERFLOW",
          "AGENT_UNAVAILABLE",
        ]);
        if (!quietCodes.has(code)) {
          console.error(`Bots auto-rollover (${bot.slug}):`, code);
        }
      });
    }, debounceMs);
    timer.unref?.();
    pendingTimers.set(bot.id, timer);
  }

  async function manualRollover(paseo: PaseoClient, botId: string) {
    return executeRollover(paseo, botId, { reason: "manual", skipWrapUp: false });
  }

  async function reloadIdleBots(
    paseo: PaseoClient,
    options?: { slugs?: readonly string[] },
  ): Promise<{ reloaded: string[]; skipped: string[] }> {
    const store = await deps.storeReady;
    const bots = await store.list();
    const filterSlugs = options?.slugs?.length ? new Set(options.slugs) : null;
    const reloaded: string[] = [];
    const skipped: string[] = [];

    for (const bot of bots) {
      if (filterSlugs && !filterSlugs.has(bot.slug)) continue;
      if (!bot.agentId) {
        skipped.push(bot.slug);
        continue;
      }
      if (rollingOver.has(bot.id)) {
        skipped.push(bot.slug);
        continue;
      }

      const ref = paseo.agents.ref(bot.agentId);
      const snap = (await ref.refresh().catch(() => null))?.agent;
      if (!snap || isDisallowedAgent(snap, bot)) {
        skipped.push(bot.slug);
        continue;
      }

      // Only reload warm idle runtimes; never interrupt running/initializing turns or wake closed sessions.
      if (snap.status !== "idle") {
        skipped.push(bot.slug);
        continue;
      }
      if ((snap.pendingPermissions?.length ?? 0) > 0) {
        skipped.push(bot.slug);
        continue;
      }
      if ((snap.backgroundWork?.count ?? 0) > 0 || (snap.backgroundWork?.runningCount ?? 0) > 0) {
        skipped.push(bot.slug);
        continue;
      }
      if (await hasQueuedMessages(ref)) {
        skipped.push(bot.slug);
        continue;
      }

      try {
        await ref.reload();
        reloaded.push(bot.slug);
      } catch (error) {
        console.error(`Bots reloadIdleBots (${bot.slug}):`, error instanceof Error ? error.message : error);
        skipped.push(bot.slug);
      }
    }

    return { reloaded, skipped };
  }

  function dispose(): void {
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    rollingOver.clear();
    deferredRollover.clear();
    cooldownUntil.clear();
  }

  async function listPendingChildHandovers() {
    const entries = await recovery.list();
    return entries
      .filter((entry): entry is [string, Extract<(typeof entries)[number][1], { kind: "child" }>] => entry[1].kind === "child")
      .map(([workerId, entry]) => ({
        workerId,
        botId: entry.botId,
        originParentAgentId: entry.parentAgentId,
        detachedAt: entry.createdAt,
        updatedAt: entry.createdAt,
      }));
  }

  return {
    openBot,
    sendToBot,
    sendToBotDetailed,
    sendToBotTool,
    handleStaleBotTurn,
    listBotQueue,
    deleteBotQueuedMessage,
    editBotQueuedMessage,
    steerBotQueuedMessage,
    listPendingChildHandovers,
    hasRecoveryWork: async () => (await recovery.list()).length > 0,
    recover,
    compactGeminiAfterTurn,
    handleAgentTurnAfter,
    manualRollover,
    reloadIdleBots,
    dispose,
    // Exposed for tests to inspect internal deferral/cooldown state cleanly.
    _state: {
      isRollingOver: (botId: string) => rollingOver.has(botId),
      isDeferred: (botId: string) => deferredRollover.has(botId),
      isInCooldown,
      pendingCount: () => pendingTimers.size,
    },
  };
}
