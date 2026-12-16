import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BRIEFINGS_SCREEN_ID = "briefings";
export const INBOX_MAX_ITEMS = 200;
export const INBOX_MAX_AGE_DAYS = 60;
export const INBOX_TRASH_RETENTION_DAYS = 30;

const briefingId = z.string().min(1).max(160);
const storedChannelName = z.string().max(100);

export const briefingSchema = z.object({
  id: briefingId,
  ts: z.string().min(1).max(64),
  title: z.string().min(1).max(120),
  body: z.string().max(20000),
  channel: storedChannelName.optional(),
  /** Bot slug or name, only when the caller states who wrote it. Routine alerts have none. */
  author: storedChannelName.optional(),
  read: z.boolean(),
  deletedAt: z.string().min(1).max(64).nullable().optional(),
});
export type Briefing = z.infer<typeof briefingSchema>;

export const briefingsRpc = defineRpc({
  name: "briefings",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("read"), id: briefingId }),
    z.object({ op: z.literal("unread"), id: briefingId }),
    z.object({ op: z.literal("delete"), id: briefingId }),
    z.object({ op: z.literal("restore"), id: briefingId }),
    z.object({ op: z.literal("purge"), id: briefingId }),
    z.object({ op: z.literal("emptyTrash") }),
    z.object({ op: z.literal("readAll") }),
  ]),
  output: z.object({
    items: z.array(briefingSchema).optional(),
    trash: z.array(briefingSchema).optional(),
    unread: z.number().int().min(0).optional(),
    item: briefingSchema.optional(),
    removed: z.number().int().min(0).optional(),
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

/** One plain-text line from a Markdown body, for list previews. */
export function briefingPreview(body: string, max = 160): string {
  const text = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
