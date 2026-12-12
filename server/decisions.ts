import { defineAgentTool } from "@getpaseo/plugin/server";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { decisionCard, decisionToolInput, type DecisionToolInput, type decisionsRpc } from "../shared/decisions.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

const fileSchema = z.object({
  cards: z.array(decisionCard),
  replies: z.record(z.uuid(), z.object({ cardId: z.uuid(), text: z.string() })),
});

export function createDecisionStore(root: Promise<string>, now: () => number) {
  const path = root.then((directory) => join(directory, "decision-inbox.json"));
  const serial = createSerialQueue();
  async function read() {
    try {
      return fileSchema.parse(JSON.parse(await readFile(await path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return fileSchema.parse({ cards: [], replies: {} });
    }
  }

  return {
    list: () => serial(async () => (await read()).cards.filter(
      (card) => card.archivedAt === undefined && (card.completedAt === undefined || now() - card.completedAt < 86_400_000),
    )),
    change: (input: DecisionToolInput) => serial(async () => {
      const inbox = await read();
      if (input.op === "post") {
        const { botId, title, body, status } = input;
        const card = { id: randomUUID(), botId, title, body, status, choices: input.choices,
          allowCustomAnswer: input.choices ? input.allowCustomAnswer : undefined,
          needsInput: input.needsInput, revision: randomUUID(), createdAt: now() };
        inbox.cards.push(card);
        await writeJsonAtomic(await path, inbox);
        return card;
      }
      const card = inbox.cards.find((entry) => entry.id === input.id && entry.botId === input.botId);
      if (!card) throw new Error("DECISION_NOT_FOUND");
      if (card.archivedAt !== undefined) throw new Error("DECISION_ARCHIVED");
      if (input.op === "close") {
        card.status = "done";
        card.completedAt ??= now();
      } else {
        if (card.status === "done") throw new Error("DECISION_CLOSED");
        if (inbox.replies[card.id] && (card.choices || input.choices)) throw new Error("DECISION_PENDING");
        card.revision = randomUUID();
        if (input.choices) {
          card.choices = input.choices;
          card.allowCustomAnswer = input.allowCustomAnswer;
        } else if (card.choices && input.allowCustomAnswer !== undefined) {
          card.allowCustomAnswer = input.allowCustomAnswer;
        }
        if (input.needsInput !== undefined) card.needsInput = input.needsInput;
        if (input.title !== undefined) card.title = input.title;
        if (input.body !== undefined) card.body = input.body;
        if (input.status !== undefined) card.status = input.status;
      }
      await writeJsonAtomic(await path, inbox);
      return card;
    }),
    respond: (input: Exclude<typeof decisionsRpc.input._output, { op: "list" }>,
      send: (botId: string, messageId: string, text: string) => Promise<string>) => serial(async () => {
      const inbox = await read();
      const card = inbox.cards.find((entry) => entry.id === input.id);
      if (!card) throw new Error("DECISION_NOT_FOUND");
      if (input.revision !== undefined && input.revision !== (card.revision ?? null)) {
        throw new Error("DECISION_CHANGED");
      }
      if (card.archivedAt !== undefined) {
        if (input.op === "archive") return card;
        throw new Error("DECISION_ARCHIVED");
      }
      // Owner changes share the delivery queue. Never alter an unconfirmed approval.
      if (input.op === "archive" || input.op === "edit") {
        if (card.status !== "done" && inbox.replies[card.id]) throw new Error("DECISION_PENDING");
        if (input.op === "archive") {
          card.archivedAt = now();
        } else {
          if (card.status === "done") throw new Error("DECISION_CLOSED");
          card.title = input.title;
          card.revision = randomUUID();
        }
        await writeJsonAtomic(await path, inbox);
        return card;
      }
      if (input.op === "approve") {
        if ((card.choices ? !input.answer || (!card.allowCustomAnswer && !card.choices.includes(input.answer)) || !input.revision
                          : input.answer !== undefined) ||
            (card.answer && card.answer !== input.answer)) throw new Error("DECISION_CHANGED");
        if (card.status === "done") {
          if (card.choices && !card.answer) throw new Error("DECISION_CLOSED");
          return card;
        }
        card.answer = input.answer;
      } else if (input.messageId === card.id) {
        throw new Error("DECISION_MESSAGE_ID_IN_USE");
      }
      const expected = input.op === "approve" ? "approved, go ahead: " : "Reply on ";
      const text = input.op === "approve" ? expected + card.title + (card.answer ? "\n\nAnswer: " + card.answer : "")
        : expected + card.title + "\n\n" + input.text;
      // Approval is one action per card, including after the phone restarts.
      const messageId = input.op === "approve" ? card.id : input.messageId;
      const prior = inbox.replies[messageId];
      if (prior && prior.cardId !== card.id) throw new Error("DECISION_MESSAGE_ID_IN_USE");
      if (!prior) {
        if (card.status === "done") throw new Error("DECISION_CLOSED");
        inbox.replies[messageId] = { cardId: card.id, text };
        await writeJsonAtomic(await path, inbox);
      }
      await send(card.botId, messageId, prior?.text ?? text);
      if (input.op === "approve") {
        card.status = "done";
        card.completedAt ??= now();
        await writeJsonAtomic(await path, inbox);
      }
      return card;
    }),
  };
}

export function createDecisionTool(
  decisions: ReturnType<typeof createDecisionStore>,
  ensureBot: (id: string) => Promise<unknown>,
  errorCode: (error: unknown) => string,
) {
  return defineAgentTool({
    name: "decision_inbox",
    title: "Decision inbox",
    description:
      "Post a card for Andrew only when work stops without his answer; update or close your own card with your Nexus bot ID.\n" +
      "For single-pick approvals, supply choices as 2–12 distinct answer strings. Andrew selects one before approving.\n" +
      "Only for open choices, set allowCustomAnswer=true alongside choices to allow a typed alternative (240 characters max). Omit for strict approvals. For a free-text question use blocked with needsInput=true and no choices.\n" +
      "Keep one card per matter (update the existing card instead of posting duplicates).\n" +
      "Close the card once Andrew has answered.",
    input: decisionToolInput,
    async execute(input, { agent }) {
      try {
        if (agent.metadata[BOT_ID_METADATA_KEY] !== input.botId || agent.background || agent.parentAgentId) {
          throw new Error("BOT_NOT_FOUND");
        }
        await ensureBot(input.botId);
        const card = await decisions.change(input);
        return { text: `Decision card ${card.id} (${card.status})`, structuredContent: card };
      } catch (error) {
        return { text: errorCode(error), isError: true };
      }
    },
  });
}
