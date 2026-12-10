import { randomInt } from "node:crypto";
import { constants, watch as fsWatch, type FSWatcher } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  countUrgentTodos,
  isValidDateString,
  sortOpenTodos,
  sortTrashedTodos,
  TODO_STORE_VERSION,
  TODO_TRASH_RETENTION_DAYS,
  type Todo,
} from "../shared/todos.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const TRASH_RETENTION_MS = TODO_TRASH_RETENTION_DAYS * DAY_MS;
const DEFAULT_LOCK_STALE_MS = 30 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 15 * 1000;
const DEFAULT_LOCK_RETRY_MS = 25;
const DEFAULT_WATCH_POLL_MS = 10 * 1000;
const ID_LENGTH = 6;
const ID_SPACE = 36 ** ID_LENGTH;

export type TodoAddInput = {
  title: string;
  due?: string | null;
  note?: string | null;
};

export type TodoUpdateInput = {
  title?: string;
  due?: string | null;
  note?: string | null;
};

export type TodoLockOptions = {
  staleMs?: number;
  timeoutMs?: number;
  retryMs?: number;
};

export type TodoStoreOptions = {
  now?: () => number;
  lock?: TodoLockOptions;
};

type StoredTodoRecord = Todo & Record<string, unknown>;

type StoreFile = {
  version: number;
  todos: StoredTodoRecord[];
};

export function defaultTodoFilePath(): string {
  return join(homedir(), ".local", "share", "nexus-todo", "todos.json");
}

export function resolveTodoFilePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NEXUS_TODO_FILE?.trim();
  return override || defaultTodoFilePath();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateId(existingIds: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const id = randomInt(0, ID_SPACE).toString(36).padStart(ID_LENGTH, "0");
    if (!existingIds.has(id)) return id;
  }
  throw new Error("TODO_ID_EXHAUSTED");
}

function normalizeTitle(raw: string): string {
  const clean = String(raw ?? "").trim().slice(0, 100);
  if (!clean) throw new Error("INVALID_TODO_INPUT");
  return clean;
}

function normalizeDue(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const clean = String(raw).trim();
  if (!clean) return null;
  if (!isValidDateString(clean)) throw new Error("INVALID_TODO_INPUT");
  return clean;
}

function normalizeNote(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const clean = String(raw).trim().slice(0, 1000);
  return clean || null;
}

function trashedAtOf(item: { doneAt?: unknown; trashedAt?: unknown }): string | null {
  if (typeof item.trashedAt === "string" && item.trashedAt) return item.trashedAt;
  if (typeof item.doneAt === "string" && item.doneAt) return item.doneAt;
  return null;
}

function isStoredTrashed(item: StoredTodoRecord): boolean {
  return trashedAtOf(item) !== null;
}

function isExpired(item: StoredTodoRecord, nowMs: number): boolean {
  const at = item.trashedAt;
  if (!at) return false;
  const ms = Date.parse(at);
  return Number.isFinite(ms) && ms < nowMs - TRASH_RETENTION_MS;
}

/**
 * Legacy completed records (doneAt, no trashedAt) move to Trash as of now, so they get a full
 * retention period there. Returns how many were stamped.
 */
function stampLegacyDone(todos: readonly StoredTodoRecord[], nowMs: number): number {
  const at = new Date(nowMs).toISOString();
  let stamped = 0;
  for (const item of todos) {
    if (item.doneAt && !item.trashedAt) {
      item.trashedAt = at;
      stamped += 1;
    }
  }
  return stamped;
}

/** Purge Trash older than 30 days on writes. */
function prepareForWrite(todos: readonly StoredTodoRecord[], nowMs: number): StoredTodoRecord[] {
  return todos.filter((item) => !isExpired(item, nowMs));
}

function openPublic(todos: readonly StoredTodoRecord[]): Todo[] {
  return todos.filter((item) => !isStoredTrashed(item)).map(toPublicTodo);
}

