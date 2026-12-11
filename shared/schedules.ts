import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.uuid();
const slot = z.object({
  timeZone: z.string().min(1).max(100).refine((zone) => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; }
    catch { return false; }
  }),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
});
export const botCadence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.number().int().positive().max(8.64e15), timeZone: slot.shape.timeZone }),
  slot.extend({ kind: z.literal("weekly"), weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7) }),
  slot.extend({ kind: z.literal("monthly"), day: z.number().int().min(1).max(31) }),
]);
export type BotCadence = z.infer<typeof botCadence>;
const fields = z.object({
  name: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(20_000),
  cadence: botCadence,
});
export const botSchedule = fields.extend({
  id, botId: id, paused: z.boolean(), nextAt: z.number().optional(),
  lastAt: z.number().optional(), lastError: z.string().optional(),
});
export type BotSchedule = z.infer<typeof botSchedule>;

export const botSchedulesRpc = defineRpc({
  name: "bot-schedules",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    fields.extend({ op: z.literal("create"), botId: id, id }),
    fields.extend({ op: z.literal("update"), id }),
    z.object({ op: z.literal("pause"), id, paused: z.boolean() }),
    z.object({ op: z.literal("run"), id, messageId: id }),
    z.object({ op: z.literal("delete"), id }),
  ]),
  output: z.object({ schedules: z.array(botSchedule).optional(), schedule: botSchedule.optional(), error: z.string().optional() }),
});
