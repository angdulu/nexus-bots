import { randomInt } from "node:crypto";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  countUrgentTodos,
  isValidDateString,
  TODO_DONE_RETENTION_DAYS,
  TODO_STORE_VERSION,
  type Todo,
} from "../shared/todos.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DONE_RETENTION_MS = TODO_DONE_RETENTION_DAYS * DAY_MS;
const DEFAULT_LOCK_STALE_MS = 30 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 15 * 1000;
const DEFAULT_LOCK_RETRY_MS = 25;
const DEFAULT_WATCH_POLL_MS = 10 * 1000;
const ID_LENGTH = 6;
const ID_SPACE = 36 ** ID_LENGTH;
const RECENT_DONE_LIMIT = 50;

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

function sortOpenTodos(todos: readonly Todo[]): Todo[] {
  return [...todos].sort((a, b) =>
    (a.due || "9999").localeCompare(b.due || "9999")
    || String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
    || String(a.id || "").localeCompare(String(b.id || "")),
  );
}

function sortDoneTodos(todos: readonly Todo[]): Todo[] {
  return [...todos]
    .sort((a, b) =>
      String(b.doneAt || "").localeCompare(String(a.doneAt || ""))
      || String(a.id || "").localeCompare(String(b.id || "")),
    )
    .slice(0, RECENT_DONE_LIMIT);
}

function pruneDone(todos: readonly StoredTodoRecord[], nowMs: number): StoredTodoRecord[] {
  const cutoff = nowMs - DONE_RETENTION_MS;
  return todos.filter((item) => {
    if (!item.doneAt) return true;
    const doneMs = Date.parse(item.doneAt);
    if (!Number.isFinite(doneMs)) return true;
    return doneMs >= cutoff;
  });
}

function toPublicTodo(item: StoredTodoRecord): Todo {
  return {
    id: String(item.id),
    title: String(item.title),
    due: typeof item.due === "string" && isValidDateString(item.due) ? item.due : null,
    note: typeof item.note === "string" && item.note.trim() ? item.note : null,
    createdAt: String(item.createdAt),
    doneAt: typeof item.doneAt === "string" ? item.doneAt : null,
    discordEventId: typeof item.discordEventId === "string" && item.discordEventId ? item.discordEventId : null,
  };
}

