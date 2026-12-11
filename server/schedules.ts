import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { botSchedule, type BotCadence, type botSchedulesRpc } from "../shared/schedules.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const maximumRetryAge = 24 * hourMs;
const storedSchedule = botSchedule.extend({
  pending: z.object({ id: z.uuid(), startedAt: z.number(), triedAt: z.number().optional(), manual: z.boolean() }).optional(),
});
const fileSchema = z.array(storedSchedule);
type Row = z.infer<typeof storedSchedule>;
type Send = (id: string, messageId: string, text: string) => Promise<unknown>;

export function nextOccurrence(cadence: BotCadence, after: number): number | undefined {
  if (cadence.kind === "once") return cadence.at > after ? cadence.at : undefined;
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: cadence.timeZone, hourCycle: "h23", hour: "2-digit",
    minute: "2-digit", weekday: "short", day: "numeric",
  });
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  function local(at: number) {
    const values = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]));
    return { hour: Number(values.hour), minute: Number(values.minute),
      day: Number(values.day), weekday: weekdays.indexOf(values.weekday) + 1 };
  }
  const start = (Math.floor(after / minuteMs) + 1) * minuteMs;
  // A monthly date can be absent in one month. Hourly steps bound the search
  // while still handling offset zones such as Kathmandu.
  for (let offset = 0; offset < 63 * 24; offset++) {
    const hour = start + offset * hourMs;
    const marker = local(hour);
    const delta = (cadence.minute - marker.minute + 60) % 60;
    const candidate = hour + delta * minuteMs;
    const part = local(candidate);
    if (part.hour !== cadence.hour || part.minute !== cadence.minute) continue;
    if (cadence.kind === "monthly" ? part.day === cadence.day : cadence.weekdays.includes(part.weekday)) {
      return candidate;
    }
  }
  return undefined;
}

export function createScheduleStore(root: Promise<string>, now: () => number) {
  const path = root.then((directory) => join(directory, "bot-schedules.json"));
  const serial = createSerialQueue();
  async function read() {
    try { return fileSchema.parse(JSON.parse(await readFile(await path, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }
  async function save(rows: Row[]) { await writeJsonAtomic(await path, rows); }

  async function deliver(rows: Row[], row: Row, send: Send) {
    const pending = row.pending;
    if (!pending) return;
    const time = now();
    if (time - pending.startedAt < maximumRetryAge) {
      pending.triedAt = time;
      await save(rows);
      try {
        await send(row.botId, pending.id, row.prompt);
        row.lastAt = time;
        delete row.lastError;
        delete row.pending;
      } catch {
        row.lastError = "SCHEDULE_DELIVERY_UNCONFIRMED";
        await save(rows);
        if (pending.manual) throw new Error(row.lastError);
        return;
      }
    } else {
      delete row.pending;
      row.lastError = "SCHEDULE_DELIVERY_UNCONFIRMED";
    }
    if (!pending.manual) row.nextAt = nextOccurrence(row.cadence, time);
    await save(rows);
  }

  return {
    hasDue: () => serial(async () => (await read()).some((row) => !row.paused &&
      (row.pending ? (row.pending.triedAt ?? 0) + minuteMs <= now() : (row.nextAt ?? Infinity) <= now()))),
    tick: (send: Send) => serial(async () => {
      const rows = await read();
      for (const row of rows) {
        const time = now();
        if (row.paused) continue;
        if (!row.pending && (row.nextAt ?? Infinity) <= time) {
          row.pending = { id: randomUUID(), startedAt: time, manual: false };
        }
        if (row.pending && (row.pending.triedAt ?? 0) + minuteMs <= time) {
          await deliver(rows, row, send).catch((error) => {
            if (error instanceof Error && error.message === "SCHEDULE_DELIVERY_UNCONFIRMED") return;
            throw error;
          });
        }
      }
    }),
    rpc: (input: typeof botSchedulesRpc.input._output,
      ensureBot: (id: string) => Promise<unknown>, send: Send) => serial(async () => {
      const rows = await read();
      if (input.op === "list") return { schedules: rows };
      if (input.op === "create") {
        const existing = rows.find(({ id }) => id === input.id);
        if (existing) return { schedule: existing };
        await ensureBot(input.botId);
        const nextAt = nextOccurrence(input.cadence, now());
        if (nextAt === undefined) throw new Error("SCHEDULE_INVALID_DATE");
        const { id, botId, name, prompt, cadence } = input;
        const schedule = { id, botId, name, prompt, cadence, nextAt, paused: false };
        await save([...rows, schedule]);
        return { schedule };
      }
      const row = rows.find(({ id }) => id === input.id);
      if (!row) throw new Error("SCHEDULE_NOT_FOUND");
      if (input.op === "delete") {
        await save(rows.filter(({ id }) => id !== row.id));
        return {};
      }
      if (input.op === "run") {
        if (row.pending && row.pending.id !== input.messageId) throw new Error("SCHEDULE_DELIVERY_PENDING");
        row.pending ??= { id: input.messageId, startedAt: now(), manual: true };
        await deliver(rows, row, send);
      } else if (input.op === "pause") {
        row.paused = input.paused;
        if (!row.paused && !row.pending && (row.nextAt ?? Infinity) <= now()) {
          row.nextAt = nextOccurrence(row.cadence, now());
        }
        await save(rows);
      } else {
        if (row.pending) throw new Error("SCHEDULE_DELIVERY_PENDING");
        const sameCadence = JSON.stringify(row.cadence) === JSON.stringify(input.cadence);
        if (!sameCadence) {
          const nextAt = nextOccurrence(input.cadence, now());
          if (nextAt === undefined) throw new Error("SCHEDULE_INVALID_DATE");
          row.nextAt = nextAt;
          row.cadence = input.cadence;
        }
        row.name = input.name;
        row.prompt = input.prompt;
        await save(rows);
      }
      return { schedule: row };
    }),
  };
}
