import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotService } from "../index.server.ts";
import { createInboxStore } from "../server/inbox.ts";
import {
  briefingsRpc,
  formatBriefingTimeKst,
  INBOX_MAX_AGE_DAYS,
  INBOX_MAX_ITEMS,
  INBOX_TRASH_RETENTION_DAYS,
  withBriefingRestored,
  withBriefingTrashed,
  withBriefingUnread,
  withEmptyTrash,
  withoutBriefing,
  withoutTrashedBriefing,
} from "../shared/briefings.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

test("inbox store appends atomically, caps at 200 newest items, and prunes items older than 60 days", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-inbox-"));
  try {
    let clock = Date.parse("2026-10-01T00:00:00.000Z");
    const store = createInboxStore(dir, { now: () => clock });

    const oldItem = await store.append({ title: "old briefing", body: "aged out", channel: " #Claude " });
    assert.equal(oldItem.channel, "claude");
    assert.equal(oldItem.read, false);
    assert.equal(oldItem.author, undefined);
    const authored = await store.append({ title: "Flights", body: "Found three", author: " Opus " });
    assert.equal(authored.author, "opus");
    assert.equal((await createInboxStore(dir, { now: () => clock }).list()).items
      .find((item) => item.id === authored.id).author, "opus");

    // Advance 61 days so oldItem is older than INBOX_MAX_AGE_DAYS (60 days).
    clock += (INBOX_MAX_AGE_DAYS + 1) * DAY_MS;

    // list() drops expired items immediately.
    const afterExpiry = await store.list();
    assert.equal(afterExpiry.items.length, 0);
    assert.equal(afterExpiry.unread, 0);

    // Append 205 items 1 minute apart; only the newest 200 should survive, newest first.
    for (let i = 1; i <= INBOX_MAX_ITEMS + 5; i += 1) {
      clock += 60_000;
      await store.append({ title: `Briefing ${i}`, body: `Body ${i}` });
    }

    const reloaded = createInboxStore(dir, { now: () => clock });
    const { items, unread } = await reloaded.list();
    assert.equal(items.length, INBOX_MAX_ITEMS);
    assert.equal(unread, INBOX_MAX_ITEMS);
    assert.equal(items[0].title, `Briefing ${INBOX_MAX_ITEMS + 5}`);
    assert.equal(items[INBOX_MAX_ITEMS - 1].title, "Briefing 6");
    assert.equal(items.some((item) => item.id === oldItem.id), false);

    // Atomic write leaves inbox.json with no leftover .tmp file.
    const files = await readdir(dir);
    assert.deepEqual(files, ["inbox.json"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("briefings RPC supports list, read, readAll, and emits briefing-changes only on real mutations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-briefings-rpc-"));
  let clock = Date.parse("2026-12-07T19:00:00.000Z");
  const service = createBotService(Promise.resolve(dir), { now: () => clock });
  try {
    let changeCount = 0;
    const unsubscribe = service.subscribeBriefings(async () => { changeCount += 1; });

    const notifications = { async send() { return { status: "sent", notificationId: "n1" }; } };
    const paseo = {
      workspaces: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
      agents: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
    };

    await service.handleNotify({ title: "First", body: "One" }, paseo, notifications);
    clock += 60_000;
    await service.handleNotify({ title: "Second", body: "Two" }, paseo, notifications);
    clock += 60_000;
    await service.handleNotify({ title: "Third", body: "Three" }, paseo, notifications);
    assert.equal(changeCount, 3);

    const listed = briefingsRpc.output.parse(await service.handleBriefings(briefingsRpc.input.parse({ op: "list" })));
    assert.equal(listed.unread, 3);
    assert.deepEqual(listed.items.map((item) => item.title), ["Third", "Second", "First"]);

    // Mark one item read.
    const secondId = listed.items[1].id;
    const marked = briefingsRpc.output.parse(await service.handleBriefings(briefingsRpc.input.parse({ op: "read", id: secondId })));
    assert.equal(marked.item.read, true);
    assert.equal(marked.unread, 2);
    assert.equal(changeCount, 4);

    // Reading an already-read item is idempotent and does not fire another change event.
    const markedAgain = await service.handleBriefings({ op: "read", id: secondId });
    assert.equal(markedAgain.item.read, true);
    assert.equal(markedAgain.unread, 2);
    assert.equal(changeCount, 4);

    // Unknown id returns readable error.
    assert.deepEqual(await service.handleBriefings({ op: "read", id: "missing-id" }), { error: "BRIEFING_NOT_FOUND" });

    // Mark all read.
    const allRead = briefingsRpc.output.parse(await service.handleBriefings(briefingsRpc.input.parse({ op: "readAll" })));
    assert.deepEqual(allRead, { unread: 0 });
    assert.equal(changeCount, 5);

    const afterAll = await service.handleBriefings({ op: "list" });
    assert.equal(afterAll.unread, 0);
    assert.equal(afterAll.items.every((item) => item.read), true);

    // Calling readAll when already 0 unread emits no extra event.
    assert.deepEqual(await service.handleBriefings({ op: "readAll" }), { unread: 0 });
    assert.equal(changeCount, 5);

    unsubscribe();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatBriefingTimeKst formats ISO timestamps in KST (UTC+9)", () => {
  assert.equal(formatBriefingTimeKst("2026-12-07T19:02:00.000Z"), "12-08 04:02");
  assert.equal(formatBriefingTimeKst("2026-12-07T00:05:00.000Z"), "12-07 09:05");
  assert.equal(formatBriefingTimeKst("not-a-date"), "");
});

test("corrupt inbox.json is renamed to inbox.json.corrupt-<timestamp> and inbox heals itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-inbox-corrupt-"));
  try {
    const clock = Date.parse("2026-12-08T01:02:03.000Z");
    await writeFile(join(dir, "inbox.json"), "{not valid json", "utf8");
    const store = createInboxStore(dir, { now: () => clock });

    const listed = await store.list();
    assert.deepEqual(listed, { items: [], trash: [], unread: 0 });

    const filesAfterRead = await readdir(dir);
    assert.deepEqual(filesAfterRead, [`inbox.json.corrupt-${clock}`]);
    assert.equal(await readFile(join(dir, `inbox.json.corrupt-${clock}`), "utf8"), "{not valid json");

    // Subsequent append writes a fresh healthy inbox.json while keeping the backup.
    const appended = await store.append({ title: "Recovered", body: "Fresh item" });
    const afterAppend = await store.list();
    assert.equal(afterAppend.unread, 1);
    assert.equal(afterAppend.items.length, 1);
    assert.equal(afterAppend.items[0].id, appended.id);
    const filesAfterAppend = (await readdir(dir)).sort();
    assert.deepEqual(filesAfterAppend, ["inbox.json", `inbox.json.corrupt-${clock}`]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("briefings RPC marks items unread and deletes them atomically, notifying only on change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-briefings-unread-"));
  let clock = Date.parse("2026-12-08T09:00:00.000Z");
  const service = createBotService(Promise.resolve(dir), { now: () => clock });
  try {
    let changeCount = 0;
    const unsubscribe = service.subscribeBriefings(async () => { changeCount += 1; });
    const notifications = { async send() { return { status: "sent", notificationId: "n1" }; } };
    const paseo = {
      workspaces: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
      agents: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
    };
    await service.handleNotify({ title: "Older", body: "One" }, paseo, notifications);
    clock += 60_000;
    await service.handleNotify({ title: "Newer", body: "Two", channel: "alerts" }, paseo, notifications);
    const run = async (input) => briefingsRpc.output.parse(await service.handleBriefings(briefingsRpc.input.parse(input)));

    const [newer, older] = (await run({ op: "list" })).items;
    await run({ op: "readAll" });
    const events = changeCount;

    const unread = await run({ op: "unread", id: older.id });
    assert.equal(unread.item.read, false);
    assert.equal(unread.unread, 1);
    assert.equal(changeCount, events + 1);
    // Already unread: no write, no event.
    assert.equal((await run({ op: "unread", id: older.id })).unread, 1);
    assert.equal(changeCount, events + 1);
    assert.deepEqual(await service.handleBriefings({ op: "unread", id: "missing-id" }), { error: "BRIEFING_NOT_FOUND" });

    const deleted = await run({ op: "delete", id: newer.id });
    assert.equal(deleted.unread, 1);
    assert.equal(deleted.item.id, newer.id);
    assert.ok(deleted.item.deletedAt);
    assert.equal(changeCount, events + 2);
    const onDisk = JSON.parse(await readFile(join(dir, "inbox.json"), "utf8"));
    assert.deepEqual(onDisk.map((item) => item.title), ["Older", "Newer"]);
    assert.equal(onDisk[0].read, false);
    assert.ok(onDisk[1].deletedAt);
    assert.equal((await readdir(dir)).includes("inbox.json.tmp"), false);
    // Deleting again while already in Trash is a no-op without an event.
    assert.deepEqual(await run({ op: "delete", id: newer.id }), { unread: 1 });
    assert.equal(changeCount, events + 2);

    // Permanently deleting from Trash removes it from disk.
    assert.deepEqual(await run({ op: "purge", id: newer.id }), { unread: 1 });
    assert.equal(changeCount, events + 3);
    const afterPurge = JSON.parse(await readFile(join(dir, "inbox.json"), "utf8"));
    assert.deepEqual(afterPurge.map((item) => item.title), ["Older"]);

    unsubscribe();
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("optimistic inbox updates keep the unread count in step", () => {
  const data = {
    items: [
      { id: "a", ts: "2026-12-08T00:00:00.000Z", title: "A", body: "", read: true },
      { id: "b", ts: "2026-12-08T00:01:00.000Z", title: "B", body: "", read: false },
    ],
    unread: 1,
  };
  const unreadA = withBriefingUnread(data, "a");
  assert.equal(unreadA.unread, 2);
  assert.equal(unreadA.items[0].read, false);
  assert.equal(data.items[0].read, true, "input is not mutated");
  assert.equal(withBriefingUnread(data, "b"), data, "already unread: same object");
  assert.equal(withBriefingUnread(data, "zzz"), data);

  assert.deepEqual(withoutBriefing(data, "b"), { items: [data.items[0]], unread: 0 });
  assert.deepEqual(withoutBriefing(data, "a"), { items: [data.items[1]], unread: 1 });
  assert.equal(withoutBriefing(data, "zzz"), data);
});


test("briefings Trash supports delete->restore, purge, emptyTrash, 30-day auto-purge, legacy files, and excludes trashed from unread", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-briefings-trash-"));
  let clock = Date.parse("2026-11-01T00:00:00.000Z");
  // Seed a legacy inbox.json without deletedAt fields to verify backwards compatibility.
  await writeFile(join(dir, "inbox.json"), JSON.stringify([
    { id: "legacy-1", ts: "2026-10-31T10:00:00.000Z", title: "Legacy Unread", body: "Body 1", read: false },
    { id: "legacy-2", ts: "2026-10-31T09:00:00.000Z", title: "Legacy Read", body: "Body 2", read: true },
  ], null, 2) + "\n");

  const service = createBotService(Promise.resolve(dir), { now: () => clock });
  try {
    const run = async (input) => briefingsRpc.output.parse(await service.handleBriefings(briefingsRpc.input.parse(input)));

    let listed = await run({ op: "list" });
    assert.deepEqual(listed.items.map((i) => i.id), ["legacy-1", "legacy-2"]);
    assert.deepEqual(listed.trash, []);
    assert.equal(listed.unread, 1);

    // Trashing an unread item drops it from items and unread count.
    const trashed = await run({ op: "delete", id: "legacy-1" });
    assert.equal(trashed.unread, 0);
    listed = await run({ op: "list" });
    assert.deepEqual(listed.items.map((i) => i.id), ["legacy-2"]);
    assert.deepEqual(listed.trash.map((i) => i.id), ["legacy-1"]);
    assert.equal(listed.unread, 0);

    // Reading/unreading a trashed item is refused as not found.
    assert.deepEqual(await service.handleBriefings({ op: "read", id: "legacy-1" }), { error: "BRIEFING_NOT_FOUND" });

    // Restoring returns it to active items and restores its unread status.
    const restored = await run({ op: "restore", id: "legacy-1" });
    assert.equal(restored.unread, 1);
    assert.equal(restored.item.deletedAt, undefined);
    listed = await run({ op: "list" });
    assert.deepEqual(listed.items.map((i) => i.id), ["legacy-1", "legacy-2"]);
    assert.deepEqual(listed.trash, []);
    assert.equal(listed.unread, 1);

    // Trash both items, then test 30-day auto-purge on one while keeping a newer trashed item.
    await run({ op: "delete", id: "legacy-1" });
    clock += 10 * DAY_MS;
    await run({ op: "delete", id: "legacy-2" });

    // Advance 21 more days: legacy-1 has been in Trash 31 days (>30d -> purged); legacy-2 only 21 days (kept).
    clock += 21 * DAY_MS;
    listed = await run({ op: "list" });
    assert.deepEqual(listed.items, []);
    assert.deepEqual(listed.trash.map((i) => i.id), ["legacy-2"]);
    assert.equal(listed.unread, 0);

    // emptyTrash clears remaining trashed items without touching active items.
    const notifications = { async send() { return { status: "sent", notificationId: "n1" }; } };
    const paseo = {
      workspaces: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
      agents: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
    };
    await service.handleNotify({ title: "Active", body: "Keep me" }, paseo, notifications);
    const emptied = await run({ op: "emptyTrash" });
    assert.equal(emptied.removed, 1);
    assert.equal(emptied.unread, 1);
    listed = await run({ op: "list" });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].title, "Active");
    assert.deepEqual(listed.trash, []);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("optimistic Trash helpers keep items, trash, and unread in sync", () => {
  const data = {
    items: [
      { id: "a", ts: "2026-12-08T00:00:00.000Z", title: "A", body: "", read: true },
      { id: "b", ts: "2026-12-08T00:01:00.000Z", title: "B", body: "", read: false },
    ],
    trash: [],
    unread: 1,
  };
  const trashed = withBriefingTrashed(data, "b", "2026-12-08T01:00:00.000Z");
  assert.deepEqual(trashed.items.map((i) => i.id), ["a"]);
  assert.deepEqual(trashed.trash.map((i) => i.id), ["b"]);
  assert.equal(trashed.unread, 0);

  const restored = withBriefingRestored(trashed, "b");
  assert.deepEqual(restored.items.map((i) => i.id), ["b", "a"]);
  assert.deepEqual(restored.trash, []);
  assert.equal(restored.unread, 1);
  assert.equal(restored.items[0].deletedAt, undefined);

  assert.deepEqual(withoutTrashedBriefing(trashed, "b").trash, []);
  assert.deepEqual(withEmptyTrash(trashed).trash, []);
});