function findMatchingTodo(todos: readonly StoredTodoRecord[], key: string, openOnly: boolean): StoredTodoRecord | undefined {
  return todos.find((item) => {
    if (openOnly && item.doneAt) return false;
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

  return {
    file,

    async list() {
      const store = await readStore();
      const normalized = store.todos.map(toPublicTodo);
      const openTodos = sortOpenTodos(normalized.filter((item) => !item.doneAt));
      const doneTodos = sortDoneTodos(normalized.filter((item) => Boolean(item.doneAt)));
      return {
        todos: openTodos,
        done: doneTodos,
        urgentCount: countUrgentTodos(openTodos, now()),
      };
    },

    async add(input: TodoAddInput) {
      const title = normalizeTitle(input.title);
      const due = normalizeDue(input.due);
      const note = normalizeNote(input.note);
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const existingIds = new Set(store.todos.map((item) => String(item.id)));
        const record: StoredTodoRecord = {
          id: generateId(existingIds),
          title,
          due,
          note,
          createdAt: new Date(now()).toISOString(),
          doneAt: null,
          discordEventId: null,
        };
        store.todos.push(record);
        await writeStoreAtomic(store.todos);
        const openTodos = store.todos.map(toPublicTodo).filter((item) => !item.doneAt);
        return {
          todo: toPublicTodo(record),
          urgentCount: countUrgentTodos(openTodos, now()),
        };
      }, lockOpts);
    },

    async done(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const target = findMatchingTodo(store.todos, key, true);
        if (!target) throw new Error("TODO_NOT_FOUND");
        const nowMs = now();
        target.doneAt = new Date(nowMs).toISOString();
        const pruned = pruneDone(store.todos, nowMs);
        await writeStoreAtomic(pruned);
        const openTodos = pruned.map(toPublicTodo).filter((item) => !item.doneAt);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openTodos, nowMs),
        };
      }, lockOpts);
    },

    async undo(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const target = findMatchingTodo(store.todos, key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        const changed = Boolean(target.doneAt);
        if (changed) {
          target.doneAt = null;
          await writeStoreAtomic(store.todos);
        }
        const openTodos = store.todos.map(toPublicTodo).filter((item) => !item.doneAt);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openTodos, now()),
          changed,
        };
      }, lockOpts);
    },

    /**
     * Removes one completed entry from the shared file (the CLI and nightly read the same format;
     * a removed entry is simply absent). Open to-dos are refused with TODO_NOT_DONE.
     */
    async remove(id: string) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const target = findMatchingTodo(store.todos, key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        if (!target.doneAt) throw new Error("TODO_NOT_DONE");
        const kept = store.todos.filter((item) => item !== target);
        await writeStoreAtomic(kept);
        const openTodos = kept.map(toPublicTodo).filter((item) => !item.doneAt);
        return { removed: 1, urgentCount: countUrgentTodos(openTodos, now()) };
      }, lockOpts);
    },

    /** Removes every completed entry. Writes only when there was one. */
    async clearDone() {
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const kept = store.todos.filter((item) => !item.doneAt);
        const removed = store.todos.length - kept.length;
        if (removed > 0) await writeStoreAtomic(kept);
        const openTodos = kept.map(toPublicTodo);
        return { removed, urgentCount: countUrgentTodos(openTodos, now()) };
      }, lockOpts);
    },

    /** Re-inserts deleted completed entries under the file lock (for delete undo). */
    async restore(items: readonly Todo[]) {
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const existingIds = new Set(store.todos.map((item) => String(item.id)));
        const fallbackDoneAt = new Date(now()).toISOString();
        let restored = 0;
        for (const item of items) {
          const id = String(item.id ?? "").trim();
          if (!id || existingIds.has(id)) continue;
          const record: StoredTodoRecord = {
            id,
            title: normalizeTitle(item.title),
            due: normalizeDue(item.due),
            note: normalizeNote(item.note),
            createdAt: typeof item.createdAt === "string" && item.createdAt ? item.createdAt : fallbackDoneAt,
            doneAt: typeof item.doneAt === "string" && item.doneAt ? item.doneAt : fallbackDoneAt,
            discordEventId: typeof item.discordEventId === "string" && item.discordEventId ? item.discordEventId : null,
          };
          store.todos.push(record);
          existingIds.add(id);
          restored += 1;
        }
        if (restored > 0) await writeStoreAtomic(store.todos);
        const openTodos = store.todos.map(toPublicTodo).filter((item) => !item.doneAt);
        return { restored, urgentCount: countUrgentTodos(openTodos, now()) };
      }, lockOpts);
    },

    async update(id: string, patch: TodoUpdateInput) {
      const key = String(id ?? "").trim();
      if (!key) throw new Error("INVALID_TODO_INPUT");
      const nextTitle = patch.title !== undefined ? normalizeTitle(patch.title) : undefined;
      const nextDue = patch.due !== undefined ? normalizeDue(patch.due) : undefined;
      const nextNote = patch.note !== undefined ? normalizeNote(patch.note) : undefined;
      return await withTodoLock(file, async () => {
        const store = await readStore();
        const target = findMatchingTodo(store.todos, key, false);
        if (!target) throw new Error("TODO_NOT_FOUND");
        if (nextTitle !== undefined) target.title = nextTitle;
        if (nextDue !== undefined) target.due = nextDue;
        if (nextNote !== undefined) target.note = nextNote;
        await writeStoreAtomic(store.todos);
        const openTodos = store.todos.map(toPublicTodo).filter((item) => !item.doneAt);
        return {
          todo: toPublicTodo(target),
          urgentCount: countUrgentTodos(openTodos, now()),
        };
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
