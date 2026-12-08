import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import { createPetStore } from "../server/store.ts";
import {
  briefingPreview,
  formatBriefingClockKst,
  formatBriefingDayLabel,
  groupBriefingsByDay,
} from "../shared/briefings.ts";
import { formatDueLabel } from "../shared/todos.ts";

function countingPaseo({ workspaces = [], agents = [], delayMs = 20 } = {}) {
  const calls = { workspacesList: 0, agentsList: 0 };
  const wait = () => new Promise((resolve) => setTimeout(resolve, delayMs));
  const paseo = {
    hosts: { async list() { return { self: { serverId: "srv_test" }, hosts: [] }; } },
    workspaces: {
      async list() {
        calls.workspacesList += 1;
        await wait();
        return { entries: structuredClone(workspaces), pageInfo: { nextCursor: null } };
      },
    },
    agents: {
      async list() {
        calls.agentsList += 1;
        await wait();
        return { entries: agents.map((agent) => ({ agent: structuredClone(agent) })), pageInfo: { nextCursor: null } };
      },
      ref: () => ({ async refresh() { return null; } }),
    },
  };
  return { paseo, calls };
}

const claudeWs = {
  id: "wks_claude",
  background: false,
  archivingAt: null,
  updatedAt: "2026-12-06T12:00:00.000Z",
  metadata: { "discord-channel": "ch_claude", "discord-channel-name": "claude" },
};
const claudeMain = {
  id: "agt_claude",
  workspaceId: "wks_claude",
  background: false,
  archivedAt: null,
  updatedAt: "2026-12-06T12:30:00.000Z",
  labels: { "discord-channel": "ch_claude" },
};

test("concurrent bot list calls share one Paseo walk; a change event forces a fresh one", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-perf-")));
  try {
    const { paseo, calls } = countingPaseo({ workspaces: [claudeWs], agents: [claudeMain] });
    const service = createPetService(Promise.resolve(dataDir));
    const created = await service.handleRpc({ op: "create", profile: { name: "Opus", discordChannelName: "claude" } }, paseo);
    assert.equal(created.error, undefined);

    // Three surfaces (sidebar on two devices + a screen) refetch after the same event.
    const results = await Promise.all([1, 2, 3].map(() => service.handleRpc({ op: "list" }, paseo)));
    for (const res of results) assert.equal(res.pets[0].resolvedAgentId, "agt_claude");
    assert.deepEqual(calls, { workspacesList: 1, agentsList: 1 });

    // Sequential calls are not cached: each one sees current Paseo state.
    await service.handleRpc({ op: "list" }, paseo);
    assert.deepEqual(calls, { workspacesList: 2, agentsList: 2 });

    // A list started before a write must not be handed to callers after the write's notify().
    const before = service.handleRpc({ op: "list" }, paseo);
    await service.handleRpc({ op: "update", id: created.pet.id, profile: { name: "Opus 2" } }, paseo);
    const after = await service.handleRpc({ op: "list" }, paseo);
    await before;
    assert.equal(after.pets[0].name, "Opus 2");
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("bot list skips the workspace walk when every bot is Paseo-native", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-perf-")));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-cwd-")));
  try {
    const { paseo, calls } = countingPaseo();
    const service = createPetService(Promise.resolve(dataDir));
    const created = await service.handleRpc({ op: "create", profile: { name: "Neon", mode: "native", cwd } }, paseo);
    assert.equal(created.error, undefined);
    const listed = await service.handleRpc({ op: "list" }, paseo);
    assert.equal(listed.pets.length, 1);
    assert.equal(calls.workspacesList, 0);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});

test("English due labels relative to KST today", () => {
  // 2026-12-08 04:00 KST, a Tuesday.
  const now = Date.parse("2026-12-07T19:00:00.000Z");
  assert.equal(formatDueLabel("2026-12-08", now), "Today");
  assert.equal(formatDueLabel("2026-12-09", now), "Tomorrow");
  assert.equal(formatDueLabel("2026-12-07", now), "Yesterday");
  assert.equal(formatDueLabel("2026-12-11", now), "Fri");
  assert.equal(formatDueLabel("2026-12-20", now), "Dec 20");
  assert.equal(formatDueLabel("2026-12-01", now), "Dec 1");
  assert.equal(formatDueLabel("2027-02-01", now), "Feb 1, 2027");
});

