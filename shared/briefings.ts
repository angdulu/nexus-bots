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

type InboxSnapshot = { items: Briefing[]; unread: number };

/** Optimistic "mark unread": flips one read item and bumps the unread count; otherwise unchanged. */
export function withBriefingUnread<T extends InboxSnapshot>(data: T, id: string): T {
  let changed = false;
  const items = data.items.map((item) => {
    if (item.id !== id || !item.read) return item;
    changed = true;
    return { ...item, read: false };
  });
  return changed ? { ...data, items, unread: data.unread + 1 } : data;
}

/** Optimistic delete: drops the item and, if it was unread, one from the unread count. */
export function withoutBriefing<T extends InboxSnapshot>(data: T, id: string): T {
  const removed = data.items.find((item) => item.id === id);
  if (!removed) return data;
  return {
    ...data,
    items: data.items.filter((item) => item.id !== id),
    unread: removed.read ? data.unread : Math.max(0, data.unread - 1),
  };
}

type InboxTrashSnapshot = InboxSnapshot & { trash: Briefing[] };

/** Optimistic move to Trash: moves the item to `trash` and drops unread if it was unread. */
export function withBriefingTrashed<T extends InboxTrashSnapshot>(
  data: T,
  id: string,
  deletedAt = new Date().toISOString(),
): T {
  const target = data.items.find((item) => item.id === id);
  if (!target) return data;
  return {
    ...data,
    items: data.items.filter((item) => item.id !== id),
    trash: [{ ...target, deletedAt }, ...data.trash.filter((item) => item.id !== id)],
    unread: target.read ? data.unread : Math.max(0, data.unread - 1),
  };
}

/** Optimistic restore from Trash: strips `deletedAt`, puts it back in `items` (newest first), updates unread. */
export function withBriefingRestored<T extends InboxTrashSnapshot>(data: T, id: string): T {
  const target = data.trash.find((item) => item.id === id);
  if (!target) return data;
  const { deletedAt: _deletedAt, ...restored } = target;
  const items = [restored, ...data.items.filter((item) => item.id !== id)]
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return {
    ...data,
    items,
    trash: data.trash.filter((item) => item.id !== id),
    unread: restored.read ? data.unread : data.unread + 1,
  };
}

/** Optimistic permanent delete from Trash (never touches active `items` or `unread`). */
export function withoutTrashedBriefing<T extends InboxTrashSnapshot>(data: T, id: string): T {
  if (!data.trash.some((item) => item.id === id)) return data;
  return {
    ...data,
    trash: data.trash.filter((item) => item.id !== id),
  };
}

/** Optimistic empty Trash. */
export function withEmptyTrash<T extends InboxTrashSnapshot>(data: T): T {
  if (data.trash.length === 0) return data;
  return { ...data, trash: [] };
}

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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** KST calendar day of a timestamp, "YYYY-MM-DD"; "" when unparseable. */
export function briefingDayKst(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** Inbox section header for a KST day: "Today", "Yesterday", "Mon, Dec 5", "Mon, Dec 5, 2025". */
export function formatBriefingDayLabel(day: string, nowMs = Date.now()): string {
  if (!day) return "Earlier";
  const today = new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);
  const yesterday = new Date(nowMs + KST_OFFSET_MS - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (day === today) return "Today";
  if (day === yesterday) return "Yesterday";
  const [y, m, d] = day.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const base = `${weekday}, ${MONTHS[m - 1]} ${d}`;
  return day.slice(0, 4) === today.slice(0, 4) ? base : `${base}, ${y}`;
}

/** "HH:mm" in KST; "" when unparseable. */
export function formatBriefingClockKst(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  return new Date(ms + KST_OFFSET_MS).toISOString().slice(11, 16);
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

export type BriefingSection = { day: string; label: string; items: Briefing[] };

/** Groups newest-first briefings into KST day sections, preserving order. */
export function groupBriefingsByDay(items: readonly Briefing[], nowMs = Date.now()): BriefingSection[] {
  const sections: BriefingSection[] = [];
  for (const item of items) {
    const day = briefingDayKst(item.ts);
    const last = sections[sections.length - 1];
    if (last && last.day === day) last.items.push(item);
    else sections.push({ day, label: formatBriefingDayLabel(day, nowMs), items: [item] });
  }
  return sections;
}
