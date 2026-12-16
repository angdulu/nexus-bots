/** Reads a group member's Paseo timeline as turns, so a reply is only ever tied to its own prompt. */

/** Every prompt a group sends carries this message ID prefix. */
export const GROUP_PROMPT_ID_PREFIX = "grp_";

/** Paseo's default prompt when it resumes agents that a daemon restart interrupted. */
export const DEFAULT_RESUME_PROMPT = "Resume working.";

export type GroupTimelineEntry = {
  seqStart?: number;
  turnId?: string;
  turnMetrics?: readonly unknown[];
  item?: {
    type?: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
  };
};

export type GroupTimelineTurn = {
  turnId: string | null;
  /** IDs of every prompt in the turn; Paseo can release several queued prompts as one turn. */
  promptIds: string[];
  promptTexts: string[];
  entries: GroupTimelineEntry[];
};

/** Splits timeline entries into turns, oldest first. */
export function groupTimelineTurns(entries: readonly GroupTimelineEntry[] | undefined): GroupTimelineTurn[] {
  if (!Array.isArray(entries)) return [];
  const ordered = (entries as readonly GroupTimelineEntry[])
    .map((entry, idx) => ({ entry, idx, seq: typeof entry.seqStart === "number" ? entry.seqStart : idx }))
    .sort((a, b) => a.seq - b.seq || a.idx - b.idx);

  const turns: GroupTimelineTurn[] = [];
  const byId = new Map<string, GroupTimelineTurn>();
  for (const { entry } of ordered) {
    const turnId = entry.turnId || null;
    const isPrompt = entry.item?.type === "user_message";
    let turn = turnId ? byId.get(turnId) : turns.at(-1);
    // Imported history can lack turn IDs; there a prompt after any output starts the next turn.
    if (!turn || (!turnId && (turn.turnId !== null ||
        (isPrompt && turn.entries.some((e) => e.item?.type !== "user_message"))))) {
      turn = { turnId, promptIds: [], promptTexts: [], entries: [] };
      turns.push(turn);
      if (turnId) byId.set(turnId, turn);
    }
    turn.entries.push(entry);
    if (!isPrompt) continue;
    turn.promptTexts.push(entry.item?.text?.trim() ?? "");
    for (const id of [entry.item?.messageId, entry.item?.clientMessageId]) {
      const value = typeof id === "string" ? id.trim() : "";
      if (value && !turn.promptIds.includes(value)) turn.promptIds.push(value);
    }
  }
  return turns;
}

function isResumeTurn(turn: GroupTimelineTurn | undefined, resumePrompt: string): boolean {
  return turn?.promptTexts.length === 1 && turn.promptTexts[0] === resumePrompt.trim()
    && !turn.promptIds.some((id) => id.startsWith(GROUP_PROMPT_ID_PREFIX));
}

/** The turn at `index`, preceded by the interrupted turns it resumes. */
export function turnsResumedBy(
  turns: readonly GroupTimelineTurn[],
  index: number,
  resumePrompt: string,
): GroupTimelineTurn[] {
  let start = index;
  while (start > 0 && isResumeTurn(turns[start], resumePrompt)) start -= 1;
  return turns.slice(start, index + 1);
}

/** The turn that holds `messageId`, followed by the turns that resumed it. Empty if it is not there. */
export function turnsOfPrompt(
  turns: readonly GroupTimelineTurn[],
  messageId: string,
  resumePrompt: string,
): GroupTimelineTurn[] {
  const start = turns.findIndex((turn) => turn.promptIds.includes(messageId));
  if (start < 0) return [];
  let end = start;
  while (isResumeTurn(turns[end + 1], resumePrompt)) end += 1;
  return turns.slice(start, end + 1);
}

/** Final assistant text of the given turns; text before a tool call is progress, not the reply. */
export function groupReplyText(turns: readonly GroupTimelineTurn[]): string {
  let parts: string[] = [];
  let afterTool = false;
  for (const { item } of turns.flatMap((turn) => turn.entries)) {
    if (item?.type === "tool_call") {
      afterTool = parts.length > 0;
    } else if (item?.type === "assistant_message") {
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if (!text) continue;
      if (afterTool) {
        parts = [];
        afterTool = false;
      }
      parts.push(text);
    }
  }
  return parts.join("\n\n").trim();
}

/** Paseo stamps metrics on a turn only once the provider reports it complete. */
export function isTurnStampedComplete(turn: GroupTimelineTurn | undefined): boolean {
  return Boolean(turn?.entries.some((entry) => entry.turnMetrics?.length));
}
