import assert from "node:assert/strict";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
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

function recorder(result = { status: "sent", notificationId: "n1" }) {
  const sent = [];
  return { sent, notifications: { async send(input) { sent.push(input); if (result instanceof Error) throw result; return result; } } };
}

const service = createPetService(new Promise(() => {}));

test("notify with a bot channel opens that bot's main chat on tap", async () => {
  const r = recorder();
  const out = await service.handleNotify({ title: "밤 정리", body: "  saved 3 pages  ", key: "k1", channel: "claude" }, mockPaseo(), r.notifications);
  assert.deepEqual(out, { status: "sent" });
  assert.deepEqual(r.sent, [{ title: "밤 정리", body: "saved 3 pages", key: "k1", open: { type: "agent", agentId: "agt_main" } }]);
});

test("notify without channel, or with an unknown one, still sends with no tap target", async () => {
  const r = recorder({ status: "deduplicated" });
  assert.deepEqual(await service.handleNotify({ title: "t", body: "b" }, mockPaseo(), r.notifications), { status: "deduplicated" });
  assert.deepEqual(await service.handleNotify({ title: "t", body: "b", channel: "nope" }, mockPaseo(), r.notifications), { status: "deduplicated" });
  assert.deepEqual(r.sent, [{ title: "t", body: "b" }, { title: "t", body: "b" }]);
});

test("notify reports a send failure as a readable error", async () => {
  const r = recorder(new Error("expo down"));
  assert.deepEqual(await service.handleNotify({ title: "t", body: "b" }, mockPaseo(), r.notifications), { error: "NOTIFY_FAILED" });
});

test("push body is trimmed to the limit with an ellipsis", () => {
  const long = pushBody("x".repeat(5000));
  assert.equal(long.length, PUSH_BODY_MAX);
  assert.ok(long.endsWith("…"));
  assert.equal(pushBody("short"), "short");
});
