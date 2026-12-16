import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool, type PluginHookEvents } from "@getpaseo/plugin/server";
import { z } from "zod";
import { normalizeBotTarget, type BotActiveTurnBehavior, type SendToBotInput } from "../shared/bots.ts";
import { eachAgent, readParentAgentId, type ListedAgent } from "./agents.ts";
import {
  ROLLOVER_WRAPUP_PREFIX,
  canSafelySteerSnapshot,
  createBotQueue,
  hasQueuedMessages,
  inspectQueue,
  type AgentSnapshot,
} from "./bot-queue.ts";
import { appendRecoveryModelWarning } from "./cards.ts";
import { appendRolloverItem, buildRolloverCardData, readHandoffTimeline, saveSessionHandoff } from "./handoff.ts";
import {
  HANDOFF_MAX_TURNS,
  matchNativeBotForOpen,
} from "./memory.ts";
import {
  archiveNativeBotAgent,
  ContinuedAgentConfigError,
  createNativeBotAgent,
  extractAgentConfigFromSnapshot,
  isSecondaryAgent,
  isOwnedNativeAgent,
  openOrCreateNativeAgent,
  readGroupId,
  type NativeWorkspaceMode,
  type PaseoClient,
} from "./native-bots.ts";
import { createRolloverStore, ROLLOVER_STATE_TTL_MS } from "./rollover-store.ts";
import { createWorkerOwnershipStore, type WorkerOwnershipStore } from "./worker-ownership.ts";
import { createKeyedQueue, writeJsonAtomic, type StoredBot } from "./store.ts";
import {
  extractCompletedTurnsFromTimeline,
  extractPromptText,
  hasMessageIdPrefix,
  isSyntheticRolloverMessage,
  type RawTimelineEntry,
} from "../shared/rollover-turns.ts";

export const COMPACT_MESSAGE_PREFIX = "system:gemini-compact:";
export const STANDARD_WINDOW_MAX_TOKENS = 200_000;
export const ROLLOVER_HARD_CEILING_RATIO = 0.90;
export const LARGE_WINDOW_HARD_CEILING_TOKENS = 230_000;
export const RECENT_CHILD_ACTIVITY_MS = 30 * 60 * 1000;
const HANDOVER_MESSAGE_LIMIT = 4_000;
type FinishedTurn = PluginHookEvents["agent.turn.after"];

export const DEFAULT_ROLLOVER_DEBOUNCE_MS = 5_000;
// Export skips system:* turns entirely. The unanswered original has no exportable reply.
export const ROLLOVER_RESUME_PREFIX = "rollover:resume:";
export { buildRolloverCardData, ROLLOVER_CARD_MAX_BYTES } from "./handoff.ts";

// Matches the provider errors that signal context overflow.
export const OVERFLOW_PATTERN = /prompt is too long|context[_ ]length[_ ]exceeded|exceeds? the (model'?s? )?(maximum )?context|context window|maximum context length|input token count|too many (input )?tokens|ran out of room/i;

export function isContextOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return OVERFLOW_PATTERN.test(message);
}

export function computeRolloverHardCeiling(maxTokens: number): number | null {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return null;
  const ceiling = Math.floor(maxTokens * ROLLOVER_HARD_CEILING_RATIO);
  return maxTokens <= STANDARD_WINDOW_MAX_TOKENS
    ? ceiling
    : Math.min(ceiling, LARGE_WINDOW_HARD_CEILING_TOKENS);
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
    binding: { workspaceId?: string | null; agentId?: string | null },
  ): Promise<StoredBot>;
};

export type RolloverControllerOptions = {
  debounceMs?: number;
  now?: () => number;
  workspaceMode?: NativeWorkspaceMode;
};

