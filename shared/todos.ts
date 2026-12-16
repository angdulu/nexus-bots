import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const TODO_STORE_VERSION = 1;
/** Same auto-purge rule as the Briefings Trash (INBOX_TRASH_RETENTION_DAYS; a test keeps them equal). */
export const TODO_TRASH_RETENTION_DAYS = 30;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function isValidDateString(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const todoId = z.string().trim().min(1).max(160);
const titleSchema = z.string().trim().min(1).max(100);
const dueDateSchema = z.string().trim().refine(isValidDateString, "due must be YYYY-MM-DD");
const noteSchema = z.string().max(1000);

export const todoSchema = z.object({
  id: todoId,
  title: titleSchema,
  due: dueDateSchema.nullable(),
  note: noteSchema.nullable(),
  createdAt: z.string().min(1).max(64),
  doneAt: z.string().min(1).max(64).nullable(),
  /** Set while the to-do is in Trash (deleted, or completed: then doneAt is set too). */
  trashedAt: z.string().min(1).max(64).nullable().optional(),
  discordEventId: z.string().min(1).max(160).nullable().optional(),
});
export type Todo = z.infer<typeof todoSchema>;

/** In Trash: deleted or completed. A legacy completed record (doneAt only) counts as trashed. */
export function isTodoTrashed(item: Pick<Todo, "doneAt" | "trashedAt">): boolean {
  return Boolean(item.trashedAt) || Boolean(item.doneAt);
}

export function sortOpenTodos<T extends Todo>(todos: readonly T[]): T[] {
  return [...todos].sort((a, b) =>
    (a.due || "9999").localeCompare(b.due || "9999")
    || String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
    || String(a.id || "").localeCompare(String(b.id || "")),
  );
}

/** Newest trashed first. */
export function sortTrashedTodos<T extends Todo>(todos: readonly T[]): T[] {
  return [...todos].sort((a, b) =>
    String(b.trashedAt || b.doneAt || "").localeCompare(String(a.trashedAt || a.doneAt || ""))
    || String(a.id || "").localeCompare(String(b.id || "")),
  );
}

export const todosRpc = defineRpc({
  name: "todos",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({
      op: z.literal("add"),
      title: titleSchema,
      due: dueDateSchema.nullable().optional(),
      note: noteSchema.nullable().optional(),
    }),
    // Completes the to-do and moves it to Trash.
    z.object({ op: z.literal("done"), id: todoId }),
    // Legacy alias of restore { id }.
    z.object({ op: z.literal("undo"), id: todoId }),
    // Moves an open to-do to Trash. Repeating the request is safe.
    z.object({ op: z.literal("trash"), id: todoId }),
    // Legacy permanent delete, limited to completed to-dos.
    z.object({ op: z.literal("delete"), id: todoId }),
    // Permanently deletes one item in Trash; open to-dos are left alone.
    z.object({ op: z.literal("purge"), id: todoId }),
    z.object({ op: z.literal("emptyTrash") }),
    // Legacy bulk delete, limited to completed to-dos.
    z.object({ op: z.literal("clearDone") }),
    // { id }: puts a trashed to-do back on the list. { items }: legacy re-insert of
    // permanently deleted records (they come back into Trash).
    z.object({
      op: z.literal("restore"),
      id: todoId.optional(),
      items: z.array(todoSchema).min(1).max(200).optional(),
    }).refine((value) => Boolean(value.id) !== Boolean(value.items), "restore needs id or items"),
    z.object({
      op: z.literal("update"),
      id: todoId,
      title: titleSchema.optional(),
      due: dueDateSchema.nullable().optional(),
      note: noteSchema.nullable().optional(),
    }),
  ]),
  output: z.object({
    todos: z.array(todoSchema).optional(),
    trash: z.array(todoSchema).optional(),
    /** @deprecated Completed entries only, for older clients. */
    done: z.array(todoSchema).optional(),
    todo: todoSchema.optional(),
    urgentCount: z.number().int().min(0).optional(),
    removed: z.number().int().min(0).optional(),
    restored: z.number().int().min(0).optional(),
    error: z.string().optional(),
  }),
});

export const todoChanges = defineSubscription({
  name: "todo-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

export function kstDateString(nowMs = Date.now()): string {
  return new Date(nowMs + KST_OFFSET_MS).toISOString().slice(0, 10);
}

export function countUrgentTodos(todos: readonly Todo[], nowMs = Date.now()): number {
  const today = kstDateString(nowMs);
  let count = 0;
  for (const item of todos) {
    if (!isTodoTrashed(item) && item.due && item.due <= today) count += 1;
  }
  return count;
}
