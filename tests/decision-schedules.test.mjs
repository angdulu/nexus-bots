import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createDecisionStore } from "../server/decisions.ts";
import { createScheduleStore, nextOccurrence } from "../server/schedules.ts";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "nexus-work-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("approval keeps its original message on retry, resolves the owning bot, and ages out", async (t) => {
  const root = await fixture(t);
  let now = Date.parse("2026-12-11T00:00:00Z");
  const store = createDecisionStore(Promise.resolve(root), () => now);
  const botId = randomUUID();
  const card = await store.change({ op: "post", botId, title: "Review plan", body: "Short note", status: "review" });
  await assert.rejects(store.change({ op: "close", botId: randomUUID(), id: card.id }), /DECISION_NOT_FOUND/);
  const request = { op: "approve", id: card.id, messageId: randomUUID() };
  const attempts = [];
  await assert.rejects(store.respond(request, async (...args) => {
    attempts.push(args);
    throw new Error("connection lost");
  }), /connection lost/);
  await store.change({ op: "update", botId, id: card.id, title: "Reworded plan" });
  const restored = createDecisionStore(Promise.resolve(root), () => now);
  const closed = await restored.respond({ ...request, messageId: randomUUID() }, async (...args) => {
    attempts.push(args);
    return "fixture agent";
  });
  assert.deepEqual(attempts, Array(2).fill([botId, card.id, "approved, go ahead: Review plan"]));
  assert.equal(closed.status, "done");
  now += 86_400_000;
  assert.deepEqual(await restored.list(), []);
});

test("monthly cadence skips months without the selected day, in the schedule's zone", () => {
  const cadence = { kind: "monthly", day: 31, hour: 9, minute: 15, timeZone: "Asia/Kathmandu" };
  assert.equal(nextOccurrence(cadence, Date.parse("2026-01-31T04:00:00Z")), Date.parse("2026-03-31T03:30:00Z"));
});

test("a due schedule keeps its message ID across a restart and finishes once", async (t) => {
  const root = await fixture(t);
  let now = Date.parse("2026-12-11T00:00:00Z");
  const before = createScheduleStore(Promise.resolve(root), () => now);
  const botId = randomUUID();
  const schedule = {
    op: "create", id: randomUUID(), botId, name: "Check in", prompt: "Send a summary",
    cadence: { kind: "once", at: now + 60_000, timeZone: "UTC" },
  };
  const calls = [];
  await before.rpc(schedule, async (id) => assert.equal(id, botId), async () => assert.fail("create delivered"));
  now += 60_000;
  assert.equal(await before.hasDue(), true);
  await before.tick(async (...input) => {
    calls.push(input);
    throw new Error("connection lost");
  });
  const after = createScheduleStore(Promise.resolve(root), () => now);
  assert.equal(await after.hasDue(), false);
  now += 60_000;
  await after.tick(async (...input) => { calls.push(input); });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[1][0], botId);
  assert.equal(calls[1][2], schedule.prompt);
  assert.equal(await after.hasDue(), false);
});

test("choice approval validates current offer and delivers once to its owner", async t => {
  const { decisionsRpc, decisionToolInput } = await import("../shared/decisions.ts");
  const root = Promise.resolve(await fixture(t));
  const store = createDecisionStore(root, Date.now);
  const botId = randomUUID();
  const post = { op: "post", title: "Trip", body: "Pick one", botId, choices: ["Train", "Bus"] };
  assert.throws(() => decisionToolInput.parse({ ...post, choices: ["Bus", " Bus "] }));
  const original = await store.change(decisionToolInput.parse(post));
  const card = await store.change({ op: "update", botId, id: original.id, body: "New times" });
  const request = decisionsRpc.input.parse({ op: "approve", id: card.id, messageId: randomUUID(),
    revision: card.revision, answer: "Train" });
  const sent = [];
  const send = async (...args) => { sent.push(args); return "fixture"; };
  for (const patch of [{ answer: undefined }, { answer: "Boat" }, { revision: original.revision }]) {
    await assert.rejects(store.respond({ ...request, ...patch }, send), /DECISION_CHANGED/);
  }
  await assert.rejects(store.respond(request, async () => { throw Error("offline"); }), /offline/);
  const restored = createDecisionStore(root, Date.now);
  await assert.rejects(restored.respond({ ...request, answer: "Bus" }, send), /DECISION_CHANGED/);
  await Promise.all([request, { ...request, messageId: randomUUID() }].map(r => restored.respond(r, send)));
  assert.deepEqual(sent, [[botId, card.id, "approved, go ahead: Trip\n\nAnswer: Train"]]);
  assert.equal((await restored.list())[0].answer, "Train");
});

test("owner edits invalidate stale actions and archive never delivers or approves", async t => {
  const { decisionsRpc } = await import("../shared/decisions.ts");
  const root = Promise.resolve(await fixture(t));
  const store = createDecisionStore(root, Date.now);
  const botId = randomUUID();
  const card = await store.change({ op: "post", botId, title: "Trip", body: "Pick", status: "review", choices: ["A", "B"] });
  const act = input => store.respond(decisionsRpc.input.parse(input), async () => assert.fail("unexpected delivery"));
  const ref = { id: card.id, revision: card.revision };
  const edit = { ...ref, op: "edit", title: "New trip", body: "Choose" };
  const updated = await act(edit);
  assert.deepEqual(updated.choices, card.choices);
  assert.equal(updated.title, edit.title);
  assert.equal(updated.body, card.body);
  assert.notEqual(updated.revision, card.revision);
  for (const action of [edit, { ...ref, op: "archive" }, { ...ref, op: "approve", answer: "A", messageId: randomUUID() }]) {
    await assert.rejects(act(action), /DECISION_CHANGED/);
  }
  const current = { id: card.id, revision: updated.revision };
  const archived = await act({ ...current, op: "archive" });
  assert.equal(archived.status, "review");
  assert.equal(archived.completedAt, undefined);
  assert.deepEqual(await act({ ...current, op: "archive" }), archived);
  assert.deepEqual(await createDecisionStore(root, Date.now).list(), []);
  await assert.rejects(act({ ...current, op: "approve", answer: "B", messageId: randomUUID() }), /DECISION_ARCHIVED/);
  await assert.rejects(store.change({ op: "update", botId, id: card.id, title: "Again" }), /DECISION_ARCHIVED/);
});

test("custom answers require explicit opt-in on the current offer", async t => {
  const { decisionsRpc, decisionToolInput } = await import("../shared/decisions.ts");
  const store = createDecisionStore(Promise.resolve(await fixture(t)), Date.now);
  const botId = randomUUID();
  const post = decisionToolInput.parse({ op: "post", botId, title: "Trip", body: "How?", choices: ["A", "B"], allowCustomAnswer: true });
  const open = await store.change(post);
  const request = card => decisionsRpc.input.parse({ op: "approve", id: card.id, revision: card.revision, messageId: randomUUID(), answer: " C " });
  const sent = [];
  const send = async (...args) => { sent.push(args); return "ok"; };
  assert.equal((await store.respond(request(open), send)).answer, "C");
  assert.match(sent[0][2], /Answer: C$/);
  const other = await store.change(post);
  const strict = await store.change(decisionToolInput.parse({ op: "update", id: other.id, botId, choices: ["A", "B"] }));
  await assert.rejects(store.respond(request(strict), send), /DECISION_CHANGED/);
  assert.equal(sent.length, 1);
});
