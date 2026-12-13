import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

export const WORKER_OWNERSHIP_MAX_ENTRIES = 2_000;

const workerOwnershipRecordSchema = z.object({
  workerId: z.string().min(1).max(160),
  botId: z.string().regex(/^[0-9a-f-]{36}$/),
  originParentAgentId: z.string().min(1).max(160),
  detachedAt: z.number().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type WorkerOwnershipRecord = z.infer<typeof workerOwnershipRecordSchema>;

const workerOwnershipStateSchema = z.record(z.string(), workerOwnershipRecordSchema);

export type RecordWorkerOwnershipInput = {
  workerId: string;
  botId: string;
  originParentAgentId: string;
  detachedAt?: number | null;
  now?: number;
};

export function createWorkerOwnershipStore(dataPath: Promise<string>) {
  const serialized = createSerialQueue();
  let entries: Map<string, WorkerOwnershipRecord> | undefined;

  async function load(): Promise<Map<string, WorkerOwnershipRecord>> {
    if (entries) return entries;
    const file = join(await dataPath, "worker-ownership.json");
    try {
      const parsed = workerOwnershipStateSchema.parse(JSON.parse(await readFile(file, "utf8")));
      entries = new Map(Object.entries(parsed));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      entries = new Map();
    }
    return entries;
  }

  async function persist(next: Map<string, WorkerOwnershipRecord>): Promise<void> {
    let toWrite = next;
    if (toWrite.size > WORKER_OWNERSHIP_MAX_ENTRIES) {
      const sorted = [...toWrite.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      toWrite = new Map(sorted.slice(0, WORKER_OWNERSHIP_MAX_ENTRIES).map((item) => [item.workerId, item]));
    }
    const file = join(await dataPath, "worker-ownership.json");
    await writeJsonAtomic(file, Object.fromEntries(toWrite));
    entries = toWrite;
  }

  return {
    list: (botId?: string) => serialized(async () => {
      const current = await load();
      const values = botId
        ? [...current.values()].filter((entry) => entry.botId === botId)
        : [...current.values()];
      return values.sort((a, b) => b.updatedAt - a.updatedAt);
    }),

    get: (workerId: string) => serialized(async () => {
      if (!workerId) return undefined;
      return (await load()).get(workerId);
    }),

    record: (input: RecordWorkerOwnershipInput) => serialized(async () => {
      const workerId = input.workerId.trim();
      const botId = input.botId.trim();
      const originParentAgentId = input.originParentAgentId.trim();
      if (!workerId || !botId || !originParentAgentId) {
        throw new Error("INVALID_WORKER_OWNERSHIP");
      }
      const current = await load();
      const existing = current.get(workerId);
      // Cross-bot isolation: once owned by a bot, another bot cannot claim this worker.
      if (existing && existing.botId !== botId) {
        return existing;
      }
      const ts = input.now ?? Date.now();
      const detachedAt = existing?.detachedAt ?? (typeof input.detachedAt === "number" ? input.detachedAt : null);
      const nextRecord: WorkerOwnershipRecord = {
        workerId,
        botId,
        originParentAgentId: existing?.originParentAgentId ?? originParentAgentId,
        detachedAt,
        createdAt: existing?.createdAt ?? ts,
        updatedAt: Math.max(existing?.updatedAt ?? 0, ts),
      };
      if (
        existing &&
        existing.detachedAt === nextRecord.detachedAt &&
        existing.originParentAgentId === nextRecord.originParentAgentId &&
        existing.updatedAt === nextRecord.updatedAt
      ) {
        return existing;
      }
      const next = new Map(current);
      next.set(workerId, nextRecord);
      await persist(next);
      return nextRecord;
    }),

    prune: (shouldKeep: (record: WorkerOwnershipRecord) => boolean) => serialized(async () => {
      const current = await load();
      const next = new Map<string, WorkerOwnershipRecord>();
      let removed = 0;
      for (const [id, record] of current) {
        if (shouldKeep(record)) next.set(id, record);
        else removed += 1;
      }
      if (removed > 0) await persist(next);
      return removed;
    }),
  };
}

export type WorkerOwnershipStore = ReturnType<typeof createWorkerOwnershipStore>;
