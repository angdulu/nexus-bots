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

test("notify resolves native bots by slug, name, or discordChannelName before Discord fallback", async () => {
  await withService(async (service, dir) => {
    const nativeAgent = {
      id: "agt_native_opus",
      workspaceId: "wks_bg_opus",
      background: false,
      archivedAt: null,
      createdAt: "2026-12-07T10:00:00.000Z",
      updatedAt: "2026-12-07T10:00:00.000Z",
      metadata: { "paseo-pets.pet-id": "11111111-1111-4111-8111-111111111111" },
      labels: { source: "paseo-bots", bot: "opus", channel: "Opus", "paseo-pets.bot-id": "11111111-1111-4111-8111-111111111111" },
    };
    await writeFile(join(dir, "bots.json"), JSON.stringify([
      {
        id: "11111111-1111-4111-8111-111111111111",
        slug: "opus",
        name: "Opus Prime",
        portrait: "bean",
        color: "#83CBAC",
        mode: "native",
        discordChannelName: "claude",
        cwd: dir,
        workspaceId: "wks_bg_opus",
        agentId: "agt_native_opus",
        memoryFile: "opus.md",
      },
    ]));

    let sawIncludeBackground = false;
    const paseo = {
      workspaces: { async list() { return { entries: [ws], pageInfo: { nextCursor: null } }; } },
      agents: {
        async list(opts = {}) {
          if (opts.includeBackground) sawIncludeBackground = true;
          const entries = opts.includeBackground
            ? [{ agent: main }, { agent: nativeAgent }]
            : [{ agent: main }];
          return { entries, pageInfo: { nextCursor: null } };
        },
      },
    };

    const r = recorder();
    // Matches by slug, name, and discordChannelName (preferring native bot over Discord #claude)
    await service.handleNotify({ title: "By slug", body: "a", channel: "opus" }, paseo, r.notifications);
    await service.handleNotify({ title: "By name", body: "b", channel: "Opus Prime" }, paseo, r.notifications);
    await service.handleNotify({ title: "By channel", body: "c", channel: "claude" }, paseo, r.notifications);

    assert.equal(sawIncludeBackground, true);
    assert.deepEqual(r.sent.map((m) => m.open), [
      { type: "agent", agentId: "agt_native_opus" },
      { type: "agent", agentId: "agt_native_opus" },
      { type: "agent", agentId: "agt_native_opus" },
    ]);
  });
});

test("notify falls back to Discord channel or briefings screen when native bot has no active agent", async () => {
  await withService(async (service, dir) => {
    await writeFile(join(dir, "bots.json"), JSON.stringify([
      {
        id: "22222222-2222-4222-8222-222222222222",
        slug: "atlas",
        name: "Atlas",
        portrait: "bean",
        color: "#83CBAC",
        mode: "native",
        discordChannelName: "",
        cwd: dir,
        workspaceId: null,
        agentId: null,
        memoryFile: "atlas.md",
      },
      {
        id: "33333333-3333-4333-8333-333333333333",
        slug: "opus",
        name: "Opus",
        portrait: "bean",
        color: "#83CBAC",
        mode: "native",
        discordChannelName: "claude",
        cwd: dir,
        workspaceId: "wks_bg_opus",
        agentId: "agt_archived",
        memoryFile: "opus.md",
      },
    ]));

    const r = recorder();
    // Unopened native bot with no Discord channel -> briefings screen
    await service.handleNotify({ title: "Atlas alert", body: "hello", channel: "atlas" }, mockPaseo(), r.notifications);
    // Archived native bot with discordChannelName -> falls back to Discord main tab
    await service.handleNotify({ title: "Opus alert", body: "hello", channel: "claude" }, mockPaseo(), r.notifications);

    assert.equal(r.sent[0].open.type, "screen");
    assert.equal(r.sent[0].open.screenId, BRIEFINGS_SCREEN_ID);
    assert.deepEqual(r.sent[1].open, { type: "agent", agentId: "agt_main" });
  });
});

test("completed native bot turns push the bot name and cleaned final reply without saving a briefing", async () => {
  await withService(async (service, dir) => {
    const botId = "44444444-4444-4444-8444-444444444444";
    const agentId = "agt_native_done";
    await writeFile(join(dir, "bots.json"), JSON.stringify([{
      id: botId, slug: "atlas", name: "Atlas Current", portrait: "bean", color: "#83CBAC",
      mode: "native", discordChannelName: "", cwd: dir, workspaceId: "wks_native",
      agentId, memoryFile: "atlas.md", rollover: { enabled: false },
    }]));
    const r = recorder();
    const paseo = {
      agents: { ref(id) {
        assert.equal(id, agentId);
        return { timeline: { async refetch() { return { entries: [
          { turnId: "turn-1", item: { type: "assistant_message", text: "**Done!**  See `report.md`." } },
        ] }; } } };
      } },
    };
    await service.handleAgentTurnAfter({
      agent: { id: agentId, background: false, parentAgentId: null, labels: { "paseo-pets.bot-id": botId } },
      turnId: "turn-1", outcome: { kind: "completed" },
    }, paseo, r.notifications);
    assert.deepEqual(r.sent, [{
      title: "Atlas Current", body: "Done! See report.md.", open: { type: "agent", agentId },
    }]);
    assert.equal((await service.handleBriefings({ op: "list" })).items.length, 0);
  });
});

test("native turn push body has a fallback and a 220 character limit", async () => {
  const { nativeTurnPushBody } = await import("../shared/pets.ts");
  assert.equal(nativeTurnPushBody("  **  "), "Finished working.");
  const body = nativeTurnPushBody("word ".repeat(100));
  assert.equal(body.length, 220);
  assert.ok(body.endsWith("…"));
});