function toPublicTodo(item: StoredTodoRecord): Todo {
  return {
    id: String(item.id),
    title: String(item.title),
    due: typeof item.due === "string" && isValidDateString(item.due) ? item.due : null,
    note: typeof item.note === "string" && item.note.trim() ? item.note : null,
    createdAt: String(item.createdAt),
    doneAt: typeof item.doneAt === "string" && item.doneAt ? item.doneAt : null,
    trashedAt: trashedAtOf(item),
    discordEventId: typeof item.discordEventId === "string" && item.discordEventId ? item.discordEventId : null,
  };
}

function findMatchingTodo(todos: readonly StoredTodoRecord[], key: string, openOnly: boolean): StoredTodoRecord | undefined {
  return todos.find((item) => {
    if (openOnly && isStoredTrashed(item)) return false;
    return item.id === key || (typeof item.discordEventId === "string" && item.discordEventId === key);
  });
}

async function releaseLockFile(lock: string, released: string): Promise<void> {
  try {
    await rename(lock, released);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function withTodoLock<T>(file: string, fn: () => Promise<T>, options: TodoLockOptions = {}): Promise<T> {
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const released = `${file}.lock.released`;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lock, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`, "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await releaseLockFile(lock, released).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let recovered = false;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs > staleMs) {
          await releaseLockFile(lock, released);
          recovered = true;
        } else {
          const pid = Number((await readFile(lock, "utf8")).trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
            } catch (killErr) {
              if ((killErr as NodeJS.ErrnoException).code === "ESRCH") {
                await releaseLockFile(lock, released);
                recovered = true;
              }
            }
          }
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") recovered = true;
        else throw statErr;
      }
      if (recovered) continue;
      if (Date.now() >= deadline) throw new Error("TODO_LOCK_TIMEOUT");
      await delay(retryMs);
    }
  }

  try {
    return await fn();
  } finally {
    await releaseLockFile(lock, released).catch(() => undefined);
  }
}

export function createTodoStore(file: string, options: TodoStoreOptions = {}) {
  const now = options.now ?? Date.now;
  const lockOpts = options.lock ?? {};
  let lastKnownSig: string | null = null;

  async function fileSignature(): Promise<string> {
    try {
      const st = await stat(file);
      return `${st.mtimeMs}:${st.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
  }

  async function readStore(): Promise<StoreFile> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: TODO_STORE_VERSION, todos: [] };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("INVALID_TODO_STORE");
    }
    if (!parsed || typeof parsed !== "object") throw new Error("INVALID_TODO_STORE");
    const doc = parsed as { version?: unknown; todos?: unknown };
    if (doc.version !== TODO_STORE_VERSION) throw new Error("UNSUPPORTED_TODO_VERSION");
    if (!Array.isArray(doc.todos)) throw new Error("INVALID_TODO_STORE");
    return { version: TODO_STORE_VERSION, todos: doc.todos as StoredTodoRecord[] };
  }

  async function writeStoreAtomic(todos: readonly StoredTodoRecord[]): Promise<void> {
    const dir = dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `.${basename(file)}.tmp`);
    const payload = JSON.stringify({ version: TODO_STORE_VERSION, todos }, null, 2) + "\n";
    await writeFile(tmp, payload, { mode: 0o600 });
    await rename(tmp, file);
    lastKnownSig = await fileSignature().catch(() => null);
  }

  // Call only while holding the shared file lock.
  async function readMigratedStore() {
    const store = await readStore();
    const nowMs = now();
    const migrated = stampLegacyDone(store.todos, nowMs);
    if (!migrated) return { store, migrated, backup: null };
    const backup = `${file}.bak-trash-${new Date(nowMs).toISOString().replace(/[:.]/g, "-")}`;
    await copyFile(file, backup, constants.COPYFILE_EXCL);
    await writeStoreAtomic(store.todos);
    return { store, migrated, backup };
  }

  return {
    file,

    async list() {
      let store = await readStore();
      if (store.todos.some((item) => item.doneAt && !item.trashedAt)) {
        store = await withTodoLock(file, async () => (await readMigratedStore()).store, lockOpts);
      }
      const nowMs = now();
      const live = store.todos.filter((item) => !isExpired(item, nowMs));
      const openTodos = sortOpenTodos(openPublic(live));
      const trash = sortTrashedTodos(live.filter(isStoredTrashed).map(toPublicTodo));
      return {
        todos: openTodos,
        trash,
        // Older clients still show a Completed list.
        done: trash.filter((item) => item.doneAt).sort((a, b) => b.doneAt!.localeCompare(a.doneAt!)),
        urgentCount: countUrgentTodos(openTodos, nowMs),
      };
    },

    async add(input: TodoAddInput) {
      const title = normalizeTitle(input.title);
      const due = normalizeDue(input.due);
      const note = normalizeNote(input.note);
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const existingIds = new Set(store.todos.map((item) => String(item.id)));
        const record: StoredTodoRecord = {
          id: generateId(existingIds),
          title,
          due,
          note,
          createdAt: new Date(nowMs).toISOString(),
          doneAt: null,
          trashedAt: null,
          discordEventId: null,
        };
        store.todos.push(record);
        const kept = prepareForWrite(store.todos, nowMs);
        await writeStoreAtomic(kept);
        return {
          todo: toPublicTodo(record),
          urgentCount: countUrgentTodos(openPublic(kept), nowMs),
        };
      }, lockOpts);
    },

    /** Completes an open to-do: it moves to Trash with doneAt and trashedAt set to now. */
    async done(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const target = findMatchingTodo(store.todos, key, true);
        if (!target) throw new Error("TODO_NOT_FOUND");
        const nowMs = now();
        const at = new Date(nowMs).toISOString();
        target.doneAt = at;
        target.trashedAt = at;
        const kept = prepareForWrite(store.todos, nowMs);
        await writeStoreAtomic(kept);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openPublic(kept), nowMs),
        };
      }, lockOpts);
    },

    /** Moves an open to-do to Trash (not completed). No-op when it is already there. */
    async trash(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const target = findMatchingTodo(prepareForWrite(store.todos, nowMs), key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        const changed = !isStoredTrashed(target);
        if (changed) target.trashedAt = new Date(nowMs).toISOString();
        const kept = changed ? prepareForWrite(store.todos, nowMs) : store.todos;
        if (changed) await writeStoreAtomic(kept);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openPublic(kept), nowMs),
          changed,
        };
      }, lockOpts);
    },

    /** Puts a trashed (deleted or completed) to-do back on the list. */
    async restoreFromTrash(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const target = findMatchingTodo(prepareForWrite(store.todos, nowMs), key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        const changed = isStoredTrashed(target);
        if (changed) {
          target.doneAt = null;
          target.trashedAt = null;
        }
        const kept = changed ? prepareForWrite(store.todos, nowMs) : store.todos;
        if (changed) await writeStoreAtomic(kept);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openPublic(kept), nowMs),
          changed,
        };
      }, lockOpts);
    },

    /** Permanently deletes one entry in Trash. Open or missing entries are a no-op. */
    async purge(id: string, completedOnly = false) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const target = findMatchingTodo(prepareForWrite(store.todos, nowMs), key, false);
        if (completedOnly) {
          if (!target) throw new Error("TODO_NOT_FOUND");
          if (!target.doneAt) throw new Error("TODO_NOT_DONE");
        }
        if (!target || !isStoredTrashed(target)) {
          return { removed: 0, urgentCount: countUrgentTodos(openPublic(store.todos), nowMs) };
        }
        const kept = prepareForWrite(store.todos.filter((item) => item !== target), nowMs);
        await writeStoreAtomic(kept);
        return { removed: 1, urgentCount: countUrgentTodos(openPublic(kept), nowMs) };
      }, lockOpts);
    },

    /** Permanently deletes everything in Trash. Writes only when there was something. */
    async emptyTrash(completedOnly = false) {
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const live = prepareForWrite(store.todos, nowMs);
        const kept = live.filter((item) => completedOnly ? !item.doneAt : !isStoredTrashed(item));
        const removed = live.length - kept.length;
        if (removed > 0) await writeStoreAtomic(kept);
        return { removed, urgentCount: countUrgentTodos(openPublic(kept), nowMs) };
      }, lockOpts);
    },

    /**
     * Legacy undo of a permanent delete: re-inserts records under the file lock. They come back
     * into Trash (keeping their trashedAt/doneAt, or stamped now); open records come back open.
     */
    async restore(items: readonly Todo[]) {
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const existingIds = new Set(store.todos.map((item) => String(item.id)));
        const fallback = new Date(nowMs).toISOString();
        let restored = 0;
        for (const item of items) {
          const id = String(item.id ?? "").trim();
          if (!id || existingIds.has(id)) continue;
          const doneAt = typeof item.doneAt === "string" && item.doneAt ? item.doneAt : null;
          const trashedAt = typeof item.trashedAt === "string" && item.trashedAt ? item.trashedAt : doneAt ? fallback : null;
          const record: StoredTodoRecord = {
            id,
            title: normalizeTitle(item.title),
            due: normalizeDue(item.due),
            note: normalizeNote(item.note),
            createdAt: typeof item.createdAt === "string" && item.createdAt ? item.createdAt : fallback,
            doneAt,
            trashedAt,
            discordEventId: typeof item.discordEventId === "string" && item.discordEventId ? item.discordEventId : null,
          };
          store.todos.push(record);
          existingIds.add(id);
          restored += 1;
        }
        const kept = restored > 0 ? prepareForWrite(store.todos, nowMs) : store.todos;
        if (restored > 0) await writeStoreAtomic(kept);
        return { restored, urgentCount: countUrgentTodos(openPublic(kept), nowMs) };
      }, lockOpts);
    },

    async update(id: string, patch: TodoUpdateInput) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : undefined;
      const nextDue = patch.due !== undefined ? normalizeDue(patch.due) : undefined;
      const nextNote = patch.note !== undefined ? normalizeNote(patch.note) : undefined;
      return await withTodoLock(file, async () => {
        const { store } = await readMigratedStore();
        const nowMs = now();
        const target = findMatchingTodo(prepareForWrite(store.todos, nowMs), key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        if (nextTitle !== undefined) target.title = nextTitle;
        if (nextDue !== undefined) target.due = nextDue;
        if (nextNote !== undefined) target.note = nextNote;
        const kept = prepareForWrite(store.todos, nowMs);
        await writeStoreAtomic(kept);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openPublic(kept), nowMs),
        };
      }, lockOpts);
    },

    /**
     * One-time move of legacy completed to-dos into Trash (trashedAt = now). Copies the file to
     * `<file>.bak-trash-<timestamp>` first and writes only when something needs migrating.
     */
    async migrateLegacyDone() {
      return await withTodoLock(file, async () => {
        const { migrated, backup } = await readMigratedStore();
        return { migrated, backup };
      }, lockOpts);
    },

    watch(onChange: () => void, watchOptions?: { pollMs?: number }): () => void {
      const pollMs = watchOptions?.pollMs ?? DEFAULT_WATCH_POLL_MS;
      const dir = dirname(file);
      const targetName = basename(file);
      let stopped = false;
      let watcher: FSWatcher | null = null;
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;

      async function check() {
        if (stopped) return;
        let sig: string;
        try {
          sig = await fileSignature();
        } catch {
          return;
        }
        if (stopped) return;
        if (lastKnownSig === null) {
          lastKnownSig = sig;
          return;
        }
        if (sig !== lastKnownSig) {
          lastKnownSig = sig;
          onChange();
        }
        if (!watcher && sig !== "missing") attachFsWatch();
      }

      function scheduleCheck() {
        if (stopped || debounceTimer) return;
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void check();
        }, 100);
        debounceTimer.unref?.();
      }

      function attachFsWatch() {
        if (stopped || watcher) return;
        try {
          watcher = fsWatch(dir, (_event, filename) => {
            if (!filename || filename === targetName) scheduleCheck();
          });
          watcher.on("error", () => {
            watcher?.close();
            watcher = null;
          });
        } catch {
          watcher = null;
        }
      }

      void fileSignature().then((sig) => {
        if (!stopped && lastKnownSig === null) lastKnownSig = sig;
      }).catch(() => undefined);

      attachFsWatch();
      const pollTimer = setInterval(() => {
        void check();
      }, pollMs);
      pollTimer.unref?.();

      return () => {
        stopped = true;
        clearInterval(pollTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        watcher?.close();
        watcher = null;
      };
    },
  };
}
