import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import {
  botCadence,
  botSchedule,
  botScheduleRun,
  formatCadence,
  normalizeCadence,
  scheduleFields,
  type BotCadence,
  type BotSchedule,
  type BotScheduleRun,
  type botSchedulesRpc,
} from "../shared/schedules.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const maximumRetryAge = 24 * hourMs;
const maxRunsPerSchedule = 50;
const maxTotalRuns = 1_000;

const storedSchedule = botSchedule.extend({
  pending: z.object({ id: z.uuid(), startedAt: z.number(), triedAt: z.number().optional(), manual: z.boolean() }).optional(),
});
const schedulesFileSchema = z.array(storedSchedule);
const runsFileSchema = z.array(botScheduleRun);

type Row = z.infer<typeof storedSchedule>;
type Send = (id: string, messageId: string, text: string) => Promise<unknown>;

function publicSchedule(row: Row): BotSchedule {
  const { pending: _pending, ...rest } = row;
  return rest;
}

function sortRuns(runs: BotScheduleRun[]): BotScheduleRun[] {
  return [...runs].sort((a, b) => (b.startedAt - a.startedAt) || b.id.localeCompare(a.id));
}

function pruneRuns(runs: BotScheduleRun[]): BotScheduleRun[] {
  const ordered = sortRuns(runs);
  const counts = new Map<string, number>();
  const kept: BotScheduleRun[] = [];
  for (const entry of ordered) {
    const seen = counts.get(entry.scheduleId) ?? 0;
    if (seen >= maxRunsPerSchedule) continue;
    counts.set(entry.scheduleId, seen + 1);
    kept.push(entry);
    if (kept.length >= maxTotalRuns) break;
  }
  return kept;
}

export function nextOccurrence(cadence: BotCadence, after: number): number | undefined {
  if (cadence.kind === "once") return cadence.at > after ? cadence.at : undefined;
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: cadence.timeZone, hourCycle: "h23", hour: "2-digit",
    minute: "2-digit", weekday: "short", day: "numeric",
  });
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  function local(at: number) {
    const values = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]));
    return {
      hour: Number(values.hour), minute: Number(values.minute),
      day: Number(values.day), weekday: weekdays.indexOf(values.weekday) + 1,
    };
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

