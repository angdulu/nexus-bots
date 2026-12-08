import { randomUUID } from "node:crypto";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import {
  ROLLOVER_TIMELINE_KIND,
  ROLLOVER_TIMELINE_VERSION,
  type RolloverTimelineData,
} from "../shared/pets.ts";
import {
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_TURNS,
  MEMORY_SOFT_CAP_BYTES,
  clearHandoffFile,
  formatHandoffDocument,
  resolveBotMemoryPath,
  writeHandoffFile,
  type HandoffTurn,
} from "./memory.ts";
import {
  archiveNativeBotAgent,
  createNativeBotAgent,
  extractAgentConfigFromSnapshot,
  isOwnedNativeAgent,
  type NativeWorkspaceMode,
  type PaseoClient,
} from "./native-bots.ts";
import type { StoredBot } from "./store.ts";

export const STANDARD_WINDOW_MAX_TOKENS = 200_000;
export const STANDARD_WINDOW_RATIO = 0.78;
export const LARGE_WINDOW_RATIO = 0.80;
export const LARGE_WINDOW_CAP_TOKENS = 200_000;

export const DEFAULT_ROLLOVER_DEBOUNCE_MS = 5_000;
export const DEFAULT_ROLLOVER_COOLDOWN_MS = 30 * 60 * 1000;
export const DEFAULT_WRAPUP_TIMEOUT_MS = 180_000;
export const ROLLOVER_MESSAGE_ID_PREFIX = "system:rollover:";
export const ROLLOVER_WRAPUP_PREFIX = "system:rollover:wrapup:";

// Exact overflow pattern shared with discord-bots/src/context-status.js:9.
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
 * Threshold rules (settled in nexus/projects/discord-multiagent-bots.md #6):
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
    `1. Update your private bot memory file \`${memoryPath}\` with active/unfinished threads and continuity context for this conversation (preserve any \`## Role & Tone\` section; keep total size <= ${MEMORY_SOFT_CAP_BYTES} bytes / 8 KiB).`,
    "2. If this conversation produced a confirmed durable decision, fact, or status change that belongs in shared long-term memory, save it to the right `nexus/` page per `AGENTS.md` and `nexus/schema.md` §4.6 step 8 (do not delete/rename pages or edit admissions prose without approval).",
    "3. Reply in one short line stating what was saved (or 'Nothing new to save.').",
  ].join("\n");
}

type RawTimelineEntry = {
  seqStart?: number;
  turnId?: string;
  item?: {
    type?: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    callId?: string;
    agentMessage?: {
      event?: string;
      text?: string;
      sender?: {
        id?: string;
        title?: string | null;
      } | null;
    } | null;
  };
};

function isSyntheticRolloverMessage(item: RawTimelineEntry["item"]): boolean {
  if (!item || item.type !== "user_message") return false;
  const clientId = typeof item.clientMessageId === "string" ? item.clientMessageId : "";
  const msgId = typeof item.messageId === "string" ? item.messageId : "";
  return clientId.startsWith(ROLLOVER_MESSAGE_ID_PREFIX) || msgId.startsWith(ROLLOVER_MESSAGE_ID_PREFIX);
}

function extractPromptText(item: RawTimelineEntry["item"]): { isPrompt: boolean; text: string } {
  if (!item) return { isPrompt: false, text: "" };
  if (item.type === "user_message") {
    return { isPrompt: true, text: typeof item.text === "string" ? item.text.trim() : "" };
  }
  // Agent-to-agent prompts (send_agent_prompt) appear as tool_call items with agentMessage.event === "message".
  if (item.type === "tool_call" && item.agentMessage?.event === "message") {
    const raw = typeof item.agentMessage.text === "string" ? item.agentMessage.text.trim() : "";
    if (!raw) return { isPrompt: true, text: "" };
    const senderTitle = typeof item.agentMessage.sender?.title === "string" ? item.agentMessage.sender.title.trim() : "";
    return { isPrompt: true, text: senderTitle ? `[${senderTitle}] ${raw}` : raw };
  }
  return { isPrompt: false, text: "" };
}

/**
 * Extracts the last `maxTurns` completed (prompt + assistant) turns from a Paseo timeline page,
 * supporting both human `user_message` turns and `agentMessage` (`send_agent_prompt`) turns while
 * strictly excluding synthetic `system:rollover:*` wrap-up turns.
 */
