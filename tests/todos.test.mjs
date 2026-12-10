import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotService } from "../index.server.ts";
import { createTodoStore } from "../server/todos.ts";
import {
  countUrgentTodos,
  formatDueChip,
  groupTodos,
  isValidDateString,
  formatDateInput,
  formatShortDate,
  monthGrid,
  nextWeekDateKst,
  parseDueInput,
  thisWeekendDateKst,
  todosRpc,
  weekendDateKst,
} from "../shared/todos.ts";

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function findDeadPid() {
  for (let pid = 999999; pid > 50000; pid -= 137) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return pid;
    }
  }
  return 999999;
}

test("missing to-do file returns empty list without creating file or directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-missing-"));
  const nestedDir = join(dir, "does-not-exist");
  const file = join(nestedDir, "todos.json");
  try {
    const store = createTodoStore(file);
    const out = await store.list();
    assert.deepEqual(out, { todos: [], trash: [], done: [], urgentCount: 0 });
    assert.equal(await exists(nestedDir), false);
    assert.equal(await exists(file), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unknown future version is refused as read-only error and never overwritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-v2-"));
  const file = join(dir, "todos.json");
  const raw = JSON.stringify({ version: 2, todos: [{ id: "abc123", title: "future item" }] }, null, 2) + "\n";
  await writeFile(file, raw, "utf8");
  const service = createBotService(Promise.resolve(dir), { todoFile: file });
  try {
    assert.deepEqual(await service.handleTodos({ op: "list" }), { error: "UNSUPPORTED_TODO_VERSION" });
    assert.deepEqual(await service.handleTodos({ op: "add", title: "new" }), { error: "UNSUPPORTED_TODO_VERSION" });
    assert.deepEqual(await service.handleTodos({ op: "done", id: "abc123" }), { error: "UNSUPPORTED_TODO_VERSION" });
    assert.deepEqual(await service.handleTodos({ op: "undo", id: "abc123" }), { error: "UNSUPPORTED_TODO_VERSION" });
    assert.deepEqual(await service.handleTodos({ op: "update", id: "abc123", title: "x" }), { error: "UNSUPPORTED_TODO_VERSION" });
    assert.equal(await readFile(file, "utf8"), raw);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("round-trips CLI-format todos.json, sorts open items, preserves discordEventId, and backs up legacy completions before starting retention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-cli-"));
  const file = join(dir, "todos.json");
  // 2026-12-08 10:00 KST
  let nowMs = Date.parse("2026-12-08T01:00:00.000Z");
  const cliDoc = {
    version: 1,
    todos: [
      {
        id: "zzz999",
        title: "Undated task",
        due: null,
        note: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        doneAt: null,
        discordEventId: null,
      },
      {
        id: "a3f9k2",
        title: "UC signup",
        due: "2026-12-08",
        note: "Use personal email",
        createdAt: "2026-11-24T19:00:00.000Z",
        doneAt: null,
        discordEventId: "1234567890123456789",
      },
      {
        id: "ovd001",
        title: "Overdue item",
        due: "2026-12-05",
        note: null,
        createdAt: "2026-12-02T00:00:00.000Z",
        doneAt: null,
        discordEventId: null,
      },
      {
        id: "old001",
        title: "Expired done",
        due: "2026-10-01",
        note: null,
        createdAt: "2026-09-25T00:00:00.000Z",
        doneAt: "2026-10-20T00:00:00.000Z",
        discordEventId: null,
      },
      {
        id: "rec001",
        title: "Recent done",
        due: "2026-12-01",
        note: null,
        createdAt: "2026-11-28T00:00:00.000Z",
        doneAt: "2026-12-02T00:00:00.000Z",
        discordEventId: null,
      },
    ],
  };
  await writeFile(file, JSON.stringify(cliDoc, null, 2) + "\n", "utf8");

  try {
    const store = createTodoStore(file, { now: () => nowMs });
    const migration = await store.migrateLegacyDone();
    assert.equal(migration.migrated, 2);
    assert.deepEqual(JSON.parse(await readFile(migration.backup, "utf8")), cliDoc);
    assert.deepEqual(await store.migrateLegacyDone(), { migrated: 0, backup: null });
    const initial = await store.list();
    assert.deepEqual(initial.todos.map((t) => t.id), ["ovd001", "a3f9k2", "zzz999"]);
    assert.equal(initial.urgentCount, 2); // ovd001 (overdue) + a3f9k2 (today)
    assert.equal(initial.done.length, 2);

    assert.ok(initial.trash.every((item) => item.trashedAt === new Date(nowMs).toISOString()));
    // Retention uses the new Trash date, even for very old completed entries.
    const doneRes = await store.done("a3f9k2");
    assert.equal(doneRes.todo.discordEventId, "1234567890123456789");
    assert.equal(doneRes.todo.doneAt, new Date(nowMs).toISOString());
    assert.equal(doneRes.urgentCount, 1);

    const disk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(disk.version, 1);
    assert.equal(disk.todos.some((t) => t.id === "old001"), true);
    assert.equal(disk.todos.some((t) => t.id === "rec001"), true);
    const saved = disk.todos.find((t) => t.id === "a3f9k2");
    assert.equal(saved.discordEventId, "1234567890123456789");
    assert.equal(saved.doneAt, new Date(nowMs).toISOString());
    assert.equal(saved.trashedAt, saved.doneAt);
    nowMs += 31 * 24 * 60 * 60 * 1000;
    assert.deepEqual((await store.list()).trash, []);
    await assert.rejects(store.restoreFromTrash("old001"), /TODO_NOT_FOUND/);
    await store.add({ title: "After retention" });
    assert.equal(JSON.parse(await readFile(file, "utf8")).todos.some((t) => t.id === "old001"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("todos RPC supports add, update, done, undo, Zod validation, and change subscription", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-rpc-"));
  const file = join(dir, "todos.json");
  let clock = Date.parse("2026-12-08T01:00:00.000Z"); // 2026-12-08 KST
  const service = createBotService(Promise.resolve(dir), {
    todoFile: file,
    now: () => clock,
    todoWatchPollMs: 5000,
  });
  try {
    let changes = 0;
    const unsubscribe = service.subscribeTodos(async () => { changes += 1; });

    const added = todosRpc.output.parse(await service.handleTodos(
      todosRpc.input.parse({ op: "add", title: "  Write essay  ", due: "2026-12-08", note: "  draft 1  " }),
    ));
    assert.match(added.todo.id, /^[0-9a-z]{6}$/);
    assert.equal(added.todo.title, "Write essay");
    assert.equal(added.todo.due, "2026-12-08");
    assert.equal(added.todo.note, "draft 1");
    assert.equal(added.todo.doneAt, null);
    assert.equal(added.urgentCount, 1);
    assert.equal(changes, 1);

    const updated = todosRpc.output.parse(await service.handleTodos(
      todosRpc.input.parse({ op: "update", id: added.todo.id, title: "Polish essay", due: "2026-12-11", note: null }),
    ));
    assert.equal(updated.todo.title, "Polish essay");
    assert.equal(updated.todo.due, "2026-12-11");
    assert.equal(updated.todo.note, null);
    assert.equal(updated.urgentCount, 0);
    assert.equal(changes, 2);

    clock += 60_000;
    const completed = todosRpc.output.parse(await service.handleTodos(
      todosRpc.input.parse({ op: "done", id: added.todo.id }),
    ));
    assert.ok(completed.todo.doneAt);
    assert.equal(changes, 3);

    const listedAfterDone = todosRpc.output.parse(await service.handleTodos(todosRpc.input.parse({ op: "list" })));
    assert.equal(listedAfterDone.todos.length, 0);
    assert.equal(listedAfterDone.done.length, 1);
    assert.equal(listedAfterDone.done[0].id, added.todo.id);

    const undone = todosRpc.output.parse(await service.handleTodos(
      todosRpc.input.parse({ op: "undo", id: added.todo.id }),
    ));
    assert.equal(undone.todo.doneAt, null);
    assert.equal(changes, 4);

    // Undoing an already-open item is idempotent (no duplicate change event).
    const undoneAgain = todosRpc.output.parse(await service.handleTodos(
      todosRpc.input.parse({ op: "undo", id: added.todo.id }),
    ));
    assert.equal(undoneAgain.todo.doneAt, null);
    assert.equal(changes, 4);

    assert.deepEqual(await service.handleTodos({ op: "done", id: "nope99" }), { error: "TODO_NOT_FOUND" });
    unsubscribe();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("lock interop: live external lock blocks until released, stale locks (mtime & dead PID) are recovered", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-lock-"));
  const file = join(dir, "todos.json");
  const lock = `${file}.lock`;
  try {
    // 1. Live lock held by another process (using current live PID) blocks add() until released.
    await mkdir(dir, { recursive: true });
    await writeFile(lock, `${process.pid}\n`, { mode: 0o600 });

    const store = createTodoStore(file, { lock: { staleMs: 5000, retryMs: 15, timeoutMs: 2000 } });
    let finished = false;
    const pendingAdd = store.add({ title: "Waited for lock" }).then((res) => {
      finished = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 70));
    assert.equal(finished, false, "add() must wait while a live process holds the lock");

    // External process releases the lock.
    await rm(lock);
    const res1 = await pendingAdd;
    assert.equal(res1.todo.title, "Waited for lock");
    assert.equal(await exists(lock), false, "lock file must not remain after write");

    // 2. Stale lock by mtime (> staleMs) is recovered even if PID is alive.
    await writeFile(lock, `${process.pid}\n`, { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    await utimes(lock, oldTime, oldTime);

    const res2 = await store.add({ title: "Recovered mtime stale" });
    assert.equal(res2.todo.title, "Recovered mtime stale");
    assert.equal(await exists(lock), false);

    // 3. Stale lock by dead PID (ESRCH) is recovered immediately even with fresh mtime.
    const deadPid = findDeadPid();
    await writeFile(lock, `${deadPid}\n`, { mode: 0o600 });
    const res3 = await store.add({ title: "Recovered dead PID" });
    assert.equal(res3.todo.title, "Recovered dead PID");
    assert.equal(await exists(lock), false);

    const listed = await store.list();
    assert.equal(listed.todos.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("watcher emits todo-changes when an external process edits todos.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-watch-"));
  const file = join(dir, "todos.json");
  await writeFile(file, JSON.stringify({ version: 1, todos: [] }, null, 2) + "\n", "utf8");
  const service = createBotService(Promise.resolve(dir), {
    todoFile: file,
    todoWatchPollMs: 40,
  });
  try {
    let notified = 0;
    const unsub = service.subscribeTodos(async () => { notified += 1; });
    await new Promise((r) => setTimeout(r, 70));

    // Simulate CLI writing a new todo externally.
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        todos: [{
          id: "cli001",
          title: "From CLI",
          due: "2026-12-09",
          note: null,
          createdAt: "2026-12-08T00:00:00.000Z",
          doneAt: null,
          discordEventId: null,
        }],
      }, null, 2) + "\n",
      "utf8",
    );

    await new Promise((r) => setTimeout(r, 250));
    assert.ok(notified >= 1, "external edit should trigger todo-changes notification");
    unsub();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("KST grouping, due chips, weekend helper, and date validation", () => {
  // 2026-12-08 is Tuesday in KST (2026-12-07T19:00:00Z = 2026-12-08 04:00 KST)
  const nowMs = Date.parse("2026-12-07T19:00:00.000Z");
  const sample = [
    { id: "1", title: "Overdue", due: "2026-12-07", note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
    { id: "2", title: "Today", due: "2026-12-08", note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
    { id: "3", title: "Tomorrow", due: "2026-12-09", note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
    { id: "4", title: "This week", due: "2026-12-15", note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
    { id: "5", title: "Later", due: "2026-12-20", note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
    { id: "6", title: "Undated", due: null, note: null, createdAt: "2026-12-01T00:00:00Z", doneAt: null },
  ];

  const groups = groupTodos(sample, nowMs);
  assert.deepEqual(
    groups.map((g) => [g.key, g.label, g.items.map((i) => i.id)]),
    [
      ["overdue", "Overdue", ["1"]],
      ["today", "Today", ["2"]],
      ["tomorrow", "Tomorrow", ["3"]],
      ["week", "This week", ["4"]],
      ["later", "Later", ["5"]],
      ["undated", "No date", ["6"]],
    ],
  );
  assert.equal(countUrgentTodos(sample, nowMs), 2);
  assert.equal(formatDueChip("2026-12-11"), "12/11");
  assert.equal(weekendDateKst(nowMs), "2026-12-13"); // Sunday of that week
  assert.equal(isValidDateString("2026-12-11"), true);
  assert.equal(isValidDateString("2026-02-30"), false);
  assert.equal(isValidDateString("12/11"), false);
});

test("date menu presets, custom input parsing, and month grid", () => {
  const tue = Date.parse("2026-12-07T19:00:00.000Z"); // Tue 2026-12-08 KST
  const sat = Date.parse("2026-12-11T19:00:00.000Z"); // Sat 2026-12-12 KST
  const sun = Date.parse("2026-12-12T19:00:00.000Z"); // Sun 2026-12-13 KST
  const mon = Date.parse("2026-12-13T19:00:00.000Z"); // Mon 2026-12-14 KST
  assert.equal(thisWeekendDateKst(tue), "2026-12-12");
  assert.equal(thisWeekendDateKst(sat), "2026-12-19");
  assert.equal(thisWeekendDateKst(sun), "2026-12-19");
  assert.equal(nextWeekDateKst(tue), "2026-12-14");
  assert.equal(nextWeekDateKst(sun), "2026-12-14");
  assert.equal(nextWeekDateKst(mon), "2026-12-21");
  assert.equal(formatShortDate("2026-12-08"), "12/8/26");
  assert.equal(formatDateInput("2026-12-08"), "12/08/2026");

  assert.equal(parseDueInput("2026-12-31", tue), "2026-12-31");
  assert.equal(parseDueInput("12/31/2026", tue), "2026-12-31");
  assert.equal(parseDueInput("1/5/27", tue), "2027-01-05");
  assert.equal(parseDueInput("12/20", tue), "2026-12-20");
  assert.equal(parseDueInput("1/5", tue), "2027-01-05"); // past this year -> next year
  assert.equal(parseDueInput("2/30/2027", tue), null);
  assert.equal(parseDueInput("tomorrow", tue), null);

  const grid = monthGrid(2026, 12);
  assert.equal(grid.length, 6);
  assert.equal(grid[0][0], "2026-11-29");
  assert.equal(grid[0][2], "2026-12-01");
  assert.equal(grid[5][6], "2027-01-09");
});

test("delete removes one completed entry and clearDone removes all of them, keeping the CLI format", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-delete-"));
  const file = join(dir, "todos.json");
  const clock = Date.parse("2026-12-08T01:00:00.000Z");
  const cliFile = {
    version: 1,
    todos: [
      { id: "open01", title: "Still open", due: "2026-12-10", note: null, createdAt: "2026-12-01T00:00:00.000Z", doneAt: null, discordEventId: "evt-open" },
      { id: "done01", title: "Finished A", due: null, note: "n", createdAt: "2026-12-01T00:00:00.000Z", doneAt: "2026-12-07T00:00:00.000Z", discordEventId: null, extraField: "kept" },
      { id: "done02", title: "Finished B", due: null, note: null, createdAt: "2026-12-02T00:00:00.000Z", doneAt: "2026-12-07T01:00:00.000Z", discordEventId: "evt-done" },
      { id: "done03", title: "Finished C", due: null, note: null, createdAt: "2026-12-03T00:00:00.000Z", doneAt: "2026-12-07T02:00:00.000Z", discordEventId: null },
    ],
  };
  await writeFile(file, JSON.stringify(cliFile, null, 2) + "\n");
  const service = createBotService(Promise.resolve(dir), { todoFile: file, now: () => clock, todoWatchPollMs: 5000 });
  try {
    let changes = 0;
    const unsubscribe = service.subscribeTodos(async () => { changes += 1; });
    const run = async (input) => todosRpc.output.parse(await service.handleTodos(todosRpc.input.parse(input)));

    // Open to-dos are refused; unknown ids are reported.
    assert.deepEqual(await service.handleTodos({ op: "delete", id: "open01" }), { error: "TODO_NOT_DONE" });
    assert.deepEqual(await service.handleTodos({ op: "delete", id: "nope99" }), { error: "TODO_NOT_FOUND" });
    assert.equal(changes, 0);

    const deleted = await run({ op: "delete", id: "done02" });
    assert.equal(deleted.removed, 1);
    assert.equal(changes, 1);
    let onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(onDisk.version, 1);
    assert.deepEqual(onDisk.todos.map((item) => item.id), ["open01", "done01", "done03"]);
    assert.equal(onDisk.todos[1].extraField, "kept", "other entries are written back untouched");
    assert.equal(await exists(`${file}.lock`), false);

    const cleared = await run({ op: "clearDone" });
    assert.equal(cleared.removed, 2);
    assert.equal(changes, 2);
    onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(onDisk.todos, [cliFile.todos[0]], "the open entry survives byte-for-byte");

    // Nothing left to clear: no write, no event.
    assert.equal((await run({ op: "clearDone" })).removed, 0);
    assert.equal(changes, 2);

    const listed = await run({ op: "list" });
    assert.deepEqual(listed.done, []);
    assert.deepEqual(listed.todos.map((item) => item.id), ["open01"]);

    const trashed = await run({ op: "trash", id: "open01" });
    assert.equal(trashed.todo.doneAt, null);
    assert.equal(trashed.todo.trashedAt, new Date(clock).toISOString());
    await run({ op: "trash", id: "open01" });
    assert.equal(changes, 3, "retrying soft delete leaves the item in Trash");
    const trashList = await run({ op: "list" });
    assert.deepEqual(trashList.done, []);
    assert.deepEqual(trashList.trash.map((item) => item.id), ["open01"]);
    assert.equal((await run({ op: "clearDone" })).removed, 0);
    assert.equal((await run({ op: "restore", id: "open01" })).todo.trashedAt, null);
    assert.equal((await run({ op: "purge", id: "open01" })).removed, 0);
    await run({ op: "trash", id: "open01" });
    assert.equal((await run({ op: "purge", id: "open01" })).removed, 1);
    const added = await run({ op: "add", title: "Temporary" });
    await run({ op: "done", id: added.todo.id });
    assert.equal((await run({ op: "emptyTrash" })).removed, 1);
    assert.deepEqual((await run({ op: "list" })).trash, []);
    unsubscribe();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});


test("restore re-inserts deleted completed todos under lock, skips duplicates, and notifies only on change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-todo-restore-"));
  const file = join(dir, "todos.json");
  const clock = Date.parse("2026-12-08T02:00:00.000Z");
  const initial = {
    version: 1,
    todos: [
      { id: "open01", title: "Open task", due: null, note: null, createdAt: "2026-12-01T00:00:00.000Z", doneAt: null, discordEventId: null },
      { id: "done01", title: "Done A", due: "2026-12-09", note: "memo", createdAt: "2026-12-02T00:00:00.000Z", doneAt: "2026-12-07T00:00:00.000Z", discordEventId: null },
      { id: "done02", title: "Done B", due: null, note: null, createdAt: "2026-12-03T00:00:00.000Z", doneAt: "2026-12-07T01:00:00.000Z", discordEventId: null },
    ],
  };
  await writeFile(file, JSON.stringify(initial, null, 2) + "\n");
  const service = createBotService(Promise.resolve(dir), { todoFile: file, now: () => clock, todoWatchPollMs: 5000 });
  try {
    let changes = 0;
    const unsubscribe = service.subscribeTodos(async () => { changes += 1; });
    const run = async (input) => todosRpc.output.parse(await service.handleTodos(todosRpc.input.parse(input)));

    const before = await run({ op: "list" });
    await run({ op: "clearDone" });
    assert.equal(changes, 1);

    // Restore both deleted completed items.
    const restored = await run({ op: "restore", items: before.done });
    assert.equal(restored.restored, 2);
    assert.equal(changes, 2);

    const after = await run({ op: "list" });
    assert.deepEqual(after.done.map((item) => item.id), ["done02", "done01"]);

    // Restoring already-present ids is a no-op with no extra event.
    const dup = await run({ op: "restore", items: before.done });
    assert.equal(dup.restored, 0);
    assert.equal(changes, 2);

    unsubscribe();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
