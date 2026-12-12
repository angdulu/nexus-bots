import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import {
  USAGE_HISTORY_MS,
  USAGE_PROVIDERS,
  usageSourceSchema,
  usageStatusSchema,
  type UsagePoint,
  type UsageProvider,
  type UsageWindow,
} from "../shared/usage.ts";

const SPARKLINE_BUCKETS = 42;
const WINDOW_SECONDS: Record<string, number> = {
  session: 18_000, "5h": 18_000, "5-hour": 18_000, weekly: 604_800, "30-day": 2_592_000,
};

type UsageSample = Omit<UsageWindow, "label" | "history"> & {
  sourceId: UsageProvider["sourceId"];
  label: string | null;
  ts: number;
  durationSeconds: number | null;
};

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseUsageLines(contents: string): UsageSample[] {
  const samples: UsageSample[] = [];
  for (const line of contents.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const fields = row as Record<string, unknown>;
    const source = usageSourceSchema.safeParse(fields.sourceId);
    const ts = timestamp(fields.ts);
    if (!source.success || ts === null) continue;

    const status = usageStatusSchema.safeParse(fields.status);
    const remaining = finiteNumber(fields.remainingPct);
    const used = finiteNumber(fields.usedPct);
    const percent = remaining ?? (used === null ? null : 100 - used);
    samples.push({
      sourceId: source.data,
      ts,
      label: typeof fields.label === "string" ? fields.label.trim() || null : null,
      remainingPct: percent === null ? null : Math.min(100, Math.max(0, percent)),
      resetsAt: typeof fields.resetsAt === "string" && timestamp(fields.resetsAt) !== null ? fields.resetsAt : null,
      durationSeconds: finiteNumber(fields.durationSeconds),
      fetchedAt: timestamp(fields.fetchedAt),
      status: status.data ?? "unknown",
    });
  }
  return samples;
}

function windowLength(sample: UsageSample) {
  if (sample.durationSeconds !== null && sample.durationSeconds > 0) return sample.durationSeconds;
  const suffix = sample.label?.split("·").at(-1)?.trim().toLowerCase();
  return (suffix && Object.hasOwn(WINDOW_SECONDS, suffix) ? WINDOW_SECONDS[suffix] : Infinity);
}

function downsample(points: UsagePoint[], now: number): UsagePoint[] {
  const start = now - USAGE_HISTORY_MS;
  const width = USAGE_HISTORY_MS / SPARKLINE_BUCKETS;
  const buckets = new Map<number, UsagePoint>();
  for (const point of points) {
    if (point.ts < start) continue;
    const bucket = Math.min(SPARKLINE_BUCKETS - 1, Math.floor((point.ts - start) / width));
    buckets.set(bucket, point);
  }
  return [...buckets.values()];
}

// Disabled is a state of the same Antigravity limit. Codex changed from
// a monthly plan to paired short/weekly windows. Keep gaps within a plan.
function activeWindows(provider: UsageProvider) {
  const latest = new Map<string, UsageWindow>();
  for (const window of provider.windows) {
    const key = provider.sourceId === "antigravity" ? window.label.replace(/ · Disabled$/, "") : window.label;
    const previous = latest.get(key);
    if (!previous || (window.fetchedAt ?? 0) >= (previous.fetchedAt ?? 0)) latest.set(key, window);
  }
  if (provider.sourceId === "codex") {
    const monthly = latest.get("30-day")?.fetchedAt;
    const paired = Math.max(latest.get("5-hour")?.fetchedAt ?? 0, latest.get("Weekly")?.fetchedAt ?? 0);
    if (monthly && paired && monthly !== paired) {
      for (const label of monthly < paired ? ["30-day"] : ["5-hour", "Weekly"]) latest.delete(label);
    }
  }
  return [...latest.values()];
}