function isDisallowedAgent(snap: AgentSnapshot, bot: Pick<StoredBot, "id">): boolean {
  const extra = snap as AgentSnapshot & { internal?: boolean; parentAgentId?: string | null };
  if (snap.archivedAt || snap.background || extra.internal || extra.parentAgentId) return true;
  if (!isOwnedNativeAgent(snap, bot)) return true;
  // Personal chats and group members share the bot identity but never the canonical lifecycle.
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

async function hasBlockingChild(
  paseo: PaseoClient,
  parentAgentId: string,
  nowMs: number,
  ownedDetachedIds?: ReadonlySet<string>,
): Promise<boolean> {
  for await (const agent of eachAgent(paseo)) {
    if (agent.archivedAt) continue;
    const parent = readParentAgentId(agent);
    const isDirectChild = parent === parentAgentId;
    const isDetachedOwned = !parent && Boolean(ownedDetachedIds?.has(agent.id));
    if (!isDirectChild && !isDetachedOwned) continue;
    if (isBusy(agent)) return true;
    if (isDetachedOwned) continue;
    // Paseo updates updatedAt for terminal turn events and exposes it in the agent list.
    const ageMs = nowMs - Date.parse(agent.updatedAt);
    if (ageMs >= 0 && ageMs < RECENT_CHILD_ACTIVITY_MS) return true;
  }
  return false;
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
      // Missing model window metadata: the usage stays unknown.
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

/** Sends a group turn prompt to a member's own Paseo agent using idempotent messageId delivery. */
export async function sendGroupMemberPrompt(
  paseo: PaseoClient,
  agentId: string,
  text: string,
  messageId: string,
): Promise<void> {
  await paseo.agents.ref(agentId).send(text, { messageId, activeTurnBehavior: "queue" });
}

export function createRolloverController(deps: {
  storeReady: Promise<BotStoreHandle>;
  dataPath: Promise<string>;
  workerOwnership?: WorkerOwnershipStore;
  rememberPhotos?: (input: SendToBotInput) => Promise<void>;
  currentHostId: (paseo: PaseoClient) => Promise<string>;
  notify: () => void;
  options?: RolloverControllerOptions;
  /** Bot that owns a ready personal chat; group members have none. */
  readyChatOwner?: (agentId: string) => Promise<string | undefined>;
  /** Ready group member ownership, excluding an active group prompt. */
  readyGroupOwner?: (agentId: string) => Promise<{ botId: string; groupId: string } | undefined>;
  /** Durable personal chat or group member lookup; such agents are never redirected or archived as stale. */
  isChatAgent?: (agentId: string) => Promise<boolean>;
}) {
  const debounceMs = deps.options?.debounceMs ?? DEFAULT_ROLLOVER_DEBOUNCE_MS;
  const now = deps.options?.now ?? (() => Date.now());
  const workspaceMode = deps.options?.workspaceMode;

  const rollingOver = new Set<string>();
  const openingBots = new Map<string, ReturnType<typeof openNativeBot>>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const recovery = createRolloverStore(deps.dataPath);
  const workerOwnership = deps.workerOwnership ?? createWorkerOwnershipStore(deps.dataPath);
  const serializeBot = createKeyedQueue();
  const serializeAgent = createKeyedQueue();
  const queue = createBotQueue({
    storeReady: deps.storeReady,
    dataPath: deps.dataPath,
    serializeBot,
    isRollingOver: (botId) => rollingOver.has(botId),
    now,
  });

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
    if (!agent?.id || agent.background || agent.parentAgentId || turnId?.startsWith("system:rollover:")) return;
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

  function clearDebounceTimer(botId: string): void {
    const timer = pendingTimers.get(botId);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(botId);
    }
  }

  async function handOverChildren(paseo: PaseoClient, bot: StoredBot, parentAgentId: string): Promise<void> {
    const activeAgents: ListedAgent[] = [];
    for await (const agent of eachAgent(paseo)) {
      if (!agent.archivedAt) activeAgents.push(agent);
    }

    const byId = new Map(activeAgents.map((agent) => [agent.id, agent]));
    const isDescendant = (agent: ListedAgent): boolean => {
      let cur = readParentAgentId(agent);
      const seen = new Set<string>([agent.id]);
      while (cur && !seen.has(cur)) {
        if (cur === parentAgentId) return true;
        seen.add(cur);
        const next = byId.get(cur);
        if (!next) return false;
        cur = readParentAgentId(next);
      }
      return false;
    };

    const children: ListedAgent[] = [];
    // Record nested ownership before detaching any direct child, while the tree is still attached.
    for (const agent of activeAgents) {
      const parent = readParentAgentId(agent);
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
        if (!agent || agent.archivedAt || readParentAgentId(agent) !== parentAgentId) return;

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
      let entry = await recovery.get(agentId);
      if (!entry) return null;
      if (!(entry.kind === "archive" && entry.resume) && now() - entry.createdAt >= ROLLOVER_STATE_TTL_MS) {
        await recovery.set(agentId);
        return null;
      }

      const store = await deps.storeReady;
      let bot = await store.get(entry.botId).catch((error) => {
        if (error instanceof Error && error.message === "BOT_NOT_FOUND") return undefined;
        throw error;
      });
      if (!bot) {
        await recovery.set(agentId);
        return null;
      }

      if (entry.kind === "archive" && entry.resume) {
        const resume = entry.resume;
        if (bot.agentId !== agentId && bot.agentId !== resume.targetAgentId) return null;
        const targetRef = paseo.agents.ref(resume.targetAgentId);
        const target = (await targetRef.refresh())?.agent;
        if (!target || target.id !== resume.targetAgentId || target.workspaceId !== resume.workspaceId ||
            isDisallowedAgent(target, bot)) return null;
        // A restart can land after the durable write and before the binding update.
        if (bot.agentId === agentId) {
          bot = await store.bind(bot.id, { workspaceId: resume.workspaceId, agentId: resume.targetAgentId });
          deps.notify();
        }
        const queue = await inspectQueue(targetRef);
        const queued = queue.status === "ok" && queue.items.some((item) => item.id === resume.messageId);
        const page = queued ? null : await targetRef.timeline.refetch({ direction: "tail", limit: 200, wholeTurns: true })
          .catch(() => null);
        const recorded = page?.entries.some(({ item }) => item.type === "user_message" &&
          (item.messageId === resume.messageId || item.clientMessageId === resume.messageId));
        if (!queued && !recorded) {
          await targetRef.send(resume.text, { messageId: resume.messageId, activeTurnBehavior: "queue" });
        }
        entry = { ...entry, resume: undefined };
        await recovery.set(agentId, entry);
      }

      const ref = paseo.agents.ref(agentId);
      const snapshot = await ref.refresh();
      const snap = snapshot?.agent;
      if (!snap || snap.archivedAt) {
        await recovery.set(agentId);
        return null;
      }

      if (entry.kind === "archive") {
        if (!bot.agentId || bot.agentId === agentId) return null;
        if (!isOwnedNativeAgent(snap, bot)) {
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
            if (item.state !== "queued") continue;
            if (item.id.startsWith(ROLLOVER_WRAPUP_PREFIX)) {
              // A legacy housekeeping request belongs to this old session only.
              // The final queue check still waits if it started before withdrawal.
              await ref.queue.withdraw(item.id);
              continue;
            }
            if (item.providerSwitch) continue;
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
      const parentAgentId = readParentAgentId(snap);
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

  /** Throws unless the overflowed session can be replaced now. The next overflow tries again. */
  async function checkReadiness(paseo: PaseoClient, bot: StoredBot, agentId: string) {
    const ref = paseo.agents.ref(agentId);
    const snap = (await ref.refresh().catch(() => null))?.agent;
    if (!snap || isDisallowedAgent(snap, bot)) throw new Error("AGENT_UNAVAILABLE");
    if (snap.status !== "idle" && snap.status !== "error") throw new Error("ROLLOVER_BUSY");
    if ((snap.pendingPermissions?.length ?? 0) > 0) throw new Error("ROLLOVER_PERMISSION_PENDING");

    const usage = await resolveContextUsage(paseo, snap);
    const ceiling = computeRolloverHardCeiling(usage.maxTokens ?? 0);
    const atHardCeiling = ceiling !== null && usage.usedTokens !== null && usage.usedTokens >= ceiling;
    if (atHardCeiling) return { snap, usage, atHardCeiling };

    if ((snap.backgroundWork?.count ?? 0) > 0 || (snap.backgroundWork?.runningCount ?? 0) > 0) {
      throw new Error("ROLLOVER_SUBAGENTS_ACTIVE");
    }
    if (await hasQueuedMessages(ref)) throw new Error("ROLLOVER_BUSY");

    const ownedDetached = new Set(
      (await workerOwnership.list(bot.id)).filter((item) => item.detachedAt !== null).map((item) => item.workerId),
    );
    for (const [workerId, rec] of await recovery.list()) {
      if (rec.kind === "child" && rec.botId === bot.id) ownedDetached.add(workerId);
    }
    if (await hasBlockingChild(paseo, agentId, now(), ownedDetached)) throw new Error("ROLLOVER_SUBAGENTS_ACTIVE");

    return { snap, usage, atHardCeiling };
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

  /** Replaces a session whose context overflowed with a fresh one that carries over its recent turns. */
  async function recoverOverflow(
    paseo: PaseoClient,
    botId: string,
    params: {
      expectedAgentId: string;
      failedTurnId: string | null;
      usage: { usedTokens: number | null; maxTokens: number | null };
    },
  ): Promise<void> {
    if (rollingOver.has(botId)) {
      throw new Error("ROLLOVER_IN_PROGRESS");
    }

    clearDebounceTimer(botId);
    rollingOver.add(botId);
    try {
      const store = await deps.storeReady;
      const bot = await store.get(botId);

      const oldAgentId = params.expectedAgentId;
      if (bot.agentId !== oldAgentId) throw new Error("AGENT_UNAVAILABLE");

      const hostId = await deps.currentHostId(paseo);
      const dataRoot = await deps.dataPath;
      const readiness = await checkReadiness(paseo, bot, oldAgentId);
      const oldRef = paseo.agents.ref(oldAgentId);
      const usage = readiness.usage.usedTokens === null ? params.usage : readiness.usage;

      const entries = await readHandoffTimeline(oldRef, bot.slug);

      let resumeText = "";
      const failed = findFailedPrompt(entries, params.failedTurnId)?.item;
      if (hasMessageIdPrefix(failed, ROLLOVER_RESUME_PREFIX)) throw new Error("ROLLOVER_RESUME_OVERFLOW");

      // Replay a confirmed unanswered user turn only. The exporter ignores the original
      // because there is no assistant reply, and keeps the recovered prompt/reply pair.
      const hasReply = entries.some((entry) =>
        entry.turnId === params.failedTurnId && entry.item?.type === "assistant_message" && entry.item.text?.trim(),
      );
      if (params.failedTurnId && failed?.type === "user_message" && !hasReply &&
          !failed.images?.length && !isSyntheticRolloverMessage(failed)) {
        resumeText = failed.text ?? "";
      }

      const turns = extractCompletedTurnsFromTimeline(entries, HANDOFF_MAX_TURNS);
      const rolledOverAt = new Date(now()).toISOString();
      const newAgentId = randomUUID();
      let handoffTurns = 0;
      const created = await createNativeBotAgent(paseo, bot, {
        hostId,
        dataRoot,
        agentId: newAgentId,
        continuedConfig: extractAgentConfigFromSnapshot(readiness.snap),
        beforeCreate: async () => {
          handoffTurns = await saveSessionHandoff(store.paths.handoffsDir, bot.slug, {
            targetAgentId: newAgentId,
            previousAgentId: oldAgentId,
            rolledOverAt,
            turns,
          });
        },
        workspaceMode,
      }).catch(async (error: unknown) => {
        if (error instanceof ContinuedAgentConfigError) {
          const warningId = "system:rollover:model-unavailable:" +
            createHash("sha256").update(JSON.stringify([oldAgentId, params.failedTurnId])).digest("hex");
          await appendRecoveryModelWarning(paseo, oldAgentId, warningId, new Date(now()))
            .catch((displayError: unknown) => logRecoveryError("archive", oldAgentId, displayError));
        }
        throw error;
      });

      const baseItem = {
        botId: bot.id,
        botName: bot.name,
        reason: "overflow" as const,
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

      // Persist both the archive and any unanswered prompt before changing the binding.
      await recovery.set(oldAgentId, {
        kind: "archive", botId: bot.id, createdAt: now(), waitForQueue: readiness.atHardCeiling,
        ...(card.resumed ? {
          resume: {
            workspaceId: created.workspaceId,
            targetAgentId: created.agentId,
            messageId: `${ROLLOVER_RESUME_PREFIX}${created.agentId}`,
            text: resumeText,
          },
        } : {}),
      });
      await store.bind(bot.id, { workspaceId: created.workspaceId, agentId: created.agentId });
      deps.notify();

      // A transport error leaves the saved request in place for startup and periodic recovery.
      await processRecovery(paseo, oldAgentId).catch((error) => logRecoveryError("archive", oldAgentId, error));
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
    const personalOwner = primary ? undefined : await deps.readyChatOwner?.(agent.id);
    const groupOwner = primary || personalOwner ? undefined : await deps.readyGroupOwner?.(agent.id);
    const botId = primary?.id ?? personalOwner ?? groupOwner?.botId;
    if (!botId) return;
    async function isReadyGroupOwner() {
      const current = await deps.readyGroupOwner?.(agent.id);
      return Boolean(groupOwner && current?.botId === botId && current?.groupId === groupOwner.groupId);
    }
    await serializeBot(botId, async () => {
      if (rollingOver.has(botId) || await recovery.get(agent.id)) return;
      const bot = await store.get(botId);
      if (primary ? bot.agentId !== agent.id : groupOwner
        ? !await isReadyGroupOwner() : await deps.readyChatOwner?.(agent.id) !== botId) return;
      const ref = paseo.agents.ref(agent.id);
      const snap = (await ref.refresh())?.agent;
      if (!snap || snap.id !== agent.id || snap.provider !== "antigravity" ||
          !/^gemini-/i.test(snap.model ?? "") || !isOwnedNativeAgent(snap, bot) ||
          isSecondaryAgent(snap) !== (primary == null) ||
          readGroupId(snap) !== (groupOwner?.groupId ?? null) || snap.archivedAt || snap.background ||
          readParentAgentId(snap) || snap.labels?.["nexus-job"] || snap.labels?.["paseo.schedule-id"] ||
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
      if (used < 200_000 ? !state?.latched : state?.latched || state?.turnId === turnId) return;
      const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
      const prompt = page?.entries.findLast(({ item }) => item.type === "user_message" ||
        (item.type === "tool_call" && item.agentMessage?.event === "message"));
      if (!prompt || prompt.turnId !== turnId) return;
      if (page?.entries.some(({ item, turnId: id }) => id === turnId && item.type === "user_message" &&
          hasMessageIdPrefix(item, COMPACT_MESSAGE_PREFIX))) return;
      if (prompt.item.type === "user_message" && /^\/compact(?:\s|$)/i.test(prompt.item.text.trim())) return;
      if (used < 200_000) {
        await writeJsonAtomic(file, { ...state, latched: false });
        return;
      }
      const queue = await inspectQueue(ref);
      if (queue.status !== "ok" || queue.held || queue.items.length || (groupOwner && !await isReadyGroupOwner())) return;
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
    if (rollingOver.has(bot.id)) return;
    if (event.outcome.kind !== "failed" || !isContextOverflowError(event.outcome.error?.message)) return;

    const ref = paseo.agents.ref(event.agent.id);
    const snap = (await ref.refresh().catch(() => null))?.agent;
    if (!snap || isDisallowedAgent(snap, bot)) return;

    const usage = await resolveContextUsage(paseo, snap);
    clearDebounceTimer(bot.id);

    const timer = setTimeout(() => {
      pendingTimers.delete(bot.id);
      void serializeBot(bot.id, () => recoverOverflow(paseo, bot.id, {
        expectedAgentId: event.agent.id,
        failedTurnId: event.turnId,
        usage,
      })).catch((error) => {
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
          console.error(`Bots overflow recovery (${bot.slug}):`, code);
        }
      });
    }, debounceMs);
    timer.unref?.();
    pendingTimers.set(bot.id, timer);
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
    ...queue,
    openBot,
    sendToBot,
    sendToBotDetailed,
    sendToBotTool,
    handleStaleBotTurn,
    listPendingChildHandovers,
    hasRecoveryWork: async () => (await recovery.list()).length > 0,
    recover,
    compactGeminiAfterTurn,
    handleAgentTurnAfter,
    reloadIdleBots,
    dispose,
    // Exposed for tests to wait for a recovery to settle.
    _state: {
      isRollingOver: (botId: string) => rollingOver.has(botId),
      pendingCount: () => pendingTimers.size,
    },
  };
}
