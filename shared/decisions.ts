import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.uuid();
const title = z.string().trim().min(1).max(160);
const body = z.string().trim().min(1).max(4_000);
const choice = z.string().trim().min(1).max(240);
const choices = z.array(choice).min(2).max(12).refine(items => new Set(items).size === items.length,
  "Offer distinct choices").optional();
const options = {
  allowCustomAnswer: z.boolean().optional(),
  needsInput: z.boolean().optional(),
};
const openStatus = z.enum(["review", "blocked", "later"]);
export const decisionCard = z.object({
  id, botId: id, title, body, status: z.enum(["review", "blocked", "later", "done"]),
  ...options, choices, revision: id.optional(), answer: choice.optional(),
  archivedAt: z.number().optional(), createdAt: z.number(), completedAt: z.number().optional(),
});
export type DecisionCard = z.infer<typeof decisionCard>;
export const decisionToolInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("post"), botId: id, title, body, choices, ...options, status: openStatus.default("review") }),
  z.object({ op: z.literal("update"), botId: id, id, title: title.optional(), body: body.optional(), choices, ...options, status: openStatus.optional() }),
  z.object({ op: z.literal("close"), botId: id, id }),
]);
export type DecisionToolInput = z.infer<typeof decisionToolInput>;

export const decisionsRpc = defineRpc({
  name: "decisions",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("edit"), id, revision: id.nullable(), title }),
    z.object({ op: z.literal("archive"), id, revision: id.nullable() }),
    z.object({ op: z.literal("approve"), id, messageId: id, answer: choice.optional(), revision: id.optional() }),
    z.object({ op: z.literal("reply"), id, messageId: id, text: body, revision: id.optional() }),
  ]),
  output: z.object({ cards: z.array(decisionCard).optional(), card: decisionCard.optional(), error: z.string().optional() }),
});
