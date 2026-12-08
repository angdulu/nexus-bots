import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const TODOS_SCREEN_ID = "todos";
export const TODO_STORE_VERSION = 1;
export const TODO_DONE_RETENTION_DAYS = 30;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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
  discordEventId: z.string().min(1).max(160).nullable().optional(),
});
export type Todo = z.infer<typeof todoSchema>;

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
    z.object({ op: z.literal("done"), id: todoId }),
    z.object({ op: z.literal("undo"), id: todoId }),
    // Completed to-dos only: an open one may still have a live Discord event to clean up.
    z.object({ op: z.literal("delete"), id: todoId }),
    z.object({ op: z.literal("clearDone") }),
    z.object({ op: z.literal("restore"), items: z.array(todoSchema).min(1).max(200) }),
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

export function addDaysKst(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

export function weekendDateKst(nowMs = Date.now()): string {
  const kst = new Date(nowMs + KST_OFFSET_MS);
  const dow = kst.getUTCDay(); // 0 = Sun, 6 = Sat
  const daysUntilSunday = dow === 0 ? 7 : 7 - dow;
  return addDaysKst(kst.toISOString().slice(0, 10), daysUntilSunday);
}

/** Reminders-style "This Weekend": the coming Saturday (next week's on Saturday itself). */
export function thisWeekendDateKst(nowMs = Date.now()): string {
  const today = kstDateString(nowMs);
  const dow = new Date(nowMs + KST_OFFSET_MS).getUTCDay();
  return addDaysKst(today, dow === 6 ? 7 : 6 - dow);
}

/** Reminders-style "Next Week": the coming Monday. */
export function nextWeekDateKst(nowMs = Date.now()): string {
  const today = kstDateString(nowMs);
  const dow = new Date(nowMs + KST_OFFSET_MS).getUTCDay();
  return addDaysKst(today, (8 - dow) % 7 || 7);
}

/** "12/8/26", as in the Reminders date menu. */
export function formatShortDate(due: string): string {
  if (!isValidDateString(due)) return due;
  const [y, m, d] = due.split("-").map(Number);
  return `${m}/${d}/${String(y).slice(2)}`;
}

/** "12/08/2026", the editable form of a date in the custom picker. */
export function formatDateInput(due: string): string {
  if (!isValidDateString(due)) return "";
  return `${due.slice(5, 7)}/${due.slice(8, 10)}/${due.slice(0, 4)}`;
}

/**
 * Parses a typed date into YYYY-MM-DD, or null. Accepts 2026-12-31, 12/31/2026,
 * 12/31/26 and 12/31 (the next 12/31 on or after today, KST).
 */
export function parseDueInput(input: string, nowMs = Date.now()): string | null {
  const text = input.trim();
  if (isValidDateString(text)) return text;
  const match = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?$/.exec(text);
  if (!match) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const month = Number(match[1]);
  const day = Number(match[2]);
  const today = kstDateString(nowMs);
  let year = match[3] ? Number(match[3]) : Number(today.slice(0, 4));
  if (match[3] && match[3].length === 2) year += 2000;
  let result = `${year}-${pad(month)}-${pad(day)}`;
  if (!match[3] && isValidDateString(result) && result < today) result = `${year + 1}-${pad(month)}-${pad(day)}`;
  return isValidDateString(result) ? result : null;
}

/** Six Sunday-first weeks of YYYY-MM-DD strings covering the given month (1-12). */
export function monthGrid(year: number, month: number): string[][] {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const start = addDaysKst(first.toISOString().slice(0, 10), -first.getUTCDay());
  const weeks: string[][] = [];
  for (let w = 0; w < 6; w += 1) {
    weeks.push(Array.from({ length: 7 }, (_, d) => addDaysKst(start, w * 7 + d)));
  }
  return weeks;
}

export function formatDueChip(due: string): string {
  if (!isValidDateString(due)) return due;
  return `${due.slice(5, 7)}/${due.slice(8, 10)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Short, human due label relative to today (KST): "Today", "Tomorrow", "Yesterday", "Fri", "Dec 11", "Jan 3, 2028". */
export function formatDueLabel(due: string, nowMs = Date.now()): string {
  if (!isValidDateString(due)) return due;
  const today = kstDateString(nowMs);
  if (due === today) return "Today";
  if (due === addDaysKst(today, 1)) return "Tomorrow";
  if (due === addDaysKst(today, -1)) return "Yesterday";
  const [y, m, d] = due.split("-").map(Number);
  if (due > today && due <= addDaysKst(today, 6)) return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const base = `${MONTHS[m - 1]} ${d}`;
  return String(y) === today.slice(0, 4) ? base : `${base}, ${y}`;
}

export function countUrgentTodos(todos: readonly Todo[], nowMs = Date.now()): number {
  const today = kstDateString(nowMs);
  let count = 0;
  for (const item of todos) {
    if (!item.doneAt && item.due && item.due <= today) count += 1;
  }
  return count;
}

export type TodoGroupKey = "overdue" | "today" | "tomorrow" | "week" | "later" | "undated";

export const TODO_GROUP_ORDER: readonly TodoGroupKey[] = [
  "overdue",
  "today",
  "tomorrow",
  "week",
  "later",
  "undated",
];

export const TODO_GROUP_LABELS: Record<TodoGroupKey, string> = {
  overdue: "Overdue",
  today: "Today",
  tomorrow: "Tomorrow",
  week: "This week",
  later: "Later",
  undated: "No date",
};

export type TodoGroup = {
  key: TodoGroupKey;
  label: string;
  items: Todo[];
};

export function classifyTodoDue(due: string | null, nowMs = Date.now()): TodoGroupKey {
  if (!due) return "undated";
  const today = kstDateString(nowMs);
  if (due < today) return "overdue";
  if (due === today) return "today";
  const tomorrow = addDaysKst(today, 1);
  if (due === tomorrow) return "tomorrow";
  const weekEnd = addDaysKst(today, 7);
  if (due <= weekEnd) return "week";
  return "later";
}

export function groupTodos(todos: readonly Todo[], nowMs = Date.now()): TodoGroup[] {
  const buckets: Record<TodoGroupKey, Todo[]> = {
    overdue: [],
    today: [],
    tomorrow: [],
    week: [],
    later: [],
    undated: [],
  };
  for (const item of todos) {
    if (item.doneAt) continue;
    buckets[classifyTodoDue(item.due, nowMs)].push(item);
  }
  return TODO_GROUP_ORDER
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({ key, label: TODO_GROUP_LABELS[key], items: buckets[key] }));
}