export function extractCompletedTurnsFromTimeline(
  entries: readonly RawTimelineEntry[] | undefined,
  maxTurns: number = HANDOFF_MAX_TURNS,
): HandoffTurn[] {
  if (!Array.isArray(entries) || entries.length === 0 || maxTurns <= 0) return [];

  const sorted = entries
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => {
      const seqA = typeof a.entry.seqStart === "number" ? a.entry.seqStart : a.idx;
      const seqB = typeof b.entry.seqStart === "number" ? b.entry.seqStart : b.idx;
      return seqA !== seqB ? seqA - seqB : a.idx - b.idx;
    })
    .map((wrapper) => wrapper.entry);

  const ignoredTurnIds = new Set<string>();
  for (const entry of sorted) {
    if (entry.turnId && isSyntheticRolloverMessage(entry.item)) {
      ignoredTurnIds.add(entry.turnId);
    }
  }

  type Bucket = { order: number; user: string[]; assistant: string[] };
  const byTurnId = new Map<string, Bucket>();
  const sequential: Bucket[] = [];
  let currentSequential: Bucket | null = null;
  let skipSequential = false;
  let orderSeq = 0;

  for (const entry of sorted) {
    const item = entry.item;
    if (!item) continue;
    const prompt = extractPromptText(item);
    const isAssistant = item.type === "assistant_message";
    if (!prompt.isPrompt && !isAssistant) continue;
    const text = isAssistant ? (typeof item.text === "string" ? item.text.trim() : "") : prompt.text;

    if (entry.turnId) {
      if (ignoredTurnIds.has(entry.turnId)) continue;
      if (!text) continue;
      let bucket = byTurnId.get(entry.turnId);
      if (!bucket) {
        bucket = { order: orderSeq++, user: [], assistant: [] };
        byTurnId.set(entry.turnId, bucket);
      }
      if (prompt.isPrompt) bucket.user.push(text);
      else bucket.assistant.push(text);
      continue;
    }

    if (prompt.isPrompt) {
      if (isSyntheticRolloverMessage(item)) {
        skipSequential = true;
        currentSequential = null;
        continue;
      }
      skipSequential = false;
      if (!text) continue;
      currentSequential = { order: orderSeq++, user: [text], assistant: [] };
      sequential.push(currentSequential);
    } else if (isAssistant) {
      if (skipSequential || !currentSequential || !text) continue;
      currentSequential.assistant.push(text);
    }
  }

  const allBuckets = [...byTurnId.values(), ...sequential].sort((a, b) => a.order - b.order);
  const completed: HandoffTurn[] = [];
  for (const bucket of allBuckets) {
    const user = bucket.user.join("\n").trim();
    const assistant = bucket.assistant.join("\n\n").trim();
    if (user && assistant) completed.push({ user, assistant });
  }
  return completed.slice(-maxTurns);
}

function fitPreviewText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(JSON.stringify(text), "utf8") - 2 <= maxBytes) return text;

  let bytes = Buffer.byteLength("…", "utf8");
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(JSON.stringify(character), "utf8") - 2;
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

export function buildRolloverCardData(
  data: RolloverTimelineData,
  turns: readonly HandoffTurn[],
): RolloverTimelineData {
  if (!turns.length) return data;

  const card = { ...data, turns: [...turns] };
  if (Buffer.byteLength(JSON.stringify(card), "utf8") <= HANDOFF_MAX_BYTES) return card;

  // Count JSON field overhead and escapes so quotes and newlines fit the same cap as UTF-8 text.
  const emptyCard = { ...data, turns: turns.map(() => ({ user: "", assistant: "" })) };
  const bytesPerTurn = Math.floor(
    (HANDOFF_MAX_BYTES - Buffer.byteLength(JSON.stringify(emptyCard), "utf8")) / turns.length,
  );
  const userBytes = Math.floor(bytesPerTurn / 3);
  if (userBytes < 3) return data;
  return {
    ...data,
    turns: turns.map(({ user, assistant }) => {
      const userPreview = fitPreviewText(user, userBytes);
      const remainingBytes = bytesPerTurn - (Buffer.byteLength(JSON.stringify(userPreview), "utf8") - 2);
      return { user: userPreview, assistant: fitPreviewText(assistant, remainingBytes) };
    }),
  };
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
  const labels = snap.labels ?? {};
  if (labels["paseo.parent-agent-id"]) return true;
  if (labels["discord-channel"] || labels["discord-parent"] || labels["discord-parent-channel"]) return true;
  if (labels["nexus-job"] || labels["paseo.schedule-id"]) return true;
  return false;
}

