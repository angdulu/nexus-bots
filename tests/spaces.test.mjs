import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createSpaces } from "../server/spaces.ts";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import { spacesRpc } from "../shared/spaces.ts";

test("Today draft, approval, persistence, revision, schedule and deletion", async t => {
  const root = await mkdtemp(join(tmpdir(), "spaces-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentId = randomUUID();
  const records = [], sent = [];
  const ctx = { agent: { id: "a", metadata: { [BOT_ID_METADATA_KEY]: agentId } },
    paseo: { agents: { ref: () => ({ timeline: { append: x => records.push(x) } }) } } };
  let time = Date.now();
  const card = { kind: "summary", title: "Today", spoken_summary: "Today", highlights: ["One"] };
  const open = () => createSpaces(Promise.resolve(root), () => time, async () => card);
  const s = open();
  const [draft, refresh] = s.tools;
  const send = async (...args) => sent.push(args);
  const spec = { title: "Today", description: "Tasks", minutes: 15, data: { kind: "source", source: "todos" } };
  assert.throws(() => draft.input.parse({ spec: { ...spec, script: "invalid" } }));
  await draft.execute(draft.input.parse({ spec }), ctx);
  const { space_id: spaceId } = records[0].data.elements.space.props;
  const rpc = (op, extra = {}) => s.rpc(spacesRpc.input.parse({ agentId, spaceId, op, operationId: randomUUID(), ...extra }), send);
  const list = { op: "list", agentIds: [agentId], known: {} };
  assert.deepEqual((await s.rpc(list, send)).spaces, []);
  assert.equal((await rpc("add", { draftRevision: 2 })).error, "draft_changed");
  assert.equal((await rpc("add", { draftRevision: 1 })).space.state, "live");
  await rpc("update", { changes: { hidden: true, position: 3, size: "tall" } });
  assert.equal((await open().rpc(list, send)).spaces[0].size, "tall");
  assert.equal((await rpc("get", { agentId: randomUUID() })).error, "space_not_found");
  const data = { kind: "ai", task: "Summarize", preview: card };
  await draft.execute(draft.input.parse({ spaceId, spec: { ...spec, data } }), ctx);
  assert.equal((await rpc("get")).space.routine.usesAI, true);
  assert.equal((await rpc("refresh")).ran, "now");
  time += 901000;
  await s.tick(send);
  assert.equal(sent.length, 0);
  await rpc("add", { draftRevision: 2 });
  time += 901000;
  await s.tick(send);
  assert.equal(sent.length, 1);
  const input = { spaceId, ticket: sent[0][1], card };
  await refresh.execute(input, ctx);
  assert.equal((await refresh.execute(input, ctx)).isError, true);
  const operationId = randomUUID();
  await rpc("refresh", { operationId });
  await rpc("refresh", { operationId });
  assert.equal(sent.length, 2);
  await rpc("delete");
  time += 901000;
  assert.equal(await s.hasDue(), false);
});

import { createHash } from "node:crypto";
import { createBotService } from "../index.server.ts";
import { SPACE_REFRESH_METADATA_KEY, SPACE_REFRESH_TICKET_KEY } from "../server/spaces.ts";
import { buildPrimaryUsageSpace, buildBotUsageSpace, buildProviderUsageSpace, buildTodosSpace, buildBriefingsSpace } from "../server/space-sources.ts";
import { renderSpaceDetailPage, sanitizeHttpUrl, spaceAppId } from "../server/space-pages.ts";

test("deterministic sources format Bot Usage, provider history, todos, and briefings without AI", () => {
  const providers = [
    {
      sourceId: "claude", status: "available", windows: [
        { label: "Session", remainingPct: 97, resetsAt: "2026-12-13T06:00:00Z", fetchedAt: 1000, status: "available",
          history: [{ ts: 1_797_120_000_000, remainingPct: 80 }, { ts: 1_797_123_600_000, remainingPct: 97 }] },
        { label: "Weekly", remainingPct: 5, resetsAt: "2026-12-19T00:00:00Z", fetchedAt: 1000, status: "available",
          history: [{ ts: 1_797_120_000_000, remainingPct: 12 }, { ts: 1_797_123_600_000, remainingPct: 5 }] },
      ],
    },
    {
      sourceId: "codex", status: "available", windows: [
        { label: "5-hour", remainingPct: 98, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
        { label: "Weekly", remainingPct: 54, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
      ],
    },
    {
      sourceId: "antigravity", status: "available", windows: [
        { label: "Claude and GPT · 5h", remainingPct: 100, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
        { label: "Claude and GPT · Weekly", remainingPct: 9.3, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
        { label: "Gemini · 5h", remainingPct: 99, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
        { label: "Gemini · Weekly", remainingPct: 99, resetsAt: null, fetchedAt: 1000, status: "available", history: [] },
      ],
    },
  ];
  const usage = buildBotUsageSpace("Bot Usage", providers);
  assert.equal(usage.card.kind, "chart");
  assert.equal(usage.card.chart_kind, "bar");
  assert.equal(usage.card.y_min, 0);
  assert.equal(usage.card.y_max, 100);
  assert.equal(usage.card.y_unit, "%");
  assert.equal(usage.card.datasets.length, 2);
  assert.deepEqual(usage.card.datasets[0].points.map((p) => p.label), ["Claude", "Codex", "Claude/GPT", "Gemini"]);
  assert.equal(usage.detail.table.rows.length, 8);

  const primary = buildPrimaryUsageSpace("Quota left", providers);
  assert.deepEqual(primary.card.datasets.map(({ label, points }) => [label, ...points.map(p => [p.label, p.value])]), [
    ["5-hour", ["Claude", 97], ["Codex", 98], ["Gemini", 99]],
    ["Weekly", ["Claude", 5], ["Codex", 54], ["Gemini", 99]],
  ]);
  assert.equal(primary.detail.table.rows.length, 6);
  assert.doesNotMatch(JSON.stringify(primary), /GPT/);
  assert.equal(providers[2].windows.length, 4);

  const claude = buildProviderUsageSpace("Claude History", providers[0]);
  assert.equal(claude.card.kind, "chart");
  assert.equal(claude.card.chart_kind, "line");
  assert.equal(claude.card.datasets.length, 2);

  const todos = buildTodosSpace("To-dos", [
    { id: "1", title: "Ship Today", due: "2026-12-14", note: "Charts + HTML", createdAt: "2026-12-13T00:00:00Z", doneAt: null },
  ]);
  assert.equal(todos.card.kind, "list");
  assert.equal(todos.card.items[0].badge, "2026-12-14");

  const briefings = buildBriefingsSpace("Briefings", [
    { id: "b1", title: "Morning note", body: "**All clear** today.", ts: "2026-12-13T01:00:00Z", read: false },
  ]);
  assert.equal(briefings.card.kind, "list");
  assert.equal(briefings.card.items[0].title, "Morning note");
});

test("safe HTML detail pages escape markup, enforce CSP, validate URLs, and serve page_get/page_data", async () => {
  assert.equal(sanitizeHttpUrl("https://example.com/news"), "https://example.com/news");
  assert.equal(sanitizeHttpUrl("javascript:alert(1)"), null);
  assert.equal(sanitizeHttpUrl("tel:+123456"), null);
  assert.equal(sanitizeHttpUrl("loopdy://open"), null);

  const rendered = renderSpaceDetailPage({
    title: "AI <News>",
    description: "Daily headlines",
    updatedAt: "2026-12-13T02:00:00Z",
    usesAI: true,
    card: { kind: "list", title: "AI <News>", spoken_summary: "News", items: [{ title: "<script>alert(1)</script>" }] },
    detail: {
      summary: "Top links",
      sections: [{
        heading: "Headlines",
        items: [{ title: "Story", subtitle: "Summary", url: "https://example.com/story" }],
      }],
    },
  });
  assert.match(rendered.html, /Content-Security-Policy.*default-src 'none'/);
  assert.ok(!rendered.html.includes("<script>"));
  assert.ok(rendered.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(rendered.html.includes("href=\"https://example.com/story\""));

  const dir = await mkdtemp(join(tmpdir(), "spaces-page-"));
  const bot = randomUUID();
  const s = createSpaces(Promise.resolve(dir), () => 1_797_120_000_000, async () => ({
    card: { kind: "summary", title: "Usage", spoken_summary: "Usage", highlights: ["OK"] },
    detail: { summary: "Detailed breakdown" },
  }));
  const [draft] = s.tools;
  const ctx = { agent: { id: "a", metadata: { [BOT_ID_METADATA_KEY]: bot } }, paseo: { agents: { ref: () => ({ timeline: { append: async () => {} } }) } } };
  const draftCard = (await draft.execute(draft.input.parse({
    spec: { title: "Usage", description: "Usage stats", minutes: 15, data: { kind: "source", source: "usage" } },
  }), ctx)).structuredContent.card;
  const spaceId = draftCard.elements.space.props.space_id;
  const appId = spaceAppId(spaceId);
  const send = async () => {};
  const added = await s.rpc({ op: "add", agentId: bot, spaceId, operationId: randomUUID(), draftRevision: 1 }, send);
  assert.equal(added.space.page.appId, appId);

  const pageReply = await s.rpc({ op: "page_get", agentId: bot, appId }, send);
  assert.equal(pageReply.app.appId, appId);
  assert.equal(pageReply.app.sendsAnswers, false);
  const decoded = Buffer.from(pageReply.html, "base64").toString("utf8");
  assert.equal(createHash("sha256").update(decoded, "utf8").digest("hex"), pageReply.app.htmlSha256);

  const cached = await s.rpc({ op: "page_get", agentId: bot, appId, knownSha256: pageReply.app.htmlSha256 }, send);
  assert.equal(cached.html, undefined);

  const dataReply = await s.rpc({ op: "page_data", agentId: bot, appId }, send);
  assert.equal(dataReply.appId, appId);
  assert.equal(dataReply.data.detail.summary, "Detailed breakdown");
});

test("quiet background AI refresh uses background autoArchive helper without main chat or push", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spaces-quiet-"));
  const workdir = await mkdtemp(join(tmpdir(), "spaces-cwd-"));
  let time = 1_797_120_000_000;
  const service = createBotService(Promise.resolve(dir), { now: () => time });
  const createdAgents = [];
  const mainMessages = [];
  const pushed = [];
  const fakePaseo = {
    providers: {
      listAvailable: async () => ({ providers: [{ provider: "claude", available: true }] }),
      listModels: async () => ({ models: [{ id: "sonnet", label: "Sonnet", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "bypassPermissions", label: "Full" }] }),
    },
    workspaces: {
      create: async () => ({
        id: "ws-bg",
        agents: {
          create: async (opts) => {
            createdAgents.push(opts);
            return { id: "bg-agent-" + createdAgents.length };
          },
        },
      }),
      ref: () => ({ refresh: async () => null }),
    },
    agents: {
      ref: (agentId) => ({
        send: async (text, opts) => { mainMessages.push({ agentId, text, opts }); },
        timeline: { append: async () => {}, refetch: async () => ({ entries: [] }) },
        refresh: async () => null,
      }),
      list: async () => ({ entries: [], pageInfo: { nextCursor: null } }),
    },
  };

  const { bot } = await service.handleRpc({ op: "create", profile: { name: "Nova", cwd: workdir } }, fakePaseo);
  const openedMain = await service.handleAgentOpenBefore({
    agentId: "main-agent", workspaceId: "ws-1", provider: "claude", cwd: workdir,
    reason: "create", purpose: "interactive", title: "Nova", background: false,
    labels: {}, metadata: { [BOT_ID_METADATA_KEY]: bot.id }, tools: [], env: {}, mcpServers: {},
  });
  const draftTool = openedMain.tools.find((t) => t.name === "bighelp_draft_space");
  const aiPreview = { kind: "summary", title: "Headlines", spoken_summary: "Headlines", highlights: ["Initial"] };
  const draftRes = await draftTool.execute(draftTool.input.parse({
    spec: { title: "Headlines", description: "News", minutes: 60, data: { kind: "ai", task: "Summarize news", preview: aiPreview } },
  }), { agent: { id: "main-agent", metadata: { [BOT_ID_METADATA_KEY]: bot.id } }, paseo: fakePaseo });
  const spaceId = draftRes.structuredContent.card.elements.space.props.space_id;

  await service.handleSpaces({ op: "add", agentId: bot.id, spaceId, operationId: randomUUID(), draftRevision: 1 }, fakePaseo);
  time += 61 * 60_000;
  await service.tickSchedules(fakePaseo);

  assert.equal(mainMessages.length, 0);
  assert.equal(createdAgents.length, 1);
  const bg = createdAgents[0];
  assert.equal(bg.background, true);
  assert.equal(bg.autoArchive, true);
  assert.equal(bg.labels["nexus-job"], "space-refresh");
  assert.equal(bg.metadata[SPACE_REFRESH_METADATA_KEY], spaceId);
  const ticket = bg.metadata[SPACE_REFRESH_TICKET_KEY];
  assert.ok(typeof ticket === "string" && ticket.length > 0);

  // Background helper only receives bighelp_refresh_space (not draft/card/decision tools).
  const openedBg = await service.handleAgentOpenBefore({
    agentId: "bg-agent-1", workspaceId: "ws-bg", provider: "claude", cwd: workdir,
    reason: "create", purpose: "interactive", title: bg.title, background: true,
    labels: bg.labels, metadata: bg.metadata, tools: [], env: {}, mcpServers: {},
  });
  assert.deepEqual(openedBg.tools.map((t) => t.name), ["bighelp_refresh_space"]);

  // Background helper updates the card + detail quietly.
  const refreshTool = openedBg.tools[0];
  const updated = await refreshTool.execute(refreshTool.input.parse({
    spaceId, ticket,
    card: { kind: "list", title: "Headlines", spoken_summary: "Two headlines", items: [{ title: "Story A" }] },
    detail: { summary: "Expanded stories", sections: [{ heading: "Top", items: [{ title: "Story A", url: "https://example.com/a" }] }] },
  }), { agent: { id: "bg-agent-1", background: true, metadata: bg.metadata }, paseo: fakePaseo });
  assert.equal(updated.isError, undefined);

  // Turn completion never pushes a notification.
  await service.handleAgentTurnAfter({
    agent: { id: "bg-agent-1", workspaceId: "ws-bg", parentAgentId: null, provider: "claude", cwd: workdir,
      title: bg.title, background: true, metadata: bg.metadata, labels: bg.labels },
    turnId: "t1", outcome: { kind: "completed" },
  }, fakePaseo, { send: async (n) => { pushed.push(n); return { delivered: true }; } });
  assert.equal(pushed.length, 0);

  const fetched = await service.handleSpaces({ op: "get", agentId: bot.id, spaceId }, fakePaseo);
  assert.equal(fetched.space.status, "fresh");
  assert.equal(fetched.space.card.elements.list.type, "list");

  // If a second refresh finishes without calling bighelp_refresh_space, mark failed without pushing.
  await service.handleSpaces({ op: "refresh", agentId: bot.id, spaceId, operationId: randomUUID() }, fakePaseo);
  assert.equal(createdAgents.length, 2);
  const bg2 = createdAgents[1];
  await service.handleAgentTurnAfter({
    agent: { id: "bg-agent-2", workspaceId: "ws-bg", parentAgentId: null, provider: "claude", cwd: workdir,
      title: bg2.title, background: true, metadata: bg2.metadata, labels: bg2.labels },
    turnId: "t2", outcome: { kind: "failed", error: { message: "timeout" } },
  }, fakePaseo, { send: async (n) => { pushed.push(n); return { delivered: true }; } });
  assert.equal(pushed.length, 0);
  const failed = await service.handleSpaces({ op: "get", agentId: bot.id, spaceId }, fakePaseo);
  assert.equal(failed.space.status, "stopped");
  assert.equal(failed.space.routine.state, "failed");
  service.dispose();
});

test("eligible editors keep the owner key, schedule and independent AI executor", async t => {
  const root = await mkdtemp(join(tmpdir(), "spaces-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentId = randomUUID(), editor = randomUUID(), executor = randomUUID(), outsider = randomUUID();
  const ids = new Set([agentId, editor, executor]);
  const card = { kind: "summary", title: "Today", spoken_summary: "Today", highlights: ["One"] };
  const sent = [];
  let time = Date.now();
  const open = () => createSpaces(Promise.resolve(root), () => time, async () => card, async () => ids);
  const s = open();
  const ctx = id => ({ agent: { id, metadata: { [BOT_ID_METADATA_KEY]: id } },
    paseo: { agents: { ref: () => ({ timeline: { append() {} } }) } } });
  const spec = { title: "Today", description: "Tasks", minutes: 15, data: { kind: "source", source: "todos" } };
  const draft = (id, data = spec.data, spaceId) =>
    s.draftTool.execute({ spec: { ...spec, data }, spaceId }, ctx(id));
  const spaceId = (await draft(agentId)).structuredContent.card.elements.space.props.space_id;
  const rpc = (op, extra = {}) => s.rpc(spacesRpc.input.parse({ agentId, spaceId, op,
    operationId: randomUUID(), ...extra }), async (...args) => sent.push(args));
  const change = executorId => rpc("update", { changes: { executorId } });
  const added = await rpc("add", { draftRevision: 1 });
  assert.equal((await change(editor)).error, "invalid_request");
  await assert.rejects(draft(outsider, spec.data, spaceId), /profile_not_found/);
  await draft(editor, spec.data, spaceId);
  assert.equal((await rpc("get", { agentId: editor })).space.agentId, agentId);
  assert.equal((await rpc("get", { agentId: executor })).error, "space_not_found");
  time += 20000;
  const revised = await rpc("add", { draftRevision: 2 });
  assert.equal(revised.space.routine.nextRunAt, added.space.routine.nextRunAt);
  const ai = { kind: "ai", task: "Summarize", preview: card };
  await draft(editor, ai, spaceId);
  assert.equal((await rpc("refresh")).ran, "now");
  assert.equal((await rpc("add", { draftRevision: 3, executorId: outsider })).error, "profile_not_found");
  assert.equal((await rpc("add", { draftRevision: 3, executorId: editor })).space.routine.executorId, editor);
  assert.equal((await change(outsider)).error, "profile_not_found");
  await rpc("refresh");
  await change(executor);
  assert.equal((await s.refreshTool.execute({ spaceId, ticket: sent[0][1], card }, ctx(editor))).isError, true);
  await draft(editor, ai, spaceId);
  assert.equal((await rpc("add", { draftRevision: 4 })).space.routine.executorId, executor);
  time += 901000;
  await open().tick(async (...args) => sent.push(args));
  assert.equal(sent[1][0], executor);
  const input = { spaceId, ticket: sent[1][1], card };
  assert.equal((await s.refreshTool.execute(input, ctx(editor))).isError, true);
  assert.equal((await s.refreshTool.execute(input, ctx(executor))).text, "Updated Today.");
});