export function aggregateUsage(samples: UsageSample[], now: number): UsageProvider[] {
  const ordered = samples.filter((sample) => sample.ts <= now).sort((a, b) => a.ts - b.ts);
  return USAGE_PROVIDERS.map((sourceId) => {
    const windows = new Map<string, { latest: UsageSample; points: UsagePoint[] }>();
    let status: UsageProvider["status"] = null;
    for (const sample of ordered) {
      if (sample.sourceId !== sourceId) continue;
      status = sample.status;
      if (!sample.label) continue;
      const window = windows.get(sample.label) ?? { latest: sample, points: [] };
      window.latest = sample;
      if (sample.remainingPct !== null && sample.status === "available") {
        window.points.push({ ts: sample.ts, remainingPct: sample.remainingPct });
      }
      windows.set(sample.label, window);
    }
    return {
      sourceId,
      status,
      windows: [...windows.entries()]
        .sort(([, a], [, b]) => windowLength(a.latest) - windowLength(b.latest))
        .map(([label, { latest, points }]) => ({
          label,
          remainingPct: latest.remainingPct,
          resetsAt: latest.resetsAt,
          fetchedAt: latest.fetchedAt,
          status: latest.status,
          history: downsample(points, now),
        })),
    };
  });
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readSamples(file: string) {
  return parseUsageLines(await readFile(file, "utf8").catch((error) => {
    if (missing(error)) return "";
    throw error;
  }));
}

export function resolveUsageFilePath() {
  return process.env.USAGE_HISTORY_FILE || join(homedir(), "nexus-ops", "state", "usage-history.jsonl");
}

export async function readUsageHistory(file: string, now = Date.now()) {
  const dir = dirname(file);
  const ext = extname(file);
  const prefix = `${basename(file, ext)}.`;
  const active = await readSamples(file);
  const names = await readdir(dir).catch((error) => {
    if (missing(error)) return [];
    throw error;
  });
  const archives = names.flatMap((name) => {
    if (!name.startsWith(prefix) || !name.endsWith(ext)) return [];
    const suffix = name.slice(prefix.length, name.length - ext.length);
    const match = /^(\d{4}-\d{2})(?:-(\d+))?$/.exec(suffix);
    return match ? [{ name, month: match[1], sequence: Number(match[2] ?? 1) }] : [];
  }).sort((a, b) => b.month.localeCompare(a.month) || b.sequence - a.sequence);
  const rotated: UsageSample[][] = [];
  for (const { name } of archives) {
    const samples = await readSamples(join(dir, name));
    rotated.push(samples);
    if (samples.some((sample) => sample.ts < now - USAGE_HISTORY_MS)) break;
  }
  const providers = aggregateUsage([...rotated.reverse().flat(), ...active], now);
  for (const provider of providers) provider.windows = activeWindows(provider);
  return { asOf: now, providers };
}

const liveReports = z.array(z.object({
  sourceId: z.string(), fetchedAt: z.string().nullish(),
  report: z.object({
    status: z.string(), windows: z.array(z.object({
      label: z.string().nullish(), id: z.string().optional(),
      remainingPct: z.number().nullish(), usedPct: z.number().nullish(),
      resetsAt: z.string().nullish(), durationSeconds: z.number().nullish(),
    })).nullish(),
  }).nullish(),
}));

async function fetchReports(): Promise<unknown> {
  const { stdout } = await promisify(execFile)("paseo", ["usage", "--refresh", "--json"],
    { timeout: 15_000, maxBuffer: 4_000_000 });
  return JSON.parse(stdout);
}

// Keep scheduled history read-only. A forced daemon call can still return cached windows.
const pending = new Map<string, ReturnType<typeof readLiveUsage>>();

export function refreshUsage(file: string, fetch = fetchReports) {
  const running = pending.get(file);
  if (running) return running;
  const request = readLiveUsage(file, fetch).finally(() => pending.delete(file));
  pending.set(file, request);
  return request;
}

async function readLiveUsage(file: string, fetch: typeof fetchReports) {
  const freshSince = Date.now();
  const [history, raw] = await Promise.all([readUsageHistory(file), fetch()]);
  const reports = liveReports.parse(raw);
  const asOf = Date.now();
  const lines = reports.flatMap(({ sourceId, fetchedAt, report }) =>
    (report?.windows ?? []).map(window => JSON.stringify({
      ...window, label: window.label ?? window.id, sourceId, fetchedAt,
      ts: new Date(asOf).toISOString(), status: report?.status,
    })));
  const live = aggregateUsage(parseUsageLines(lines.join("\n")), asOf);
  for (const provider of history.providers) {
    const current = live.find(p => p.sourceId === provider.sourceId)!;
    provider.status = "unavailable";
    for (const window of current.windows) {
      if (window.status !== "available" || window.remainingPct === null ||
          window.fetchedAt === null || window.fetchedAt < freshSince) continue;
      const old = provider.windows.find(w => w.label === window.label);
      if (old) Object.assign(old, window, { history: old.history });
      else provider.windows.push(window);
      provider.status = "available";
    }
    provider.windows = activeWindows(provider);
    if (current.windows.some(w => w.remainingPct === null)) provider.status = "unavailable";
  }
  return { ...history, asOf, freshSince };
}