async function hasLiveChildSubagent(paseo: PaseoClient, parentAgentId: string): Promise<boolean> {
  let cursor: string | undefined;
  do {
    // Must pass includeBackground: true so agents in background bot workspaces are returned.
    const page = await paseo.agents.list({ includeBackground: true, page: { limit: 100, cursor } });
    for (const { agent } of page.entries) {
      if (agent.archivedAt) continue;
      const extra = agent as typeof agent & { parentAgentId?: string | null };
      const isChild = extra.parentAgentId === parentAgentId || agent.labels?.["paseo.parent-agent-id"] === parentAgentId;
      if (!isChild) continue;
      if (agent.status === "running" || agent.status === "initializing") {
        return true;
      }
    }
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
  return false;
}

async function hasQueuedMessages(ref: ReturnType<PaseoClient["agents"]["ref"]>): Promise<boolean> {
  const queueHandle = ref.queue;
  if (!queueHandle || typeof queueHandle.list !== "function") return false;
  try {
    const state = await queueHandle.list();
    return (state?.items?.length ?? 0) > 0;
  } catch {
    // Be conservative if queue state cannot be inspected? Wait: if a mock or older server doesn't support queue,
    // treat unsupported errors as empty; real Paseo 0.19.3 always returns { items }.
    return false;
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

export function createRolloverController(deps: {
  storeReady: Promise<BotStoreHandle>;
  dataPath: Promise<string>;
  currentHostId: (paseo: PaseoClient) => Promise<string>;
  notify: () => void;
  options?: RolloverControllerOptions;
}) {
  const debounceMs = deps.options?.debounceMs ?? DEFAULT_ROLLOVER_DEBOUNCE_MS;
  const cooldownMs = deps.options?.cooldownMs ?? DEFAULT_ROLLOVER_COOLDOWN_MS;
  const wrapUpTimeoutMs = deps.options?.wrapUpTimeoutMs ?? DEFAULT_WRAPUP_TIMEOUT_MS;
  const now = deps.options?.now ?? (() => Date.now());
  const workspaceMode = deps.options?.workspaceMode;

  const rollingOver = new Set<string>();
  const deferredRollover = new Set<string>();
  const cooldownUntil = new Map<string, number>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();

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

  async function checkReadiness(
    paseo: PaseoClient,
    bot: StoredBot,
    agentId: string,
    { allowOverflowStatus }: { allowOverflowStatus: boolean },
  ): Promise<{ ready: true; snap: AgentSnapshot } | { ready: false; code: string; deferrable: boolean }> {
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

    const bgCount = snap.backgroundWork?.count ?? 0;
    const bgRunning = snap.backgroundWork?.runningCount ?? 0;
    if (bgCount > 0 || bgRunning > 0) {
      return { ready: false, code: "ROLLOVER_SUBAGENTS_ACTIVE", deferrable: true };
    }

    if (await hasQueuedMessages(ref)) {
      return { ready: false, code: "ROLLOVER_BUSY", deferrable: true };
    }

    if (await hasLiveChildSubagent(paseo, agentId)) {
      return { ready: false, code: "ROLLOVER_SUBAGENTS_ACTIVE", deferrable: true };
    }

    return { ready: true, snap };
  }

  async function appendRolloverItem(
    paseo: PaseoClient,
    agentId: string,
    data: RolloverTimelineData,
  ): Promise<void> {
    const ref = paseo.agents.ref(agentId);
    if (!ref.timeline || typeof ref.timeline.append !== "function") return;
    try {
      await ref.timeline.append({
        type: "plugin",
        id: `${ROLLOVER_MESSAGE_ID_PREFIX}${data.direction}`,
        kind: ROLLOVER_TIMELINE_KIND,
        version: ROLLOVER_TIMELINE_VERSION,
        data,
      });
    } catch (error) {
      console.error("Bots rollover timeline item:", error instanceof Error ? error.message : error);
    }
  }

  async function executeRollover(
    paseo: PaseoClient,
    botId: string,
    params: {
      expectedAgentId?: string;
      reason: "threshold" | "manual" | "overflow";
      skipWrapUp?: boolean;
      usage?: { usedTokens: number | null; maxTokens: number | null };
    },
  ): Promise<{
    workspaceId: string;
    agentId: string;
    archivedAgentId: string | null;
    pet: StoredBot;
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
      if (bot.mode !== "native") throw new Error("NOT_NATIVE_BOT");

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
          pet: updated,
          handoffTurns: 0,
          wrapUpSummary: null,
        };
      }

      const readiness = await checkReadiness(paseo, bot, oldAgentId, {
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
      let effectiveReason: "threshold" | "manual" | "overflow" = params.reason;
      let wrapUpSummary: string | null = null;
      const usage = params.usage ?? await resolveContextUsage(paseo, latestSnap);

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

        // If a human queued a follow-up while wrap-up ran, abort before archiving so no message is lost.
        if (await hasQueuedMessages(oldRef)) {
          if (params.reason !== "manual") deferredRollover.add(bot.id);
          throw new Error("ROLLOVER_BUSY");
        }
      }

      // Extract last ~4 completed turns (excluding synthetic system:rollover:* turns).
      let turns: HandoffTurn[] = [];
      if (oldRef.timeline && typeof oldRef.timeline.refetch === "function") {
        try {
          const page = await oldRef.timeline.refetch({
            direction: "tail",
            limit: 24,
            wholeTurns: true,
          });
          turns = extractCompletedTurnsFromTimeline(page?.entries, HANDOFF_MAX_TURNS);
        } catch (error) {
          console.error(`Bots rollover timeline refetch (${bot.slug}):`, error instanceof Error ? error.message : error);
        }
      }

      const rolledOverAt = new Date(now()).toISOString();
      const newAgentId = randomUUID();
      const handoff = formatHandoffDocument({
        targetAgentId: newAgentId,
        previousAgentId: oldAgentId,
        rolledOverAt,
        turns,
      });

      // Write handoff BEFORE creating the new agent so agent.open.before injects it on create.
      if (handoff.content) {
        await writeHandoffFile(store.paths.handoffsDir, bot.slug, handoff.content);
      } else {
        await clearHandoffFile(store.paths.handoffsDir, bot.slug);
      }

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
        handoffTurns: handoff.includedTurns,
        usageUsedTokens: usage.usedTokens,
        usageMaxTokens: usage.maxTokens,
        rolledOverAt,
      };

      await appendRolloverItem(paseo, created.agentId, buildRolloverCardData({
        ...baseItem,
        direction: "continued",
      }, handoff.turns));
      await appendRolloverItem(paseo, oldAgentId, {
        ...baseItem,
        direction: "archived",
      });

      const updated = await store.bind(bot.id, {
        workspaceId: created.workspaceId,
        agentId: created.agentId,
        lastRolledOverAt: rolledOverAt,
      });
      deferredRollover.delete(bot.id);
      cooldownUntil.delete(bot.id);
      deps.notify();

      const archivedAgentId = await archiveNativeBotAgent(paseo, bot, oldAgentId).catch((error) => {
        console.error(`Bots rollover archive (${bot.slug}):`, error instanceof Error ? error.message : error);
        return null;
      });

      return {
        workspaceId: created.workspaceId,
        agentId: created.agentId,
        archivedAgentId,
        pet: updated,
        handoffTurns: handoff.includedTurns,
        wrapUpSummary,
      };
    } finally {
      rollingOver.delete(botId);
    }
  }

  async function handleAgentTurnAfter(
    event: PluginHookEvents["agent.turn.after"],
    paseo: PaseoClient,
  ): Promise<void> {
    if (!event?.agent?.id) return;
    // Fast-path exclusion for background helpers and child subagents.
    if (event.agent.background || event.agent.parentAgentId) return;

    const store = await deps.storeReady;
    const bot = await store.findByAgentId(event.agent.id);
    if (!bot || bot.mode !== "native") return;
    if (bot.rollover?.enabled === false) return;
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
        usage,
      }).catch((error) => {
        const code = error instanceof Error ? error.message : String(error);
        const quietCodes = new Set([
          "ROLLOVER_BUSY",
          "ROLLOVER_SUBAGENTS_ACTIVE",
          "ROLLOVER_PERMISSION_PENDING",
          "ROLLOVER_IN_PROGRESS",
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
      if (bot.mode !== "native") continue;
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

  return {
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
