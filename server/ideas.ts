import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { IDEA_RETENTION_DAYS, ideaSchema, type Idea, type ideasRpc } from "../shared/ideas.ts";
import type { Todo } from "../shared/todos.ts";
import { createKeyedQueue, writeJsonAtomic } from "./store.ts";

const RETENTION_MS = IDEA_RETENTION_DAYS * 86_400_000;
const serialized = createKeyedQueue();
const nextStatus = { accept: "accepted", dismiss: "dismissed", restore: "open", promote: "promoted" } as const;
type Request = typeof ideasRpc.input._output;

type IdeaStoreOptions = {
  now: () => number;
  onChange: () => void;
  insertTodo: (todo: Todo) => Promise<void>;
};

// The to-do limits are UTF-16 lengths. Do not leave a dangling surrogate in iOS JSON.
function clip(text: string, limit: number) {
  return text.trim().slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

export function createIdeaStore(root: string, { now, onChange, insertTodo }: IdeaStoreOptions) {
  const file = join(root, "ideas.json");

  async function read(): Promise<Idea[]> {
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
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      const backup = `${file}.corrupt-${now()}`;
      await rename(file, backup);
      console.error(`Bots ideas corrupt; quarantined to ${backup}`);
      return [];
    }
    return parsed.flatMap((entry) => {
      const result = ideaSchema.safeParse(entry);
      return result.success ? [result.data] : [];
    });
  }

  async function save(items: readonly Idea[]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(file, items);
    onChange();
  }

  async function update(item: Idea, op: Exclude<Request["op"], "list" | "add">, nowMs: number) {
    if (op === "read") {
      if (item.read) return false;
      item.read = true;
      return true;
    }
    if (item.status === nextStatus[op]) return false;
    if (op === "restore") {
      if (item.status !== "dismissed") throw new Error("IDEA_INVALID_TRANSITION");
      delete item.answeredAt;
    } else {
      if (item.status !== "open") throw new Error("IDEA_INVALID_TRANSITION");
      const answeredAt = new Date(nowMs).toISOString();
      if (op === "promote") {
        // Reuse the idea UUID so even a restart between the two file writes is retry-safe.
        await insertTodo({
          id: item.id,
          title: clip(item.title, 100),
          note: clip(item.body, 1000) || null,
          due: null,
          createdAt: answeredAt,
          doneAt: null,
        });
        item.todoId = item.id;
      }
      item.answeredAt = answeredAt;
    }
    item.status = nextStatus[op];
    return true;
  }

  // Keep the status check, to-do creation and write in one queue for this file.
  return (input: Request) => serialized(file, async () => {
    const stored = await read();
    const nowMs = now();
    const items = stored
      .filter((item) => !item.answeredAt || nowMs - Date.parse(item.answeredAt) < RETENTION_MS)
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));

    let item: Idea | undefined;
    let changed = false;
    if (input.op === "add") {
      item = items.find((entry) => entry.key === input.key);
      if (!item) {
        item = {
          id: randomUUID(),
          ts: new Date(nowMs).toISOString(),
          key: input.key,
          title: input.title,
          body: input.body,
          read: false,
          status: "open",
        };
        items.unshift(item);
        changed = true;
      }
    } else if (input.op !== "list") {
      item = items.find((entry) => entry.id === input.id);
      if (!item) throw new Error("IDEA_NOT_FOUND");
      changed = await update(item, input.op, nowMs);
    }

    if (changed || items.length !== stored.length) await save(items);
    const unread = items.filter((entry) => entry.status === "open" && !entry.read).length;
    if (!item) return { items, unread };
    return { item, unread, ...(input.op === "add" ? { created: changed } : {}) };
  });
}
