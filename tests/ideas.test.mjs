import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotService } from "../index.server.ts";
import { ideaChanges, ideasRpc } from "../shared/ideas.ts";
import { todosRpc } from "../shared/todos.ts";

const DAY = 86_400_000;
const proposal = { op: "add", key: "weekly", title: "Weekly recap", body: "**Friday**" };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "nexus-ideas-"));
  const todoFile = join(dir, "todos.json");
  const file = join(dir, "ideas.json");
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const connect = () => createBotService(Promise.resolve(dir), { todoFile, now: () => clock });
  let service = connect();
  t.after(async () => {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir, file, todoFile, service,
    now: () => new Date(clock).toISOString(),
    advance(ms) { clock += ms; },
    restart() { service.dispose(); service = connect(); },
    async run(input) {
      return ideasRpc.output.parse(await service.handleIdeas(ideasRpc.input.parse(input)));
    },
    async todos(input = { op: "list" }) {
      return todosRpc.output.parse(await service.handleTodos(todosRpc.input.parse(input)));
    },
  };
}

test("ideas RPC validates limits, preserves Markdown and publishes change hints", () => {
  assert.equal(ideasRpc.name, "ideas");
  assert.equal(ideaChanges.name, "idea-changes");
  assert.deepEqual(ideaChanges.event.parse({ changed: true }), { changed: true });
  const max = { ...proposal, title: "a".repeat(120), body: "b".repeat(20000), key: "c".repeat(200) };
  assert.deepEqual(ideasRpc.input.parse(max), max);
  for (const key of ["title", "body", "key"]) {
    assert.equal(ideasRpc.input.safeParse({ ...max, [key]: max[key] + "!" }).success, false);
  }
  for (const key of ["title", "key"]) {
    assert.equal(ideasRpc.input.safeParse({ ...proposal, [key]: " " }).success, false);
  }
});

test("add and read are idempotent; list is newest first and counts only unread open items", async (t) => {
  const { service, run, advance, now, restart, dir } = await fixture(t);
  let changes = 0;
  const stop = service.subscribeIdeas(async () => { changes++; });
  assert.deepEqual(await run({ op: "list" }), { items: [], unread: 0 });
  const [first, duplicate] = await Promise.all([run(proposal), run({ ...proposal, title: "Different" })]);
  assert.ok(first.item.id);
  const { op, ...fields } = proposal;
  assert.deepEqual(first.item, { ...fields, id: first.item.id, ts: now(), status: "open", read: false });
  assert.equal(first.created, true);
  assert.deepEqual(duplicate, { ...first, created: false });
  assert.equal(changes, 1);
  advance(1000);
  const second = await run({ ...proposal, key: "other" });
  assert.equal(second.unread, 2);
  assert.deepEqual(await run({ op: "list" }), { items: [second.item, first.item], unread: 2 });
  const read = { op: "read", id: second.item.id };
  const marked = await run(read);
  assert.deepEqual(marked, { item: { ...second.item, read: true }, unread: 1 });
  assert.deepEqual(await run(read), marked);
  assert.equal(changes, 3);
  stop();
  const accepted = await run({ op: "accept", id: first.item.id });
  assert.equal(accepted.unread, 0);
  assert.equal(changes, 3);
  restart();
  assert.deepEqual(await run({ op: "list" }), { items: [marked.item, accepted.item], unread: 0 });
  assert.deepEqual(await readdir(dir), ["ideas.json"]);
});

for (const [op, status] of [["accept", "accepted"], ["dismiss", "dismissed"], ["promote", "promoted"]]) {
  test(`${op} timestamps once, deduplicates by key and rejects conflicting transitions`, async (t) => {
    const { service, run, now, advance, restart } = await fixture(t);
    let changes = 0;
    service.subscribeIdeas(async () => { changes++; });
    const { item: { id } } = await run(proposal);
    advance(DAY);
    const response = await run({ op, id });
    assert.equal(response.item.status, status);
    assert.equal(response.item.answeredAt, now());
    assert.equal(Boolean(response.item.todoId), op === "promote");
    assert.equal(response.unread, 0);
    advance(DAY);
    assert.deepEqual(await run({ op, id }), response);
    assert.deepEqual(await run(proposal), { ...response, created: false });
    for (const other of ["accept", "dismiss", "promote", "restore"]) {
      if (other === op || (op === "dismiss" && other === "restore")) continue;
      assert.deepEqual(await run({ op: other, id }), { error: "IDEA_INVALID_TRANSITION" });
    }
    assert.equal(changes, 2);
    restart();
    assert.deepEqual(await run({ op, id }), response);
    assert.deepEqual(await run({ op: "list" }), { items: [response.item], unread: 0 });
  });
}

test("restore undoes dismissal, removes the answer timestamp and allows an answer again", async (t) => {
  const { run, service } = await fixture(t);
  let changes = 0;
  service.subscribeIdeas(async () => { changes++; });
  const { item: { id } } = await run(proposal);
  await run({ op: "read", id });
  await run({ op: "dismiss", id });
  const restored = await run({ op: "restore", id });
  assert.equal(restored.item.status, "open");
  assert.equal(restored.item.read, true);
  assert.equal("answeredAt" in restored.item, false);
  assert.deepEqual(await run({ op: "restore", id }), restored);
  assert.equal(changes, 4);
  assert.equal((await run({ op: "accept", id })).item.status, "accepted");
  assert.equal(changes, 5);
});

