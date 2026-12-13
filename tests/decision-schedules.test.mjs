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

test("schedule run history persists across restarts, deduplicates retries, and distinguishes delivery from completion", async (t) => {
  const root = await fixture(t);
  let now = Date.parse("2026-12-11T00:00:00Z");
  let changes = 0;
  const store = createScheduleStore(Promise.resolve(root), () => now, { onChange: () => { changes += 1; } });
  const botId = randomUUID();
  const scheduleId = randomUUID();
  await store.rpc({
    op: "create",
    id: scheduleId,
    botId,
    name: "Daily brief",
    prompt: "Summarize updates",
    cadence: { kind: "weekly", weekdays: [5, 5, 6], hour: 0, minute: 5, timeZone: "UTC" },
  }, async () => ({ id: botId }), async () => assert.fail("create should not deliver"));

  const listed = await store.rpc({ op: "list", botId }, async () => ({}), async () => assert.fail("list should not deliver"));
  assert.deepEqual(listed.schedules[0].cadence.weekdays, [5, 6]);

  // Scheduled delivery fails once, then succeeds after restart with the same delivery ID and 2 attempts.
  now = Date.parse("2026-12-11T00:05:00Z");
  await store.tick(async () => { throw new Error("network down"); });
  const pendingRuns = (await createScheduleStore(Promise.resolve(root), () => now).rpc(
    { op: "runs", id: scheduleId, botId },
    async () => ({}),
    async () => assert.fail("runs should not deliver"),
  )).runs;
  assert.equal(pendingRuns.length, 1);
  assert.equal(pendingRuns[0].status, "pending");
  assert.equal(pendingRuns[0].attempts, 1);
  assert.equal(pendingRuns[0].error, "SCHEDULE_DELIVERY_UNCONFIRMED");
  assert.equal(pendingRuns[0].deliveredAt, undefined);
  assert.equal(pendingRuns[0].endedAt, undefined);

  now += 60_000;
  const restarted = createScheduleStore(Promise.resolve(root), () => now);
  await restarted.tick(async () => "agt_bot_1");
  const afterDelivery = (await restarted.rpc(
    { op: "runs", id: scheduleId, botId },
    async () => ({}),
    async () => assert.fail("runs should not deliver"),
  )).runs;
  assert.equal(afterDelivery.length, 1);
  assert.equal(afterDelivery[0].id, pendingRuns[0].id);
  assert.equal(afterDelivery[0].trigger, "scheduled");
  assert.equal(afterDelivery[0].status, "delivered");
  assert.equal(afterDelivery[0].attempts, 2);
  assert.equal(afterDelivery[0].deliveredAt, now);
  assert.equal(afterDelivery[0].agentId, "agt_bot_1");
  // Delivery is never conflated with bot turn completion.
  assert.equal(afterDelivery[0].endedAt, undefined);

  // Manual run now is idempotent on replay with the same messageId.
  const manualId = randomUUID();
  let manualCalls = 0;
  now += 5_000;
  const firstRun = await restarted.rpc(
    { op: "run", id: scheduleId, botId, messageId: manualId },
    async () => ({}),
    async () => { manualCalls += 1; return "agt_bot_2"; },
  );
  const replayRun = await restarted.rpc(
    { op: "run", id: scheduleId, botId, messageId: manualId },
    async () => ({}),
    async () => { manualCalls += 1; return "agt_bot_3"; },
  );
  assert.equal(manualCalls, 1);
  assert.equal(firstRun.run.id, manualId);
  assert.equal(firstRun.run.trigger, "manual");
  assert.equal(firstRun.run.status, "delivered");
  assert.equal(firstRun.run.agentId, "agt_bot_2");
  assert.deepEqual(replayRun.run, firstRun.run);

  // Cross-schedule messageId reuse is rejected.
  const secondScheduleId = randomUUID();
  await restarted.rpc({
    op: "create",
    id: secondScheduleId,
    botId,
    name: "Second",
    prompt: "Check again",
    cadence: { kind: "once", at: now + 60_000, timeZone: "UTC" },
  }, async () => ({}), async () => assert.fail("create should not deliver"));
  await assert.rejects(
    restarted.rpc({ op: "run", id: secondScheduleId, botId, messageId: manualId }, async () => ({}), async () => "agt"),
    /SCHEDULE_MESSAGE_ID_IN_USE/,
  );

  // Exhausting the 24h retry window records a terminal unconfirmed run.
  now += 60_000;
  await restarted.tick(async () => { throw new Error("offline"); });
  now += 24 * 60 * 60 * 1_000;
  await restarted.tick(async () => assert.fail("expired retry must not call send"));
  const secondRuns = (await restarted.rpc(
    { op: "runs", id: secondScheduleId, botId },
    async () => ({}),
    async () => assert.fail("runs should not deliver"),
  )).runs;
  assert.equal(secondRuns.length, 1);
  assert.equal(secondRuns[0].status, "unconfirmed");
  assert.equal(secondRuns[0].error, "SCHEDULE_DELIVERY_UNCONFIRMED");
  assert.equal(secondRuns[0].deliveredAt, undefined);
  assert.equal(secondRuns[0].endedAt, now);

  // Deleting a schedule clears its run history.
  await restarted.rpc({ op: "delete", id: scheduleId, botId }, async () => ({}), async () => ({}));
  await assert.rejects(
    restarted.rpc({ op: "runs", id: scheduleId, botId }, async () => ({}), async () => ({})),
    /SCHEDULE_NOT_FOUND/,
  );
  assert.ok(changes > 0);
});

