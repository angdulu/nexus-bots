import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.uuid();
const title = z.string().trim().min(1).max(160);
const body = z.string().trim().min(1).max(4_000);
const openStatus = z.enum(["review", "blocked", "later"]);
export const decisionCard = z.object({
  id, botId: id, title, body, status: z.enum(["review", "blocked", "later", "done"]),
  createdAt: z.number(), completedAt: z.number().optional(),
});
export type DecisionCard = z.infer<typeof decisionCard>;
export const decisionToolInput = z.discriminatedUnion("op", [
  z.object({ op: z.literal("post"), botId: id, title, body, status: openStatus.default("review") }),
  z.object({ op: z.literal("update"), botId: id, id, title: title.optional(), body: body.optional(), status: openStatus.optional() }),
  z.object({ op: z.literal("close"), botId: id, id }),
]);
export type DecisionToolInput = z.infer<typeof decisionToolInput>;

export const decisionsRpc = defineRpc({
  name: "decisions",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("approve"), id, messageId: id }),
    z.object({ op: z.literal("reply"), id, messageId: id, text: body }),
  ]),
  output: z.object({ cards: z.array(decisionCard).optional(), card: decisionCard.optional(), error: z.string().optional() }),
});
