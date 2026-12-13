import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.uuid();
const timeZoneSchema = z.string().min(1).max(100).refine((zone) => {
  try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; }
  catch { return false; }
}, "Invalid IANA time zone");

const slot = z.object({
  timeZone: timeZoneSchema,
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
});

export const botCadence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), at: z.number().int().positive().max(8.64e15), timeZone: timeZoneSchema }),
  slot.extend({ kind: z.literal("weekly"), weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7) }),
  slot.extend({ kind: z.literal("monthly"), day: z.number().int().min(1).max(31) }),
]);
export type BotCadence = z.infer<typeof botCadence>;

export const scheduleFields = z.object({
  name: z.string().trim().min(1).max(160),
  prompt: z.string().trim().min(1).max(20_000),
  cadence: botCadence,
});

export const botSchedule = scheduleFields.extend({
  id,
  botId: id,
  paused: z.boolean(),
  nextAt: z.number().optional(),
  lastAt: z.number().optional(),
  lastError: z.string().optional(),
});
export type BotSchedule = z.infer<typeof botSchedule>;

export const botScheduleRunTrigger = z.enum(["scheduled", "manual"]);
export type BotScheduleRunTrigger = z.infer<typeof botScheduleRunTrigger>;

// "delivered" confirms prompt acceptance into the bot chat, not bot turn completion.
export const botScheduleRunStatus = z.enum(["pending", "delivered", "unconfirmed"]);
export type BotScheduleRunStatus = z.infer<typeof botScheduleRunStatus>;

export const botScheduleRun = z.object({
  id,
  scheduleId: id,
  botId: id,
  trigger: botScheduleRunTrigger,
  status: botScheduleRunStatus,
  startedAt: z.number(),
  lastAttemptAt: z.number().optional(),
  deliveredAt: z.number().optional(),
  endedAt: z.number().optional(),
  attempts: z.number().int().min(1),
  agentId: z.string().min(1).optional(),
  error: z.string().optional(),
});
export type BotScheduleRun = z.infer<typeof botScheduleRun>;

export const botSchedulesRpc = defineRpc({
  name: "bot-schedules",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list"), botId: id.optional() }),
    scheduleFields.extend({ op: z.literal("create"), botId: id, id }),
    scheduleFields.extend({ op: z.literal("update"), id, botId: id.optional() }),
    z.object({ op: z.literal("pause"), id, botId: id.optional(), paused: z.boolean() }),
    z.object({ op: z.literal("run"), id, botId: id.optional(), messageId: id }),
    z.object({ op: z.literal("delete"), id, botId: id.optional() }),
    z.object({ op: z.literal("runs"), id, botId: id.optional(), limit: z.number().int().min(1).max(100).optional() }),
  ]),
  output: z.object({
    schedules: z.array(botSchedule).optional(),
    schedule: botSchedule.optional(),
    runs: z.array(botScheduleRun).optional(),
    run: botScheduleRun.optional(),
    error: z.string().optional(),
  }),
});

export const scheduleChanges = defineSubscription({
  name: "schedule-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

export const WEEKDAY_OPTIONS = [
  { value: 1, short: "Sun", label: "Sunday" },
  { value: 2, short: "Mon", label: "Monday" },
  { value: 3, short: "Tue", label: "Tuesday" },
  { value: 4, short: "Wed", label: "Wednesday" },
  { value: 5, short: "Thu", label: "Thursday" },
  { value: 6, short: "Fri", label: "Friday" },
  { value: 7, short: "Sat", label: "Saturday" },
] as const;

export const scheduleErrorMessages: Record<string, string> = {
  BOT_NOT_FOUND: "Bot not found.",
  AGENT_UNAVAILABLE: "Active bot session is unavailable.",
  SCHEDULE_NOT_FOUND: "Schedule not found.",
  SCHEDULE_INVALID_DATE: "Choose a future date and valid schedule time.",
  SCHEDULE_DELIVERY_PENDING: "A delivery for this schedule is already in progress.",
  SCHEDULE_DELIVERY_UNCONFIRMED: "Delivery to the bot could not be confirmed.",
  SCHEDULE_ID_IN_USE: "That schedule ID belongs to another bot.",
  SCHEDULE_MESSAGE_ID_IN_USE: "That delivery ID is already used by another schedule.",
};

export function formatScheduleError(code?: string): string {
  if (!code) return "Unable to update schedule.";
  return scheduleErrorMessages[code] ?? code;
}

export function normalizeCadence(cadence: BotCadence): BotCadence {
  if (cadence.kind !== "weekly") return cadence;
  const weekdays = [...new Set(cadence.weekdays)].sort((a, b) => a - b);
  return { ...cadence, weekdays };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatClock(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

export function formatCadence(cadence: BotCadence): string {
  if (cadence.kind === "once") {
    return `Once · ${formatScheduleTimestamp(cadence.at, cadence.timeZone)} · ${cadence.timeZone}`;
  }
  const clock = formatClock(cadence.hour, cadence.minute);
  if (cadence.kind === "monthly") {
    return `Monthly on day ${cadence.day} · ${clock} · ${cadence.timeZone}`;
  }
  const days = [...new Set(cadence.weekdays)].sort((a, b) => a - b);
  let label: string;
  if (days.length === 7) label = "Daily";
  else if (days.length === 5 && days.join(",") === "2,3,4,5,6") label = "Weekdays";
  else if (days.length === 2 && days.join(",") === "1,7") label = "Weekends";
  else label = days.map((day) => WEEKDAY_OPTIONS[day - 1]?.short ?? String(day)).join(", ");
  return `${label} · ${clock} · ${cadence.timeZone}`;
}

export function formatScheduleTimestamp(ms: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

function localParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(ms);
  const map = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
  };
}

export function epochMsToZonedDateTime(ms: number, timeZone: string): { date: string; time: string } {
  try {
    const p = localParts(ms, timeZone);
    return {
      date: `${String(p.year).padStart(4, "0")}-${pad2(p.month)}-${pad2(p.day)}`,
      time: `${pad2(p.hour)}:${pad2(p.minute)}`,
    };
  } catch {
    const iso = new Date(ms).toISOString();
    return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
  }
}

export function zonedDateTimeToEpochMs(date: string, time: string, timeZone: string): number | undefined {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!dateMatch || !timeMatch) return undefined;
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return undefined;
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() + 1 !== month ||
    calendarCheck.getUTCDate() !== day
  ) {
    return undefined;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    return undefined;
  }
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute);
  let guess = targetUtc;
  for (let i = 0; i < 4; i++) {
    const p = localParts(guess, timeZone);
    const seenUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const diff = targetUtc - seenUtc;
    if (diff === 0) break;
    guess += diff;
  }
  const finalParts = localParts(guess, timeZone);
  if (
    finalParts.year !== year ||
    finalParts.month !== month ||
    finalParts.day !== day ||
    finalParts.hour !== hour ||
    finalParts.minute !== minute
  ) {
    return undefined;
  }
  return guess;
}

export function newScheduleUuid(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === "function") {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