test("bot-scoped schedule tools enforce authorization, idempotence, and rollover delivery", async (t) => {
  const { createScheduleTools } = await import("../server/schedules.ts");
  const { BOT_ID_METADATA_KEY } = await import("../shared/bots.ts");
  const root = await fixture(t);
  let now = Date.parse("2026-12-11T00:00:00Z");
  const store = createScheduleStore(Promise.resolve(root), () => now);
  const botA = randomUUID();
  const botB = randomUUID();
  const existingBots = new Set([botA, botB]);
  const deliveries = [];
  const tools = Object.fromEntries(createScheduleTools(
    store,
    async (id) => { if (!existingBots.has(id)) throw new Error("BOT_NOT_FOUND"); return { id }; },
    async (_paseo, botId, messageId, text) => {
      deliveries.push({ botId, messageId, text });
      return `agt_${botId.slice(0, 8)}`;
    },
    (error) => (error instanceof Error ? error.message : "OPERATION_FAILED"),
  ).map((tool) => [tool.name, tool]));

  const ctxFor = (botId, extra = {}) => ({
    agent: { id: "agt_1", metadata: botId ? { [BOT_ID_METADATA_KEY]: botId } : {}, background: false, parentAgentId: null, ...extra },
    paseo: {},
    signal: new AbortController().signal,
  });

  // Unauthorized callers (background, subagent, missing metadata, deleted bot) are blocked.
  for (const badCtx of [
    ctxFor(botA, { background: true }),
    ctxFor(botA, { parentAgentId: "agt_parent" }),
    ctxFor(null),
    ctxFor(randomUUID()),
  ]) {
    const res = await tools.bot_schedules_list.execute({}, badCtx);
    assert.equal(res.isError, true);
    assert.equal(res.text, "BOT_NOT_FOUND");
  }

  // Bot A creates a schedule with an explicit idempotency ID.
  const idA = randomUUID();
  const cadence = { kind: "weekly", weekdays: [2, 4, 6], hour: 9, minute: 0, timeZone: "Asia/Seoul" };
  const created = await tools.bot_schedules_create.execute(
    { id: idA, name: "Standup", prompt: "Prepare standup notes", cadence },
    ctxFor(botA),
  );
  assert.equal(created.isError, undefined);
  assert.equal(created.structuredContent.schedule.botId, botA);

  // Bot B cannot see, edit, control, view runs, or collide IDs with Bot A's schedule.
  const listB = await tools.bot_schedules_list.execute({}, ctxFor(botB));
  assert.deepEqual(listB.structuredContent.schedules, []);
  const collideB = await tools.bot_schedules_create.execute(
    { id: idA, name: "Hijack", prompt: "Nope", cadence },
    ctxFor(botB),
  );
  assert.equal(collideB.isError, true);
  assert.equal(collideB.text, "SCHEDULE_ID_IN_USE");
  for (const attempt of [
    tools.bot_schedules_update.execute({ id: idA, name: "X", prompt: "Y", cadence }, ctxFor(botB)),
    tools.bot_schedules_control.execute({ action: "pause", id: idA }, ctxFor(botB)),
    tools.bot_schedules_control.execute({ action: "run", id: idA }, ctxFor(botB)),
    tools.bot_schedules_control.execute({ action: "delete", id: idA }, ctxFor(botB)),
    tools.bot_schedules_runs.execute({ id: idA }, ctxFor(botB)),
  ]) {
    const res = await attempt;
    assert.equal(res.isError, true);
    assert.equal(res.text, "SCHEDULE_NOT_FOUND");
  }

  // Bot A updates, pauses, resumes, runs now (idempotently), and inspects runs.
  const updated = await tools.bot_schedules_update.execute(
    { id: idA, name: "Morning Standup", prompt: "Share priorities", cadence },
    ctxFor(botA),
  );
  assert.equal(updated.isError, undefined);
  assert.equal(updated.structuredContent.schedule.name, "Morning Standup");

  const paused = await tools.bot_schedules_control.execute({ action: "pause", id: idA }, ctxFor(botA));
  assert.equal(paused.structuredContent.schedule.paused, true);
  const resumed = await tools.bot_schedules_control.execute({ action: "resume", id: idA }, ctxFor(botA));
  assert.equal(resumed.structuredContent.schedule.paused, false);

  const msgId = randomUUID();
  const run1 = await tools.bot_schedules_control.execute({ action: "run", id: idA, messageId: msgId }, ctxFor(botA));
  const run2 = await tools.bot_schedules_control.execute({ action: "run", id: idA, messageId: msgId }, ctxFor(botA));
  assert.equal(run1.isError, undefined);
  assert.equal(run2.isError, undefined);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0], { botId: botA, messageId: msgId, text: "Share priorities" });
  assert.match(run1.text, /delivery is confirmed/i);
  assert.match(run1.text, /completion/i);

  const runsA = await tools.bot_schedules_runs.execute({ id: idA, limit: 10 }, ctxFor(botA));
  assert.equal(runsA.structuredContent.runs.length, 1);
  assert.equal(runsA.structuredContent.runs[0].status, "delivered");
  assert.equal(runsA.structuredContent.runs[0].endedAt, undefined);

  const deleted = await tools.bot_schedules_control.execute({ action: "delete", id: idA }, ctxFor(botA));
  assert.equal(deleted.structuredContent.deleted, true);
  const afterDelete = await tools.bot_schedules_list.execute({}, ctxFor(botA));
  assert.deepEqual(afterDelete.structuredContent.schedules, []);
});

