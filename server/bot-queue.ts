/** The queue of a bot's current session: list, delete, edit and steer waiting messages. */
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BotQueuedItem } from "../shared/bots.ts";
import type { RawTimelineEntry } from "../shared/rollover-turns.ts";
import { stableUuid } from "./agents.ts";
import type { PaseoClient } from "./native-bots.ts";
import { writeJsonAtomic, type StoredBot } from "./store.ts";

// Wrap-up prompts are no longer sent. Old ones can still sit in a queue or timeline.
export const ROLLOVER_WRAPUP_PREFIX = "system:rollover:wrapup:";

export type AgentSnapshot = NonNullable<Awaited<ReturnType<ReturnType<PaseoClient["agents"]["ref"]>["refresh"]>>>["agent"];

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

export async function inspectQueue(ref: ReturnType<PaseoClient["agents"]["ref"]>): Promise<QueueInspection> {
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

export async function hasQueuedMessages(ref: ReturnType<PaseoClient["agents"]["ref"]>): Promise<boolean> {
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

export function createBotQueue(deps: {
  storeReady: Promise<{ get: (id: string) => Promise<StoredBot> }>;
  dataPath: Promise<string>;
  serializeBot: <T>(botId: string, work: () => Promise<T>) => Promise<T>;
  isRollingOver: (botId: string) => boolean;
  now: () => number;
}) {
  async function listBotQueue(paseo: PaseoClient, botId: string) {
    const store = await deps.storeReady;
    const bot = await store.get(botId);
    const isRolling = deps.isRollingOver(bot.id);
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
    return deps.serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (deps.isRollingOver(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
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
      isRollingOver: deps.isRollingOver(botId),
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
    return deps.serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (deps.isRollingOver(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
      if (!bot.agentId) throw new Error("AGENT_UNAVAILABLE");
      const ref = paseo.agents.ref(bot.agentId);
      const journalFile = await queueEditJournalFile(bot.id, messageId);
      const priorJournal = await readQueueEditJournal(journalFile);

      // Reconcile any prior unfinished edit for this message before touching the queue.
      if (priorJournal && priorJournal.agentId === bot.agentId) {
        const repPresence = await reconcileMessagePresence(ref, priorJournal.replacementMessageId);
        if (repPresence === "present") {
          await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: deps.now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: true, newMessageId: priorJournal.replacementMessageId, reason: null };
        }
        const rbPresence = await reconcileMessagePresence(ref, priorJournal.rollbackMessageId);
        if (rbPresence === "present") {
          await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: deps.now() });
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
              await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: deps.now() });
              const latest = await safeListBotQueue(paseo, botId, bot.agentId);
              return { ...latest, edited: true, newMessageId: priorJournal.replacementMessageId, reason: null };
            } catch {
              const after = await reconcileMessagePresence(ref, priorJournal.replacementMessageId);
              if (after === "present") {
                await writeJsonAtomic(journalFile, { ...priorJournal, phase: "done", updatedAt: deps.now() });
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

      const replacementId = newMessageId?.trim() || stableUuid("nexus-bots:queue-edit", bot.id, messageId, text);
      const rollbackId = stableUuid("nexus-bots:queue-rollback", bot.id, messageId);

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
        updatedAt: deps.now(),
      };
      await writeJsonAtomic(journalFile, journal);

      let withdrawTarget: Awaited<ReturnType<NonNullable<typeof ref.queue>["withdraw"]>>;
      try {
        withdrawTarget = await ref.queue.withdraw(messageId);
      } catch {
        // Withdraw outcome is ambiguous: verify whether original is still queued before reporting.
        const postWithdraw = await inspectQueue(ref);
        if (postWithdraw.status === "ok" && postWithdraw.items.some((item) => item.id === messageId)) {
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: deps.now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: false, restored: true, reason: "withdraw_failed", error: "QUEUE_EDIT_FAILED" };
        }
        await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: deps.now() });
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
        await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: deps.now() });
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
        updatedAt: deps.now(),
      };
      await writeJsonAtomic(journalFile, journal);

      try {
        await ref.send(text, {
          messageId: replacementId,
          activeTurnBehavior: "queue",
          attachments: originalAttachments as NonNullable<Parameters<typeof ref.send>[1]>["attachments"],
        });
        await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: deps.now() });
        const latest = await safeListBotQueue(paseo, botId, bot.agentId);
        return { ...latest, edited: true, newMessageId: replacementId, reason: null };
      } catch {
        // Reconcile BEFORE any rollback so a lost ack after daemon acceptance never duplicates!
        const presence = await reconcileMessagePresence(ref, replacementId);
        if (presence === "present") {
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: deps.now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return { ...latest, edited: true, newMessageId: replacementId, reason: null };
        }
        if (presence === "unknown") {
          await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: deps.now() });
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
        await writeJsonAtomic(journalFile, { ...journal, phase: "restoring", updatedAt: deps.now() });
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
          await writeJsonAtomic(journalFile, { ...journal, phase: "done", updatedAt: deps.now() });
          const latest = await safeListBotQueue(paseo, botId, bot.agentId);
          return {
            ...latest,
            edited: false,
            restored: true,
            reason: "reenqueue_failed",
            error: "QUEUE_EDIT_FAILED",
          };
        }
        await writeJsonAtomic(journalFile, { ...journal, phase: "uncertain", updatedAt: deps.now() });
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
    return deps.serializeBot(botId, async () => {
      const store = await deps.storeReady;
      const bot = await store.get(botId);
      if (deps.isRollingOver(bot.id)) throw new Error("ROLLOVER_IN_PROGRESS");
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
      if (!canSafelySteerSnapshot(snap, target.text ?? "", { isRollingOver: deps.isRollingOver(bot.id) })) {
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

  return { listBotQueue, deleteBotQueuedMessage, editBotQueuedMessage, steerBotQueuedMessage };
}
