import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { INBOX_MAX_AGE_DAYS, INBOX_MAX_ITEMS, type Briefing } from "../shared/briefings.ts";
import { normalizeChannelName } from "../shared/pets.ts";

const MAX_AGE_MS = INBOX_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;

export type BriefingAppendInput = {
  title: string;
  body: string;
  channel?: string;
};

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

function countUnread(items: readonly Briefing[]): number {
  let unread = 0;
  for (const item of items) {
    if (!item.read) unread += 1;
  }
  return unread;
}

export function createInboxStore(root: string, options?: { now?: () => number }) {
  const file = join(root, "inbox.json");
  const tmpFile = join(root, "inbox.json.tmp");
  const serialized = createSerialQueue();
  const now = options?.now ?? Date.now;

  function prune(items: readonly Briefing[], nowMs: number): Briefing[] {
    const kept = items.filter((item) => {
      const parsed = Date.parse(item.ts);
      return !Number.isNaN(parsed) && nowMs - parsed <= MAX_AGE_MS;
    });
    kept.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
    return kept.slice(0, INBOX_MAX_ITEMS);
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
      const channel = typeof entry.channel === "string" ? normalizeChannelName(entry.channel) : "";
      return [{
        id: entry.id,
        ts: entry.ts,
        title: entry.title.trim(),
        body: entry.body,
        ...(channel ? { channel } : {}),
        read: Boolean(entry.read),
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
      const items = prune(await read(), now());
      return { items, unread: countUnread(items) };
    }),

    append: (input: BriefingAppendInput) => serialized(async () => {
      const nowMs = now();
      const channel = input.channel ? normalizeChannelName(input.channel) : "";
      const item: Briefing = {
        id: randomUUID(),
        ts: new Date(nowMs).toISOString(),
        title: input.title.trim(),
        body: input.body,
        ...(channel ? { channel } : {}),
        read: false,
      };
      const items = prune([item, ...(await read())], nowMs);
      await save(items);
      return item;
    }),

    markRead: (id: string) => serialized(async () => {
      const items = prune(await read(), now());
      const item = items.find((entry) => entry.id === id);
      if (!item) throw new Error("BRIEFING_NOT_FOUND");
      if (item.read) return { item, unread: countUnread(items), changed: false };
      item.read = true;
      await save(items);
      return { item, unread: countUnread(items), changed: true };
    }),

    markUnread: (id: string) => serialized(async () => {
      const items = prune(await read(), now());
      const item = items.find((entry) => entry.id === id);
      if (!item) throw new Error("BRIEFING_NOT_FOUND");
      if (!item.read) return { item, unread: countUnread(items), changed: false };
      item.read = false;
      await save(items);
      return { item, unread: countUnread(items), changed: true };
    }),

    /** Removes the entry. Deleting one that is already gone is a no-op, not an error. */
    remove: (id: string) => serialized(async () => {
      const items = prune(await read(), now());
      const kept = items.filter((entry) => entry.id !== id);
      const changed = kept.length !== items.length;
      if (changed) await save(kept);
      return { unread: countUnread(kept), changed };
    }),

    markAllRead: () => serialized(async () => {
      const items = prune(await read(), now());
      let changed = false;
      for (const item of items) {
        if (!item.read) {
          item.read = true;
          changed = true;
        }
      }
      if (changed) await save(items);
      return { unread: 0, changed };
    }),
  };
}