test("shared schedule cadence formatting and zoned timestamp helpers round-trip cleanly", async () => {
  const { formatCadence, zonedDateTimeToEpochMs, epochMsToZonedDateTime } = await import("../shared/schedules.ts");
  const kstMs = zonedDateTimeToEpochMs("2026-12-15", "09:30", "Asia/Seoul");
  assert.equal(kstMs, Date.parse("2026-12-15T00:30:00Z"));
  assert.deepEqual(epochMsToZonedDateTime(kstMs, "Asia/Seoul"), { date: "2026-12-15", time: "09:30" });
  assert.equal(zonedDateTimeToEpochMs("2026-02-30", "09:00", "UTC"), undefined);
  // DST spring-forward non-existent local time in America/New_York (2026-03-08 02:30) is rejected.
  assert.equal(zonedDateTimeToEpochMs("2026-03-08", "02:30", "America/New_York"), undefined);
  assert.equal(
    formatCadence({ kind: "weekly", weekdays: [1, 2, 3, 4, 5, 6, 7], hour: 8, minute: 5, timeZone: "Asia/Seoul" }),
    "Daily · 08:05 · Asia/Seoul",
  );
  assert.equal(
    formatCadence({ kind: "weekly", weekdays: [2, 3, 4, 5, 6], hour: 9, minute: 0, timeZone: "UTC" }),
    "Weekdays · 09:00 · UTC",
  );
  assert.equal(
    formatCadence({ kind: "monthly", day: 15, hour: 18, minute: 30, timeZone: "Asia/Seoul" }),
    "Monthly on day 15 · 18:30 · Asia/Seoul",
  );
});

