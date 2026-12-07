import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import { BRIEFINGS_SCREEN_ID } from "../shared/briefings.ts";
import { PUSH_BODY_MAX, pushBody } from "../shared/pets.ts";

const ws = {
  id: "wks_claude", background: false, archivingAt: null,
  createdAt: "2026-12-06T10:00:00.000Z", updatedAt: "2026-12-06T12:00:00.000Z",
  metadata: { "discord-channel": "ch_claude", "discord-channel-name": "claude" },
};
const main = {
  id: "agt_main", workspaceId: "wks_claude", background: false, archivedAt: null,
  createdAt: "2026-12-06T12:00:00.000Z", updatedAt: "2026-12-06T12:30:00.000Z",
  labels: { "discord-channel": "ch_claude" },
};

function mockPaseo() {
  return {
    workspaces: { async list() { return { entries: [ws], pageInfo: { nextCursor: null } }; } },
    agents: { async list() { return { entries: [{ agent: main }], pageInfo: { nextCursor: null } }; } },
  };
}

function recorder(result = { status: "sent", notificationId: "n1" }, onSend) {
  const sent = [];
  return {
    sent,
    notifications: {
      async send(input) {
        sent.push(input);
        if (onSend) await onSend(input);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

async function withService(fn) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-notify-"));
  const service = createPetService(Promise.resolve(dir));
  try {
    await fn(service, dir);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test("notify with a resolved bot channel opens that bot's main chat and persists full briefing", async () => {
  await withService(async (service) => {
    const fullBody = "  " + "A".repeat(1200) + "  ";
    const r = recorder();
    const out = await service.handleNotify({ title: "밤 정리", body: fullBody, key: "k1", channel: "claude" }, mockPaseo(), r.notifications);
    assert.deepEqual(out, { status: "sent" });
    assert.equal(r.sent.length, 1);
    assert.deepEqual(r.sent[0], {
      title: "밤 정리",
      body: pushBody(fullBody),
      key: "k1",
      open: { type: "agent", agentId: "agt_main" },
    });

    const inbox = await service.handleBriefings({ op: "list" });
    assert.equal(inbox.unread, 1);
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0].title, "밤 정리");
    assert.equal(inbox.items[0].body, fullBody);
    assert.equal(inbox.items[0].channel, "claude");
    assert.equal(inbox.items[0].read, false);
  });
});

test("notify without channel, or with an unresolved channel, opens the briefings screen for that item", async () => {
  await withService(async (service) => {
    const r = recorder({ status: "deduplicated" });
    assert.deepEqual(await service.handleNotify({ title: "밤 정리 (12-08)", body: "full text" }, mockPaseo(), r.notifications), { status: "deduplicated" });
    assert.deepEqual(await service.handleNotify({ title: "alert", body: "fallback", channel: "nope" }, mockPaseo(), r.notifications), { status: "deduplicated" });

    const inbox = await service.handleBriefings({ op: "list" });
    assert.equal(inbox.items.length, 2);
    const byTitle = new Map(inbox.items.map((item) => [item.title, item]));
    const first = byTitle.get("밤 정리 (12-08)");
    const second = byTitle.get("alert");

    assert.deepEqual(r.sent, [
      {
        title: "밤 정리 (12-08)",
        body: "full text",
        open: { type: "screen", screenId: BRIEFINGS_SCREEN_ID, params: { id: first.id } },
      },
      {
        title: "alert",
        body: "fallback",
        open: { type: "screen", screenId: BRIEFINGS_SCREEN_ID, params: { id: second.id } },
      },
    ]);
  });
});

test("notify persists to inbox BEFORE pushing and keeps the item even when push throws", async () => {
  await withService(async (service) => {
    let persistedBeforePush = false;
    let changeEvents = 0;
    service.subscribeBriefings(async () => { changeEvents += 1; });

    const r = recorder(new Error("expo down"), async () => {
      const during = await service.handleBriefings({ op: "list" });
      persistedBeforePush = during.items.length === 1 && during.items[0].title === "watchdog alert";
    });

    const out = await service.handleNotify({ title: "watchdog alert", body: "service restarted" }, mockPaseo(), r.notifications);
    assert.deepEqual(out, { error: "NOTIFY_FAILED" });
    assert.equal(persistedBeforePush, true);
    assert.equal(changeEvents, 1);

    const after = await service.handleBriefings({ op: "list" });
    assert.equal(after.unread, 1);
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].body, "service restarted");
    assert.equal(after.items[0].read, false);
  });
});

test("push body is trimmed to the limit with an ellipsis", () => {
  const long = pushBody("x".repeat(5000));
  assert.equal(long.length, PUSH_BODY_MAX);
  assert.ok(long.endsWith("…"));
  assert.equal(pushBody("short"), "short");
});

test("notify still sends push if inbox append fails (no screen open, or agent open when channel resolves)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-notify-fail-"));
  const blocker = join(dir, "not-a-dir");
  await writeFile(blocker, "x", "utf8");
  const service = createPetService(Promise.resolve(blocker));
  try {
    const r = recorder();
    const outNoChannel = await service.handleNotify({ title: "Alert", body: "disk full" }, mockPaseo(), r.notifications);
    assert.deepEqual(outNoChannel, { status: "sent" });

    const outWithChannel = await service.handleNotify({ title: "Bot alert", body: "hi", channel: "claude" }, mockPaseo(), r.notifications);
    assert.deepEqual(outWithChannel, { status: "sent" });

    assert.deepEqual(r.sent, [
      { title: "Alert", body: "disk full" },
      { title: "Bot alert", body: "hi", open: { type: "agent", agentId: "agt_main" } },
    ]);
  } finally {
    service.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