export function createScheduleStore(
  root: Promise<string>,
  now: () => number,
  options?: { onChange?: () => void },
) {
  const schedulesPath = root.then((directory) => join(directory, "bot-schedules.json"));
  const runsPath = root.then((directory) => join(directory, "bot-schedule-runs.json"));
  const serial = createSerialQueue();
  const notify = () => options?.onChange?.();

  async function readSchedules(): Promise<Row[]> {
    try { return schedulesFileSchema.parse(JSON.parse(await readFile(await schedulesPath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  async function readRuns(): Promise<BotScheduleRun[]> {
    try { return runsFileSchema.parse(JSON.parse(await readFile(await runsPath, "utf8"))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  async function saveSchedules(rows: Row[]) {
    await writeJsonAtomic(await schedulesPath, rows);
  }

  async function saveRuns(runs: BotScheduleRun[]) {
    await writeJsonAtomic(await runsPath, pruneRuns(runs));
  }

  async function deliver(rows: Row[], runs: BotScheduleRun[], row: Row, send: Send): Promise<BotScheduleRun | undefined> {
    const pending = row.pending;
    if (!pending) return undefined;
    const time = now();
    let entry = runs.find((candidate) => candidate.id === pending.id && candidate.scheduleId === row.id);
    if (time - pending.startedAt < maximumRetryAge) {
      pending.triedAt = time;
      if (entry) {
        entry.attempts += 1;
        entry.lastAttemptAt = time;
        entry.status = "pending";
      } else {
        entry = {
          id: pending.id,
          scheduleId: row.id,
          botId: row.botId,
          trigger: pending.manual ? "manual" : "scheduled",
          status: "pending",
          startedAt: pending.startedAt,
          lastAttemptAt: time,
          attempts: 1,
        };
        runs.unshift(entry);
      }
      await saveSchedules(rows);
      await saveRuns(runs);
      try {
        const delivered = await send(row.botId, pending.id, row.prompt);
        row.lastAt = time;
        delete row.lastError;
        delete row.pending;
        entry.status = "delivered";
        entry.deliveredAt = time;
        delete entry.error;
        delete entry.endedAt;
        if (typeof delivered === "string" && delivered.length > 0) {
          entry.agentId = delivered;
        }
      } catch {
        row.lastError = "SCHEDULE_DELIVERY_UNCONFIRMED";
        entry.status = "pending";
        entry.error = row.lastError;
        await saveSchedules(rows);
        await saveRuns(runs);
        notify();
        if (pending.manual) throw new Error(row.lastError);
        return entry;
      }
    } else {
      delete row.pending;
      row.lastError = "SCHEDULE_DELIVERY_UNCONFIRMED";
      if (!entry) {
        entry = {
          id: pending.id,
          scheduleId: row.id,
          botId: row.botId,
          trigger: pending.manual ? "manual" : "scheduled",
          status: "unconfirmed",
          startedAt: pending.startedAt,
          lastAttemptAt: pending.triedAt ?? time,
          endedAt: time,
          attempts: 1,
          error: row.lastError,
        };
        runs.unshift(entry);
      } else {
        entry.status = "unconfirmed";
        entry.endedAt = time;
        entry.error = row.lastError;
      }
      if (!pending.manual) row.nextAt = nextOccurrence(row.cadence, time);
      await saveSchedules(rows);
      await saveRuns(runs);
      notify();
      if (pending.manual) throw new Error(row.lastError);
      return entry;
    }
    if (!pending.manual) row.nextAt = nextOccurrence(row.cadence, time);
    await saveSchedules(rows);
    await saveRuns(runs);
    notify();
    return entry;
  }

  return {
    hasDue: () => serial(async () => (await readSchedules()).some((row) => !row.paused &&
      (row.pending ? (row.pending.triedAt ?? 0) + minuteMs <= now() : (row.nextAt ?? Infinity) <= now()))),
    tick: (send: Send) => serial(async () => {
      const rows = await readSchedules();
      let runs: BotScheduleRun[] | null = null;
      for (const row of rows) {
        const time = now();
        if (row.paused) continue;
        if (!row.pending && (row.nextAt ?? Infinity) <= time) {
          row.pending = { id: randomUUID(), startedAt: time, manual: false };
        }
        if (row.pending && (row.pending.triedAt ?? 0) + minuteMs <= time) {
          runs ??= await readRuns();
          await deliver(rows, runs, row, send).catch((error) => {
            if (error instanceof Error && error.message === "SCHEDULE_DELIVERY_UNCONFIRMED") return;
            throw error;
          });
        }
      }
    }),
    rpc: (
      input: typeof botSchedulesRpc.input._output,
      ensureBot: (id: string) => Promise<unknown>,
      send: Send,
    ): Promise<typeof botSchedulesRpc.output._output> => serial(async () => {
      const rows = await readSchedules();
      if (input.op === "list") {
        const filtered = input.botId ? rows.filter((row) => row.botId === input.botId) : rows;
        return { schedules: filtered.map(publicSchedule) };
      }
      if (input.op === "create") {
        const existing = rows.find(({ id }) => id === input.id);
        if (existing) {
          if (existing.botId !== input.botId) throw new Error("SCHEDULE_ID_IN_USE");
          return { schedule: publicSchedule(existing) };
        }
        await ensureBot(input.botId);
        const cadence = normalizeCadence(input.cadence);
        const nextAt = nextOccurrence(cadence, now());
        if (nextAt === undefined) throw new Error("SCHEDULE_INVALID_DATE");
        const { id, botId, name, prompt } = input;
        const schedule: Row = { id, botId, name, prompt, cadence, nextAt, paused: false };
        await saveSchedules([...rows, schedule]);
        notify();
        return { schedule: publicSchedule(schedule) };
      }
      const row = rows.find(({ id }) => id === input.id);
      if (!row || (input.botId && row.botId !== input.botId)) throw new Error("SCHEDULE_NOT_FOUND");
      if (input.op === "runs") {
        const limit = input.limit ?? 20;
        const runs = sortRuns(await readRuns())
          .filter((entry) => entry.scheduleId === row.id && entry.botId === row.botId)
          .slice(0, limit);
        return { runs };
      }
      if (input.op === "delete") {
        const runs = await readRuns();
        await saveSchedules(rows.filter(({ id }) => id !== row.id));
        const remainingRuns = runs.filter((entry) => entry.scheduleId !== row.id);
        if (remainingRuns.length !== runs.length) {
          await saveRuns(remainingRuns);
        }
        notify();
        return {};
      }
      if (input.op === "run") {
        const runs = await readRuns();
        const prior = runs.find((entry) => entry.id === input.messageId);
        if (prior && prior.scheduleId !== row.id) throw new Error("SCHEDULE_MESSAGE_ID_IN_USE");
        if (prior && prior.status === "delivered") {
          return { schedule: publicSchedule(row), run: prior };
        }
        if (row.pending && row.pending.id !== input.messageId) throw new Error("SCHEDULE_DELIVERY_PENDING");
        row.pending ??= { id: input.messageId, startedAt: now(), manual: true };
        const recorded = await deliver(rows, runs, row, send);
        return { schedule: publicSchedule(row), ...(recorded ? { run: recorded } : {}) };
      }
      if (input.op === "pause") {
        row.paused = input.paused;
        if (!row.paused && !row.pending && (row.nextAt ?? Infinity) <= now()) {
          row.nextAt = nextOccurrence(row.cadence, now());
        }
        await saveSchedules(rows);
        notify();
        return { schedule: publicSchedule(row) };
      }
      if (row.pending) throw new Error("SCHEDULE_DELIVERY_PENDING");
      const cadence = normalizeCadence(input.cadence);
      const sameCadence = JSON.stringify(normalizeCadence(row.cadence)) === JSON.stringify(cadence);
      if (!sameCadence) {
        const nextAt = nextOccurrence(cadence, now());
        if (nextAt === undefined) throw new Error("SCHEDULE_INVALID_DATE");
        row.nextAt = nextAt;
        row.cadence = cadence;
      }
      row.name = input.name;
      row.prompt = input.prompt;
      await saveSchedules(rows);
      notify();
      return { schedule: publicSchedule(row) };
    }),
  };
}

async function authorizeBotAgent(
  agent: AgentToolContext["agent"],
  ensureBot: (id: string) => Promise<unknown>,
): Promise<string> {
  const botId = agent.metadata[BOT_ID_METADATA_KEY];
  if (typeof botId !== "string" || agent.background || agent.parentAgentId) {
    throw new Error("BOT_NOT_FOUND");
  }
  await ensureBot(botId);
  return botId;
}

function summarizeSchedule(schedule: BotSchedule): string {
  const state = schedule.paused ? "paused" : schedule.nextAt === undefined ? "finished" : "active";
  const next = schedule.nextAt ? ` | next ${new Date(schedule.nextAt).toISOString()}` : "";
  const last = schedule.lastError
    ? " | last delivery unconfirmed"
    : schedule.lastAt
      ? ` | last delivered ${new Date(schedule.lastAt).toISOString()}`
      : "";
  return `- ${schedule.name} (${schedule.id}): ${state} | ${formatCadence(schedule.cadence)}${next}${last}`;
}

function summarizeRun(entry: BotScheduleRun): string {
  const label = entry.status === "delivered"
    ? "delivered to bot chat (completion is tracked in chat)"
    : entry.status === "pending"
      ? entry.error ? "delivery unconfirmed, retrying" : "delivering"
      : "delivery unconfirmed";
  const at = new Date(entry.deliveredAt ?? entry.endedAt ?? entry.lastAttemptAt ?? entry.startedAt).toISOString();
  return `- ${entry.id} (${entry.trigger}): ${label} at ${at} (attempts: ${entry.attempts})`;
}

export function createScheduleTools(
  schedules: ReturnType<typeof createScheduleStore>,
  ensureBot: (id: string) => Promise<unknown>,
  deliverPrompt: (paseo: PaseoApi, botId: string, messageId: string, text: string) => Promise<unknown>,
  errorCode: (error: unknown) => string,
) {
  const noSend: Send = async () => { throw new Error("SCHEDULE_DELIVERY_UNCONFIRMED"); };
  const idSchema = z.uuid();

  return [
    defineAgentTool({
      name: "bot_schedules_list",
      title: "List bot schedules",
      description: "List scheduled prompts owned by this bot only. Does not access other bots, daemon schedules, or Today Spaces.",
      input: z.strictObject({}),
      async execute(_input, { agent }) {
        try {
          const botId = await authorizeBotAgent(agent, ensureBot);
          const result = await schedules.rpc({ op: "list", botId }, ensureBot, noSend);
          const items = result.schedules ?? [];
          const text = items.length === 0
            ? "No schedules configured for this bot."
            : items.map(summarizeSchedule).join("\n");
          return { text, structuredContent: { schedules: items } };
        } catch (error) {
          return { text: errorCode(error), isError: true };
        }
      },
    }),
    defineAgentTool({
      name: "bot_schedules_runs",
      title: "List schedule delivery history",
      description:
        "Show recent delivery history for one of this bot's schedules. " +
        "History records prompt delivery to the bot chat (not whether a chat turn completed).",
      input: z.strictObject({
        id: idSchema,
        limit: z.number().int().min(1).max(100).optional(),
      }),
      async execute(input, { agent }) {
        try {
          const botId = await authorizeBotAgent(agent, ensureBot);
          const result = await schedules.rpc({ op: "runs", id: input.id, botId, limit: input.limit }, ensureBot, noSend);
          const entries = result.runs ?? [];
          const text = entries.length === 0
            ? "No delivery runs recorded for this schedule yet."
            : entries.map(summarizeRun).join("\n");
          return { text, structuredContent: { runs: entries } };
        } catch (error) {
          return { text: errorCode(error), isError: true };
        }
      },
    }),
    defineAgentTool({
      name: "bot_schedules_create",
      title: "Create bot schedule",
      description:
        "Create a scheduled prompt for this bot only. Cadence supports once (at epoch ms + IANA timeZone), " +
        "weekly (weekdays 1=Sun..7=Sat, hour 0..23, minute 0..59, timeZone), or monthly (day 1..31, hour, minute, timeZone). " +
        "Pass an optional UUID id to make retries idempotent.",
      input: scheduleFields.extend({ id: idSchema.optional() }),
      async execute(input, { agent }) {
        try {
          const botId = await authorizeBotAgent(agent, ensureBot);
          const id = input.id ?? randomUUID();
          const result = await schedules.rpc(
            { op: "create", id, botId, name: input.name, prompt: input.prompt, cadence: input.cadence },
            ensureBot,
            noSend,
          );
          const created = result.schedule!;
          return {
            text: `Created schedule "${created.name}" (${created.id}). ${formatCadence(created.cadence)}.`,
            structuredContent: { schedule: created },
          };
        } catch (error) {
          return { text: errorCode(error), isError: true };
        }
      },
    }),
    defineAgentTool({
      name: "bot_schedules_update",
      title: "Update bot schedule",
      description:
        "Edit the name, prompt, or cadence of an existing schedule owned by this bot. " +
        "Cannot edit while a delivery is pending.",
      input: z.strictObject({
        id: idSchema,
        name: scheduleFields.shape.name,
        prompt: scheduleFields.shape.prompt,
        cadence: botCadence,
      }),
      async execute(input, { agent }) {
        try {
          const botId = await authorizeBotAgent(agent, ensureBot);
          const result = await schedules.rpc(
            { op: "update", id: input.id, botId, name: input.name, prompt: input.prompt, cadence: input.cadence },
            ensureBot,
            noSend,
          );
          const updated = result.schedule!;
          return {
            text: `Updated schedule "${updated.name}" (${updated.id}). ${formatCadence(updated.cadence)}.`,
            structuredContent: { schedule: updated },
          };
        } catch (error) {
          return { text: errorCode(error), isError: true };
        }
      },
    }),
    defineAgentTool({
      name: "bot_schedules_control",
      title: "Control bot schedule",
      description:
        "Pause, resume, run now, or delete one of this bot's schedules. " +
        "Only use action='run' when Andrew explicitly asks to run a schedule now; never trigger action='run' from inside a scheduled prompt. " +
        "Delivery confirms the prompt was queued into chat, not that the bot turn completed.",
      input: z.strictObject({
        action: z.enum(["pause", "resume", "run", "delete"]),
        id: idSchema,
        messageId: idSchema.optional(),
      }),
      async execute(input, { agent, paseo }) {
        try {
          const botId = await authorizeBotAgent(agent, ensureBot);
          if (input.action === "delete") {
            await schedules.rpc({ op: "delete", id: input.id, botId }, ensureBot, noSend);
            return { text: `Deleted schedule ${input.id}.`, structuredContent: { deleted: true, id: input.id } };
          }
          if (input.action === "pause" || input.action === "resume") {
            const paused = input.action === "pause";
            const result = await schedules.rpc({ op: "pause", id: input.id, botId, paused }, ensureBot, noSend);
            const schedule = result.schedule!;
            return {
              text: `${paused ? "Paused" : "Resumed"} schedule "${schedule.name}" (${schedule.id}).`,
              structuredContent: { schedule },
            };
          }
          const messageId = input.messageId ?? randomUUID();
          const result = await schedules.rpc(
            { op: "run", id: input.id, botId, messageId },
            ensureBot,
            (targetBotId, targetMessageId, text) => deliverPrompt(paseo, targetBotId, targetMessageId, text),
          );
          const schedule = result.schedule!;
          const recorded = result.run;
          return {
            text:
              `Delivered schedule "${schedule.name}" to your chat` +
              (recorded ? ` (delivery ${recorded.id})` : "") +
              ". Prompt delivery is confirmed; reply completion happens in the queued turn.",
            structuredContent: { schedule, ...(recorded ? { run: recorded } : {}) },
          };
        } catch (error) {
          return { text: errorCode(error), isError: true };
        }
      },
    }),
  ];
}