test("createBotService injects schedule tools only into interactive native bot chats and preserves rollover sendToBot", async (t) => {
  const { writeFile } = await import("node:fs/promises");
  const { createBotService } = await import("../index.server.ts");
  const { BOT_ID_METADATA_KEY } = await import("../shared/bots.ts");
  const root = await fixture(t);
  let now = Date.parse("2026-12-11T00:00:00Z");
  const botId = randomUUID();
  const agentId = "agt_native_1";
  await writeFile(join(root, "bots.json"), JSON.stringify([
    { id: botId, name: "Astra", slug: "astra", workspaceId: "wks_1", agentId },
  ]));
  const service = createBotService(Promise.resolve(root), { botsDir: root, now: () => now });
  t.after(() => service.dispose());

  const expectedTools = [
    "bot_schedules_list",
    "bot_schedules_runs",
    "bot_schedules_create",
    "bot_schedules_update",
    "bot_schedules_control",
  ];
  const interactive = await service.handleAgentOpenBefore({
    agentId,
    cwd: root,
    purpose: "interactive",
    background: false,
    metadata: { [BOT_ID_METADATA_KEY]: botId },
    systemPrompt: "",
    tools: [],
  });
  for (const name of expectedTools) {
    assert.ok(interactive.tools.some((tool) => tool.name === name), `missing ${name}`);
  }

  // Background agents and non-bot agents must never receive bot schedule tools.
  const background = await service.handleAgentOpenBefore({
    agentId: "agt_bg",
    cwd: root,
    purpose: "interactive",
    background: true,
    metadata: { [BOT_ID_METADATA_KEY]: botId },
    systemPrompt: "",
    tools: [],
  });
  assert.equal(background?.tools?.some((tool) => tool.name.startsWith("bot_schedules_")) ?? false, false);

  const plainAgent = await service.handleAgentOpenBefore({
    agentId: "agt_plain",
    cwd: root,
    purpose: "interactive",
    background: false,
    metadata: {},
    systemPrompt: "",
    tools: [],
  });
  assert.equal(plainAgent?.tools?.some((tool) => tool.name.startsWith("bot_schedules_")) ?? false, false);

  // End-to-end handleSchedules + subscribeSchedules + rollover.sendToBot.
  let notified = 0;
  const unsubscribe = service.subscribeSchedules(async () => { notified += 1; });
  t.after(unsubscribe);
  const sent = [];
  const fakePaseo = {
    agents: {
      ref(id) {
        return {
          async send(text, opts) {
            sent.push({ id, text, opts });
          },
        };
      },
    },
  };
  const scheduleId = randomUUID();
  const created = await service.handleSchedules({
    op: "create",
    id: scheduleId,
    botId,
    name: "Digest",
    prompt: "Prepare daily digest",
    cadence: { kind: "once", at: now + 60_000, timeZone: "UTC" },
  }, fakePaseo);
  assert.equal(created.error, undefined);
  assert.equal(created.schedule.id, scheduleId);

  const msgId = randomUUID();
  const ran = await service.handleSchedules({ op: "run", id: scheduleId, botId, messageId: msgId }, fakePaseo);
  assert.equal(ran.error, undefined);
  assert.equal(ran.run.status, "delivered");
  assert.equal(ran.run.agentId, agentId);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, agentId);
  assert.equal(sent[0].text, "Prepare daily digest");
  assert.equal(sent[0].opts.messageId, msgId);
  assert.equal(sent[0].opts.activeTurnBehavior, "queue");

  const runs = await service.handleSchedules({ op: "runs", id: scheduleId, botId }, fakePaseo);
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].id, msgId);
  assert.ok(notified >= 2);
});
