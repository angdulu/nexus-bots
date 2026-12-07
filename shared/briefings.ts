import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BRIEFINGS_SCREEN_ID = "briefings";
export const INBOX_MAX_ITEMS = 200;
export const INBOX_MAX_AGE_DAYS = 60;

const briefingId = z.string().min(1).max(160);
const storedChannelName = z.string().max(100);

export const briefingSchema = z.object({
  id: briefingId,
  ts: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  body: z.string().max(20000),
  channel: storedChannelName.optional(),
  read: z.boolean(),
});
export type Briefing = z.infer<typeof briefingSchema>;

export const briefingsRpc = defineRpc({
  name: "briefings",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("read"), id: briefingId }),
    z.object({ op: z.literal("readAll") }),
  ]),
  output: z.object({
    items: z.array(briefingSchema).optional(),
    unread: z.number().int().min(0).optional(),
    item: briefingSchema.optional(),
    error: z.string().optional(),
  }),
});

export const briefingChanges = defineSubscription({
  name: "briefing-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function formatBriefingTimeKst(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const kst = new Date(ms + KST_OFFSET_MS);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(kst.getUTCMonth() + 1)}-${pad(kst.getUTCDate())} ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
}
