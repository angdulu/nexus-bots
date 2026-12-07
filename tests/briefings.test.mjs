import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import { createInboxStore } from "../server/inbox.ts";
import { briefingsRpc, formatBriefingTimeKst, INBOX_MAX_AGE_DAYS, INBOX_MAX_ITEMS } from "../shared/briefings.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

test("inbox store appends atomically, caps at 200 newest items, and prunes items older than 60 days", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-inbox-"));
  try {
    let clock = Date.parse("2026-10-01T00:00:00.000Z");
    const store = createInboxStore(dir, { now: () => clock });

    const oldItem = await store.append({ title: "old briefing", body: "aged out", channel: " #Claude " });
    assert.equal(oldItem.channel, "claude");
    assert.equal(oldItem.read, false);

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
  const service = createPetService(Promise.resolve(dir), { now: () => clock });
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
