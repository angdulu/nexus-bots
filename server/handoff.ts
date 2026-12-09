import {
  ROLLOVER_TIMELINE_KIND,
  ROLLOVER_TIMELINE_VERSION,
  type RolloverTimelineData,
} from "../shared/pets.ts";
import { ROLLOVER_MESSAGE_ID_PREFIX, type CompletedTurn, type RawTimelineEntry } from "../shared/rollover-turns.ts";
import { clearHandoffFile, formatHandoffDocument, writeHandoffFile } from "./memory.ts";
import type { PaseoClient } from "./native-bots.ts";

export const ROLLOVER_CARD_MAX_BYTES = 16 * 1024;

export async function readHandoffTimeline(
  ref: ReturnType<PaseoClient["agents"]["ref"]>,
  slug: string,
): Promise<readonly RawTimelineEntry[]> {
  if (!ref.timeline || typeof ref.timeline.refetch !== "function") return [];
  try {
    const page = await ref.timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true });
    return page?.entries ?? [];
  } catch (error) {
    console.error(`Bots rollover timeline refetch (${slug}):`, error instanceof Error ? error.message : error);
    return [];
  }
}

export async function saveSessionHandoff(
  handoffsDir: string,
  slug: string,
  input: Parameters<typeof formatHandoffDocument>[0],
): Promise<number> {
  const handoff = formatHandoffDocument(input);
  // Write before creation so agent.open.before can inject the target-scoped handoff.
  if (handoff.content) {
    await writeHandoffFile(handoffsDir, slug, handoff.content);
  } else {
    await clearHandoffFile(handoffsDir, slug);
  }
  return handoff.includedTurns;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitPreviewText(text: string, maxBytes: number): string {
  if (jsonBytes(text) - 2 <= maxBytes) return text;

  let bytes = Buffer.byteLength("…", "utf8");
  let end = 0;
  for (const character of text) {
    bytes += jsonBytes(character) - 2;
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return `${text.slice(0, end).trimEnd()}…`;
}

export function buildRolloverCardData(
  data: RolloverTimelineData,
  turns: readonly CompletedTurn[],
): RolloverTimelineData {
  const latest = turns.at(-1);
  if (!latest) return data;

  const allTurns = turns.map(({ user, assistant }) => ({ user, assistant }));
  const card = { ...data, turns: allTurns };
  if (jsonBytes(card) <= ROLLOVER_CARD_MAX_BYTES) return card;

  // Reserve space for the newest answer before spending bytes on its prompt or earlier turns.
  const latestPreview = { user: "", assistant: latest.assistant };
  card.turns = [latestPreview];
  if (jsonBytes(card) + jsonBytes("…") - 2 > ROLLOVER_CARD_MAX_BYTES) {
    // Large answers stay in the original timeline. The client reads the exact assistant rows.
    if (latest.assistantSeqs.length && data.previousAgentId) {
      card.latestAnswerSeqs = latest.assistantSeqs;
    }
    latestPreview.assistant = fitPreviewText(latest.assistant, 2048);
  }
  latestPreview.user = fitPreviewText(latest.user, ROLLOVER_CARD_MAX_BYTES - jsonBytes(card));

  for (const { user, assistant } of allTurns.slice(0, -1).reverse()) {
    const preview = { user: "", assistant: "" };
    const available = ROLLOVER_CARD_MAX_BYTES - jsonBytes({ ...card, turns: [preview, ...card.turns] });
    if (available < 96) break;
    const userBudget = Math.floor(available / 3);
    preview.user = fitPreviewText(user, userBudget);
    preview.assistant = fitPreviewText(assistant, available - (jsonBytes(preview.user) - 2));
    card.turns.unshift(preview);
  }
  return card;
}

export async function appendRolloverItem(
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
