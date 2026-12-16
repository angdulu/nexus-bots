import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const IDEA_RETENTION_DAYS = 180;

const ideaId = z.string().trim().min(1).max(160);
const proposal = {
  title: z.string().trim().min(1).max(120),
  body: z.string().max(20000),
  key: z.string().trim().min(1).max(200),
};

export const ideaSchema = z.object({
  id: ideaId,
  ts: z.iso.datetime(),
  ...proposal,
  read: z.boolean(),
  status: z.enum(["open", "accepted", "dismissed", "promoted"]),
  answeredAt: z.iso.datetime().optional(),
  todoId: z.string().min(1).max(160).optional(),
}).refine((item) =>
  (item.status !== "open") === Boolean(item.answeredAt) &&
  (item.status === "promoted") === Boolean(item.todoId),
);
export type Idea = z.infer<typeof ideaSchema>;

export const ideasRpc = defineRpc({
  name: "ideas",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("add"), ...proposal }),
    z.object({ op: z.literal("read"), id: ideaId }),
    z.object({ op: z.literal("accept"), id: ideaId }),
    z.object({ op: z.literal("dismiss"), id: ideaId }),
    z.object({ op: z.literal("restore"), id: ideaId }),
    z.object({ op: z.literal("promote"), id: ideaId }),
  ]),
  output: z.object({
    items: z.array(ideaSchema).optional(),
    unread: z.number().int().min(0).optional(),
    item: ideaSchema.optional(),
    created: z.boolean().optional(),
    error: z.string().optional(),
  }),
});

export const ideaChanges = defineSubscription({
  name: "idea-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});
