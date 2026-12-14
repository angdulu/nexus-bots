import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  INBOX_MAX_AGE_DAYS,
  INBOX_MAX_ITEMS,
  INBOX_TRASH_RETENTION_DAYS,
  type Briefing,
} from "../shared/briefings.ts";
import { normalizeBotTarget } from "../shared/bots.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = INBOX_MAX_AGE_DAYS * DAY_MS;
const TRASH_RETENTION_MS = INBOX_TRASH_RETENTION_DAYS * DAY_MS;

export type BriefingAppendInput = {
  title: string;
  body: string;
  channel?: string;
  author?: string;
};

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

function isTrashed(item: Briefing): boolean {
  return typeof item.deletedAt === "string" && item.deletedAt.length > 0;
}

function countUnread(items: readonly Briefing[]): number {
  let unread = 0;
  for (const item of items) {
    if (!isTrashed(item) && !item.read) unread += 1;
  }
  return unread;
}

function activeItems(items: readonly Briefing[]): Briefing[] {
  return items.filter((item) => !isTrashed(item));
}

function trashedItems(items: readonly Briefing[]): Briefing[] {
  return items.filter(isTrashed);
}

export function createInboxStore(root: string, options?: { now?: () => number }) {
  const file = join(root, "inbox.json");
  const tmpFile = join(root, "inbox.json.tmp");
  const serialized = createSerialQueue();
  const now = options?.now ?? Date.now;

  function prune(items: readonly Briefing[], nowMs: number): Briefing[] {
    const active = items
      .filter((item) => {
        if (isTrashed(item)) return false;
        const parsed = Date.parse(item.ts);
        return !Number.isNaN(parsed) && nowMs - parsed <= MAX_AGE_MS;
      })
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
      .slice(0, INBOX_MAX_ITEMS);

    const trash = items
      .filter((item) => {
        if (!isTrashed(item)) return false;
        const deletedMs = Date.parse(item.deletedAt!);
        return !Number.isNaN(deletedMs) && nowMs - deletedMs <= TRASH_RETENTION_MS;
      })
      .sort((a, b) => Date.parse(b.deletedAt!) - Date.parse(a.deletedAt!))
      .slice(0, INBOX_MAX_ITEMS);

    return [...active, ...trash];
  }

  async function read(): Promise<Briefing[]> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const backup = join(root, `inbox.json.corrupt-${now()}`);
      try {
        await rename(file, backup);
      } catch (renameError) {
        console.error("Bots inbox rename corrupt:", renameError instanceof Error ? renameError.message : renameError);
      }
      console.error(
        `Bots inbox corrupt (${error instanceof Error ? error.message : error}); quarantined to ${backup}`,
      );
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return (parsed as Array<Partial<Briefing>>).flatMap((entry) => {
      if (
        !entry ||
        typeof entry.id !== "string" || !entry.id ||
        typeof entry.ts !== "string" || Number.isNaN(Date.parse(entry.ts)) ||
        typeof entry.title !== "string" || !entry.title.trim() ||
        typeof entry.body !== "string"
      ) {
        return [];
      }
      const channel = typeof entry.channel === "string" ? normalizeBotTarget(entry.channel) : "";
      const author = typeof entry.author === "string" ? normalizeBotTarget(entry.author).slice(0, 100) : "";
      const deletedAt = typeof entry.deletedAt === "string" && !Number.isNaN(Date.parse(entry.deletedAt))
        ? entry.deletedAt
        : undefined;
      return [{
        id: entry.id,
        ts: entry.ts,
        title: entry.title.trim(),
        body: entry.body,
        ...(channel ? { channel } : {}),
        ...(author ? { author } : {}),
        read: Boolean(entry.read),
        ...(deletedAt ? { deletedAt } : {}),
      }];
    });
  }

  async function save(items: readonly Briefing[]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(tmpFile, JSON.stringify(items, null, 2) + "\n", { mode: 0o600 });
    await rename(tmpFile, file);
  }

  return {
    list: () => serialized(async () => {
      const all = prune(await read(), now());
      return { items: activeItems(all), trash: trashedItems(all), unread: countUnread(all) };
    }),

    append: (input: BriefingAppendInput) => serialized(async () => {
      const nowMs = now();
      const channel = input.channel ? normalizeBotTarget(input.channel) : "";
      const author = input.author ? normalizeBotTarget(input.author).slice(0, 100) : "";
      const item: Briefing = {
        id: randomUUID(),
        ts: new Date(nowMs).toISOString(),
        title: input.title.trim(),
        body: input.body,
        ...(channel ? { channel } : {}),
        ...(author ? { author } : {}),
        read: false,
      };
      const all = prune([item, ...(await read())], nowMs);
      await save(all);
      return item;
    }),

    markRead: (id: string) => serialized(async () => {
      const all = prune(await read(), now());
      const item = all.find((entry) => !isTrashed(entry) && entry.id === id);
      if (!item) throw new Error("BRIEFING_NOT_FOUND");
      if (item.read) return { item, unread: countUnread(all), changed: false };
      item.read = true;
      await save(all);
      return { item, unread: countUnread(all), changed: true };
    }),

    markUnread: (id: string) => serialized(async () => {
      const all = prune(await read(), now());
      const item = all.find((entry) => !isTrashed(entry) && entry.id === id);
      if (!item) throw new Error("BRIEFING_NOT_FOUND");
      if (!item.read) return { item, unread: countUnread(all), changed: false };
      item.read = false;
      await save(all);
      return { item, unread: countUnread(all), changed: true };
    }),

    /** Moves an active entry to Trash. Deleting one already trashed or gone is a no-op. */
    remove: (id: string) => serialized(async () => {
      const nowMs = now();
      const all = prune(await read(), nowMs);
      const item = all.find((entry) => !isTrashed(entry) && entry.id === id);
      if (!item) return { unread: countUnread(all), changed: false };
      item.deletedAt = new Date(nowMs).toISOString();
      const pruned = prune(all, nowMs);
      await save(pruned);
      return { item, unread: countUnread(pruned), changed: true };
    }),

    /** Restores a trashed entry back to the active inbox. */
    restore: (id: string) => serialized(async () => {
      const nowMs = now();
      const all = prune(await read(), nowMs);
      const item = all.find((entry) => entry.id === id);
      if (!item) throw new Error("BRIEFING_NOT_FOUND");
      if (!isTrashed(item)) return { item, unread: countUnread(all), changed: false };
      delete item.deletedAt;
      const pruned = prune(all, nowMs);
      await save(pruned);
      return { item, unread: countUnread(pruned), changed: true };
    }),

    /** Permanently deletes one entry from Trash. Missing/active entries are a no-op. */
    purge: (id: string) => serialized(async () => {
      const all = prune(await read(), now());
      const kept = all.filter((entry) => !(isTrashed(entry) && entry.id === id));
      const changed = kept.length !== all.length;
      if (changed) await save(kept);
      return { unread: countUnread(kept), changed };
    }),

    /** Permanently deletes all entries in Trash. */
    emptyTrash: () => serialized(async () => {
      const all = prune(await read(), now());
      const kept = activeItems(all);
      const removed = all.length - kept.length;
      if (removed > 0) await save(kept);
      return { removed, unread: countUnread(kept), changed: removed > 0 };
    }),

    markAllRead: () => serialized(async () => {
      const all = prune(await read(), now());
      let changed = false;
      for (const item of all) {
        if (!isTrashed(item) && !item.read) {
          item.read = true;
          changed = true;
        }
      }
      if (changed) await save(all);
      return { unread: 0, changed };
    }),
  };
}
