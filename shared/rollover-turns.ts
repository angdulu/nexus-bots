export const ROLLOVER_MESSAGE_ID_PREFIX = "system:rollover:";

export type RawTimelineEntry = {
  seqStart?: number;
  turnId?: string;
  item?: {
    type?: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    images?: readonly unknown[];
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

export type CompletedTurn = { user: string; assistant: string; assistantSeqs: number[] };

export function hasMessageIdPrefix(item: RawTimelineEntry["item"], prefix: string): boolean {
  return Boolean(item?.clientMessageId?.startsWith(prefix) || item?.messageId?.startsWith(prefix));
}

export function isSyntheticRolloverMessage(item: RawTimelineEntry["item"]): boolean {
  return item?.type === "user_message" && hasMessageIdPrefix(item, ROLLOVER_MESSAGE_ID_PREFIX);
}

export function extractPromptText(item: RawTimelineEntry["item"]): { isPrompt: boolean; text: string } {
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
 * Extracts the last `maxTurns` turns with assistant replies from a Paseo timeline page,
 * supporting both human `user_message` turns and `agentMessage` (`send_agent_prompt`) turns while
 * strictly excluding synthetic `system:rollover:*` wrap-up turns.
 */
export function extractCompletedTurnsFromTimeline(
  entries: readonly RawTimelineEntry[] | undefined,
  maxTurns: number,
): CompletedTurn[] {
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

  type Bucket = { order: number; user: string[]; assistant: string[]; assistantSeqs: number[]; afterTool?: boolean };

  // Paseo shows only the messages after the last tool call as the answer; earlier ones are progress notes.
  function addAssistant(bucket: Bucket, text: string, seq: number | undefined) {
    if (bucket.afterTool) {
      bucket.assistant = [];
      bucket.assistantSeqs = [];
      bucket.afterTool = false;
    }
    bucket.assistant.push(text);
    if (typeof seq === "number") bucket.assistantSeqs.push(seq);
  }
  const markToolCall = (bucket: Bucket | null | undefined) => {
    if (bucket && bucket.assistant.length) bucket.afterTool = true;
  };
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
    if (!prompt.isPrompt && !isAssistant) {
      if (item.type === "tool_call") {
        if (entry.turnId) markToolCall(byTurnId.get(entry.turnId));
        else if (!skipSequential) markToolCall(currentSequential);
      }
      continue;
    }
    const text = isAssistant ? (typeof item.text === "string" ? item.text.trim() : "") : prompt.text;

    if (entry.turnId) {
      if (ignoredTurnIds.has(entry.turnId)) continue;
      if (!text) continue;
      let bucket = byTurnId.get(entry.turnId);
      if (!bucket) {
        bucket = { order: orderSeq++, user: [], assistant: [], assistantSeqs: [] };
        byTurnId.set(entry.turnId, bucket);
      }
      if (prompt.isPrompt) bucket.user.push(text);
      else addAssistant(bucket, text, entry.seqStart);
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
      currentSequential = { order: orderSeq++, user: [text], assistant: [], assistantSeqs: [] };
      sequential.push(currentSequential);
    } else if (isAssistant) {
      if (skipSequential || !currentSequential || !text) continue;
      addAssistant(currentSequential, text, entry.seqStart);
    }
  }

  const allBuckets = [...byTurnId.values(), ...sequential].sort((a, b) => a.order - b.order);
  const completed: CompletedTurn[] = [];
  for (const bucket of allBuckets) {
    const user = bucket.user.join("\n").trim();
    const assistantSeqs = bucket.assistantSeqs.length === bucket.assistant.length ? bucket.assistantSeqs : [];
    const finalReply = bucket.assistant.at(-1);
    if (!finalReply) continue;
    // Scheduled turns can have no visible prompt. Carry their final answer without progress messages.
    completed.push({
      user,
      assistant: user ? bucket.assistant.join("\n\n") : finalReply,
      assistantSeqs: user ? assistantSeqs : assistantSeqs.slice(-1),
    });
  }
  return completed.slice(-maxTurns);
}