test("all operations on missing IDs return IDEA_NOT_FOUND without changes", async (t) => {
  const { run, service } = await fixture(t);
  let changes = 0;
  service.subscribeIdeas(async () => { changes++; });
  for (const op of ["read", "accept", "dismiss", "restore", "promote"]) {
    assert.deepEqual(await run({ op, id: "absent" }), { error: "IDEA_NOT_FOUND" });
  }
  assert.equal(changes, 0);
});

test("concurrent promotion creates one bounded undated to-do and notifies each store once", async (t) => {
  const { service, run, todos, restart } = await fixture(t);
  const title = "a".repeat(120);
  const body = "*".repeat(20000);
  const { item: { id } } = await run({ ...proposal, title, body });
  let ideaEvents = 0;
  let todoEvents = 0;
  service.subscribeIdeas(async () => { ideaEvents++; });
  service.subscribeTodos(async () => { todoEvents++; });
  const promote = { op: "promote", id };
  const results = await Promise.all(Array.from({ length: 10 }, () => run(promote)));
  for (const result of results) assert.deepEqual(result, results[0]);
  assert.equal(ideaEvents, 1);
  assert.equal(todoEvents, 1);
  restart();
  assert.deepEqual(await run(promote), results[0]);
  const list = (await todos()).todos;
  assert.equal(list.length, 1);
  assert.equal(list[0].id, results[0].item.todoId);
  assert.equal(list[0].title, title.slice(0, 100));
  assert.equal(list[0].note, body.slice(0, 1000));
  assert.equal(list[0].due, null);
  const completed = await todos({ op: "done", id: list[0].id });
  assert.ok(completed.todo.doneAt);
  assert.deepEqual(await run(promote), results[0]);
  assert.equal((await todos()).todos.length, 0);
  assert.equal((await todos()).trash.length, 1);
});

test("a retry after the to-do committed but the idea write failed reuses the original to-do", async (t) => {
  const { run, file, todos, restart, service } = await fixture(t);
  const { item } = await run(proposal);
  let events = 0;
  service.subscribeIdeas(async () => { events++; });
  await mkdir(`${file}.tmp`);
  const promote = { op: "promote", id: item.id };
  assert.deepEqual(await run(promote), { error: "OPERATION_FAILED" });
  assert.equal(events, 0);
  const before = (await todos()).todos;
  assert.equal(before.length, 1);
  await rm(`${file}.tmp`, { recursive: true });
  restart();
  assert.equal((await run(promote)).item.todoId, before[0].id);
  assert.deepEqual((await todos()).todos, before);
});

test("promotion never splits an emoji at either to-do length limit", async (t) => {
  const { run, todos } = await fixture(t);
  const title = "a".repeat(99);
  const body = "b".repeat(999);
  const { item } = await run({ ...proposal, title: title + "🌙", body: body + "🌙" });
  await run({ op: "promote", id: item.id });
  const [todo] = (await todos()).todos;
  assert.equal(todo.title, title);
  assert.equal(todo.note, body);
});

test("to-do failure leaves the idea open, notifies neither store and permits retry", async (t) => {
  const { service, run, todoFile } = await fixture(t);
  const { item } = await run(proposal);
  await writeFile(todoFile, "broken");
  let changes = 0;
  service.subscribeIdeas(async () => { changes++; });
  service.subscribeTodos(async () => { changes++; });
  const promote = { op: "promote", id: item.id };
  assert.deepEqual(await run(promote), { error: "INVALID_TODO_STORE" });
  assert.deepEqual(await run({ op: "list" }), { items: [item], unread: 1 });
  assert.equal(changes, 0);
  await rm(todoFile);
  assert.equal((await run(promote)).item.status, "promoted");
  assert.equal(changes, 2);
});

test("keep open ideas forever and clean up 180 days after answering, not after creation", async (t) => {
  const { run, advance, file, restart } = await fixture(t);
  const { item: open } = await run(proposal);
  const ops = ["accept", "dismiss", "promote"];
  for (const key of ops) await run({ ...proposal, key });
  advance(365 * DAY);
  const { items } = await run({ op: "list" });
  assert.equal(items.length, 4);
  for (const { key, id } of items) if (key !== open.key) await run({ op: key, id });
  advance(180 * DAY - 1);
  assert.equal((await run({ op: "list" })).items.length, 4);
  advance(2);
  assert.deepEqual(await run({ op: "list" }), { items: [open], unread: 1 });
  restart();
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), [open]);
});

test("quarantine a corrupt ideas file intact and recover on the next add", async (t) => {
  const { run, dir, file, restart } = await fixture(t);
  await writeFile(file, "{broken");
  assert.deepEqual(await run({ op: "list" }), { items: [], unread: 0 });
  const [backup] = await readdir(dir);
  assert.match(backup, /^ideas\.json\.corrupt-/);
  assert.equal(await readFile(join(dir, backup), "utf8"), "{broken");
  const { item } = await run(proposal);
  restart();
  assert.deepEqual(await run({ op: "list" }), { items: [item], unread: 1 });
});