test("briefing inbox sections, clock and preview", () => {
  const now = Date.parse("2026-12-07T19:00:00.000Z"); // 2026-12-08 KST
  const items = [
    { id: "a", ts: "2026-12-07T16:00:00.000Z", title: "A", body: "", read: false }, // 12-08 01:00 KST
    { id: "b", ts: "2026-12-07T01:00:00.000Z", title: "B", body: "", read: true }, // 12-07 10:00 KST
    { id: "c", ts: "2026-12-06T23:30:00.000Z", title: "C", body: "", read: true }, // 12-07 08:30 KST
    { id: "d", ts: "2026-12-04T03:00:00.000Z", title: "D", body: "", read: true }, // 12-04 Fri
  ];
  const sections = groupBriefingsByDay(items, now);
  assert.deepEqual(sections.map((s) => [s.label, s.items.map((i) => i.id)]), [
    ["Today", ["a"]],
    ["Yesterday", ["b", "c"]],
    ["Fri, Dec 4", ["d"]],
  ]);
  assert.equal(formatBriefingDayLabel("2025-12-04", now), "Thu, Dec 4, 2025");
  assert.equal(formatBriefingClockKst("2026-12-07T15:32:02.204Z"), "00:32");
  assert.equal(
    briefingPreview("**알림함**에 전문이 저장되는지 확인용이에요.\n\n- 줄 1\n- [링크](https://x.y) `code`"),
    "알림함에 전문이 저장되는지 확인용이에요. 줄 1 링크 code",
  );
  assert.equal(briefingPreview("# Title\n\n" + "x".repeat(300)).length, 160);
});


test("store reads skip lockfile churn once bots.json exists", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-read-nolock-")));
  try {
    const store = createPetStore(dir, { legacyFile: null });
    const created = await store.create({ name: "Opus", mode: "native" });
    await store.bind(created.id, { workspaceId: "wks_1", agentId: "agt_1" });
    // Clear any .lock.released file left by the preceding writes, then verify pure reads leave none.
    const before = await readdir(dir);
    for (const entry of before) {
      if (entry.includes(".lock")) await rm(join(dir, entry), { force: true });
    }
    assert.equal((await store.list()).length, 1);
    assert.equal((await store.get(created.id)).name, "Opus");
    assert.equal((await store.findByAgentId("agt_1"))?.id, created.id);
    const after = await readdir(dir);
    assert.equal(after.some((entry) => entry.includes(".lock")), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("opening an existing native bot refreshes agent and workspace concurrently", async () => {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-open-par-")));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "paseo-bots-open-cwd-")));
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const agents = [];
    const workspaces = [];
    const paseo = {
      hosts: { async list() { return { self: { serverId: "srv_test" }, hosts: [] }; } },
      providers: {
        async listAvailable() { return { providers: [{ provider: "claude", available: true }] }; },
        async listModels() { return { models: [{ id: "claude-opus-5-5", label: "Opus", isDefault: true }] }; },
        async listModes() { return { modes: [{ id: "bypassPermissions", label: "Bypass" }] }; },
      },
      workspaces: {
        async list() { return { entries: [], pageInfo: { nextCursor: null } }; },
        async create(opts) {
          const ws = {
            id: "wks_par",
            workspaceDirectory: opts.source.path,
            background: Boolean(opts.background),
            archivingAt: null,
            metadata: structuredClone(opts.metadata ?? {}),
          };
          workspaces.push(ws);
          return {
            id: ws.id,
            agents: {
              async create(aOpts) {
                const agt = {
                  id: "agt_par",
                  workspaceId: ws.id,
                  cwd: ws.workspaceDirectory,
                  provider: "claude",
                  model: "claude-opus-5-5",
                  archivedAt: null,
                  metadata: structuredClone(aOpts.metadata ?? {}),
                  labels: structuredClone(aOpts.labels ?? {}),
                };
                agents.push(agt);
                return { id: agt.id };
              },
            },
          };
        },
        ref(id) {
          return {
            async refresh() {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await wait(30);
              inFlight -= 1;
              return workspaces.find((w) => w.id === id) ?? null;
            },
          };
        },
      },
      agents: {
        async list() { return { entries: [], pageInfo: { nextCursor: null } }; },
        ref(id) {
          return {
            id,
            async refresh() {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await wait(30);
              inFlight -= 1;
              const found = agents.find((a) => a.id === id);
              return found ? { agent: found } : null;
            },
          };
        },
      },
    };

    const service = createPetService(Promise.resolve(dataDir));
    const bot = (await service.handleRpc({
      op: "create",
      profile: { name: "Opus", mode: "native", cwd, agentConfig: { provider: "claude" } },
    }, paseo)).pet;
    // First open creates workspace + agent.
    const first = await service.handleRpc({ op: "open", id: bot.id }, paseo);
    assert.equal(first.agent.id, "agt_par");
    // Second open refreshes agent + workspace concurrently.
    inFlight = 0;
    maxInFlight = 0;
    const second = await service.handleRpc({ op: "open", id: bot.id }, paseo);
    assert.equal(second.agent.id, "agt_par");
    assert.equal(maxInFlight, 2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
});
