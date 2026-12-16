import { createHash } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { GROUP_MAIN_THREAD, groupEventSchema, groupSchema, type Group } from "../shared/groups.ts";
import { stableUuid } from "./agents.ts";
import { createKeyedQueue, createSerialQueue, writeJsonAtomic } from "./store.ts";

export const GROUPS_DIR = "groups";

const unseenMessageSchema = z.object({
  seq: z.number(),
  eventId: z.string(),
  authorLabel: z.string(),
  text: z.string(),
});
export type UnseenMessage = z.infer<typeof unseenMessageSchema>;

const inFlightTurnSchema = z.object({
  memberId: z.string(),
  agentId: z.string(),
  messageId: z.string(),
  generation: z.number(),
  triggerEventId: z.string(),
  targetEventId: z.string(),
  threadId: z.string(),
  prompt: z.string(),
  includedUnseenSeq: z.number(),
  sent: z.boolean(),
  startedAt: z.number(),
  /** Set when Paseo canceled the turn while its agent was closing; a resumed turn may still answer. */
  cancelReason: z.string().optional(),
});
export type InFlightTurn = z.infer<typeof inFlightTurnSchema>;

const groupFileSchema = z.object({
  version: z.literal(1),
  state: z.enum(["pending", "ready"]),
  group: groupSchema,
  events: z.array(groupEventSchema),
  generation: z.number(),
  lastCompletedMemberId: z.string().nullable().default(null),
  activeThreadId: z.string().default(GROUP_MAIN_THREAD),
  inFlight: z.record(z.string(), inFlightTurnSchema).default({}),
  nextRoundMemberIds: z.array(z.string()).default([]),
  nextRoundSourceByMember: z.record(z.string(), z.string()).default({}),
  deferredSourceByMember: z.record(z.string(), z.string()).default({}),
  unseenByMember: z.record(z.string(), z.array(unseenMessageSchema)).default({}),
  invalidatedMessageIds: z.array(z.string()).default([]),
  processedTurnKeys: z.array(z.string()).default([]),
});
export type GroupFileState = z.infer<typeof groupFileSchema>;

export type GroupAgentIndexEntry = {
  groupId: string;
  memberId: string;
  botId: string;
  removedAt: number | null;
};

/** Deterministic Paseo agent ID per (group, member) so retries never create duplicate sessions. */
export function plannedGroupMemberAgentId(groupId: string, memberId: string): string {
  return stableUuid("nexus-bots:group-member", groupId, memberId);
}

function groupFileName(groupId: string): string {
  return `${createHash("sha256").update(groupId).digest("hex")}.json`;
}

export function createGroupStore(dataPath: Promise<string>) {
  const loadQueue = createSerialQueue();
  const serialize = createKeyedQueue();
  let cache: Map<string, GroupFileState> | undefined;
  let agentIndex: Map<string, GroupAgentIndexEntry> | undefined;

  function indexRecord(record: GroupFileState) {
    if (!agentIndex) return;
    for (const member of record.group.members) {
      agentIndex.set(member.agentId, {
        groupId: record.group.groupId,
        memberId: member.memberId,
        botId: member.botId,
        removedAt: member.removedAt,
      });
    }
  }

  async function dirPath(): Promise<string> {
    const dir = join(await dataPath, GROUPS_DIR);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  async function ensureLoaded(): Promise<Map<string, GroupFileState>> {
    if (cache) return cache;
    return loadQueue(async () => {
      if (cache) return cache;
      const dir = await dirPath();
      const entries = await readdir(dir, { withFileTypes: true });
      const nextCache = new Map<string, GroupFileState>();
      const nextIndex = new Map<string, GroupAgentIndexEntry>();
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        const raw = await readFile(join(dir, entry.name), "utf8");
        const parsed = groupFileSchema.parse(JSON.parse(raw));
        nextCache.set(parsed.group.groupId, parsed);
        for (const member of parsed.group.members) {
          nextIndex.set(member.agentId, {
            groupId: parsed.group.groupId,
            memberId: member.memberId,
            botId: member.botId,
            removedAt: member.removedAt,
          });
        }
      }
      cache = nextCache;
      agentIndex = nextIndex;
      return cache;
    });
  }

  async function writeRecord(record: GroupFileState): Promise<void> {
    const dir = await dirPath();
    const cloned = structuredClone(record);
    await writeJsonAtomic(join(dir, groupFileName(record.group.groupId)), cloned);
    const map = await ensureLoaded();
    map.set(record.group.groupId, cloned);
    indexRecord(cloned);
  }

  return {
    /** Runs work for one group at a time. */
    serialize,

    list: async (includeArchived = false): Promise<Group[]> => {
      const map = await ensureLoaded();
      return [...map.values()]
        .filter((entry) => entry.state === "ready" && (includeArchived || entry.group.archivedAt === null))
        .map((entry) => structuredClone(entry.group))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.groupId.localeCompare(b.groupId));
    },

    /** IDs of matching groups, tested without copying their histories. The test must not change the record. */
    findIds: async (matches: (record: Readonly<GroupFileState>) => boolean): Promise<string[]> => {
      const map = await ensureLoaded();
      return [...map.values()].filter(matches).map((entry) => entry.group.groupId);
    },

    /** The bot behind every member session, sessions of removed members included. */
    botIdsByAgent: async (): Promise<Map<string, string>> => {
      await ensureLoaded();
      return new Map([...(agentIndex ?? [])].map(([agentId, entry]) => [agentId, entry.botId]));
    },

    get: async (groupId: string): Promise<GroupFileState | undefined> => {
      const map = await ensureLoaded();
      const found = map.get(groupId);
      return found ? structuredClone(found) : undefined;
    },

    findMemberByAgentId: async (agentId: string): Promise<GroupAgentIndexEntry | undefined> => {
      await ensureLoaded();
      const found = agentIndex?.get(agentId);
      return found ? { ...found } : undefined;
    },

    /** Only a ready, active member with no pending group prompt can run maintenance. */
    findReadyMemberByAgentId: async (agentId: string): Promise<GroupAgentIndexEntry | undefined> => {
      const map = await ensureLoaded();
      const member = agentIndex?.get(agentId);
      if (!member || member.removedAt !== null) return undefined;
      const record = map.get(member.groupId);
      if (!record || record.state !== "ready" || record.group.archivedAt !== null || record.inFlight[member.memberId]) {
        return undefined;
      }
      return { ...member };
    },

    save: writeRecord,
  };
}

export type GroupStore = ReturnType<typeof createGroupStore>;
