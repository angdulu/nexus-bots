import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

const queuedRelay = z.object({
  messageId: z.string(),
  targetAgentId: z.string(),
  text: z.string(),
  attachments: z.array(z.unknown()).optional(),
  sourceAgentId: z.string().optional(),
  sourceAgentServerId: z.string().optional(),
});

export const ROLLOVER_STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const work = z.object({ botId: z.string(), createdAt: z.number() });
const rolloverEntry = z.discriminatedUnion("kind", [
  work.extend({
    kind: z.literal("archive"),
    waitForQueue: z.boolean(),
    relay: queuedRelay.optional(),
    resume: z.object({
      targetAgentId: z.string(),
      workspaceId: z.string(),
      text: z.string(),
      messageId: z.string(),
    }).optional(),
  }),
  work.extend({
    kind: z.literal("child"),
    parentAgentId: z.string(),
    turnId: z.string().nullable(),
    relay: z.object({
      targetAgentId: z.string(),
      messageId: z.string(),
      text: z.string(),
      activeTurnBehavior: z.enum(["queue", "steer"]).optional(),
    }).optional(),
  }),
]);
export type RolloverEntry = z.infer<typeof rolloverEntry>;
const rolloverState = z.record(z.string(), rolloverEntry);

export function createRolloverStore(dataPath: Promise<string>) {
  const serialized = createSerialQueue();
  let entries: Map<string, RolloverEntry> | undefined;

  async function load() {
    if (entries) return entries;
    const file = join(await dataPath, "rollover-state.json");
    try {
      const parsed = rolloverState.parse(JSON.parse(await readFile(file, "utf8")));
      entries = new Map(Object.entries(parsed));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await writeJsonAtomic(file, {});
      entries = new Map();
    }
    return entries;
  }

  return {
    list: () => serialized(async () => [...await load()]),
    get: (id: string) => serialized(async () => (await load()).get(id)),
    set: (id: string, entry?: RolloverEntry) => serialized(async () => {
      const current = await load();
      if (!entry && !current.has(id)) return;
      const next = new Map(current);
      if (entry) next.set(id, entry);
      else next.delete(id);
      const file = join(await dataPath, "rollover-state.json");
      await writeJsonAtomic(file, Object.fromEntries(next));
      entries = next;
    }),
  };
}

