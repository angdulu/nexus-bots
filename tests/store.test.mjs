import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBotStore, createKeyedQueue, readBotsSnapshot, resolveBotsDir } from "../server/store.ts";
import { DEFAULT_BOT_CWD } from "../shared/bots.ts";

test("store CRUD migrates legacy pets.json and preserves a backup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-store-"));
  const legacyDir = await mkdtemp(join(tmpdir(), "paseo-bots-legacy-"));
  const legacyFile = join(legacyDir, "pets.json");
  try {
    const legacyPayload = JSON.stringify([
      {
        id: "7de67147-bb4c-4c28-abac-b44333078ab1",
        name: "Opus",
        portrait: "bean",
        color: "#83CBAC",
        avatar: "classics/inky",
        workingDirectory: "/home/ubuntu/vault",
        agentId: "old-agent",
        discordChannelName: "claude",
      },
      {
        id: "aba45d25-6cbe-4b61-8f30-57656f065b5d",
        name: "Neon",
        portrait: "square",
        color: "#EC9BAD",
        avatar: "classics/pinch",
        avatarColor: "#8ABCD1",
        discordChannelName: "gemini",
      },
    ], null, 2);
    await writeFile(legacyFile, legacyPayload);

    const store = createBotStore(dir, { legacyFile });
    const initial = await store.list();
    assert.equal(initial.length, 2);

    // Migration keeps supported profile fields and clears the legacy agent binding.
    assert.equal(initial[0].id, "7de67147-bb4c-4c28-abac-b44333078ab1");
    assert.equal(initial[0].slug, "opus");
    assert.equal(initial[0].avatar, "classics/inky");
    assert.equal(initial[0].cwd, "/home/ubuntu/vault");
    assert.equal(initial[0].agentId, null);
    assert.equal(initial[0].workspaceId, null);
    assert.equal(initial[0].memoryFile, "opus.md");

    assert.equal(initial[1].id, "aba45d25-6cbe-4b61-8f30-57656f065b5d");
    assert.equal(initial[1].slug, "neon");
    assert.equal(initial[1].avatarColor, "#8ABCD1");
    assert.equal(initial[1].memoryFile, "neon.md");

    // New bots.json + memory/ + handoffs/ created
    const botsJsonRaw = await readFile(join(dir, "bots.json"), "utf8");
    assert.equal(JSON.parse(botsJsonRaw).length, 2);
    assert.equal((await stat(join(dir, "memory"))).isDirectory(), true);
    assert.equal((await stat(join(dir, "handoffs"))).isDirectory(), true);

    // Old pets.json was renamed to backup (never deleted!) with exact original content
    await assert.rejects(() => stat(legacyFile), { code: "ENOENT" });
    const backupRaw = await readFile(`${legacyFile}.migrated.bak`, "utf8");
    assert.equal(backupRaw, legacyPayload);

    // Slug and memoryFile remain stable on rename.
    const updated = await store.update(initial[0].id, {
      name: "Opus Prime",
    });
    assert.equal(updated.name, "Opus Prime");
    assert.equal(updated.slug, "opus");
    assert.equal(updated.memoryFile, "opus.md");

    // Creating a bot allocates a unique slug.
    const nativeBot = await store.create({
      name: "Atlas",
      avatar: "classics/pinch",
      agentConfig: { provider: "claude", model: "claude-opus-5-5" },
      rolePrompt: "Be concise.",
    });
    assert.equal(nativeBot.slug, "atlas");
    assert.equal(nativeBot.memoryFile, "atlas.md");
    assert.equal(nativeBot.cwd, DEFAULT_BOT_CWD);
    assert.equal(nativeBot.rolePrompt, "Be concise.");

    // Duplicate name gets disambiguated slug
    const duplicate = await store.create({ name: "Atlas" });
    assert.equal(duplicate.slug, "atlas-2");
    assert.equal(duplicate.memoryFile, "atlas-2.md");

    // Reloading reads from bots.json cleanly
    const reloaded = createBotStore(dir, { legacyFile });
    assert.equal((await reloaded.list()).length, 4);

    // avatarColor: set, persisted, cleared with null
    const recolored = await reloaded.update(nativeBot.id, { avatarColor: "#2C9678" });
    assert.equal(recolored.avatarColor, "#2C9678");
    assert.equal((await createBotStore(dir, { legacyFile }).get(nativeBot.id)).avatarColor, "#2C9678");
    const reset = await reloaded.update(nativeBot.id, { avatarColor: null });
    assert.equal("avatarColor" in reset, false);

    // bind + findByAgentId
    await reloaded.bind(nativeBot.id, {
      workspaceId: "wks_1",
      agentId: "agt_1",
    });
    const found = await reloaded.findByAgentId("agt_1");
    assert.equal(found?.id, nativeBot.id);

    await reloaded.remove(duplicate.id);
    assert.equal((await reloaded.list()).length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("settings of the removed rollover load in any shape and survive a save", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-old-rollover-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = [
    { enabled: true, lastRolledOverAt: "2026-12-07T18:00:00.000Z", thresholdTokens: 150_000 },
    { enabled: false, lastRolledOverAt: null },
    "unexpected",
    undefined,
  ];
  const file = join(dir, "bots.json");
  await writeFile(file, JSON.stringify(settings.map((rollover, index) => ({
    id: `7de67147-bb4c-4c28-abac-b44333078ab${index}`, slug: `bot-${index}`, name: `Bot ${index}`,
    cwd: "/tmp", agentId: `agent-${index}`, workspaceId: `workspace-${index}`,
    memoryFile: `bot-${index}.md`, rollover,
  }))));

  const store = createBotStore(dir, { legacyFile: null });
  const bots = await store.list();
  assert.deepEqual(bots.map(({ agentId }) => agentId), ["agent-0", "agent-1", "agent-2", "agent-3"]);
  await store.update(bots[0].id, { name: "Renamed" });
  await store.bind(bots[1].id, { agentId: "agent-new" });
  await store.create({ name: "Fresh", cwd: "/tmp" });

  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(saved.slice(0, 4).map(({ rollover }) => rollover), settings);
  assert.equal("rollover" in saved[4], false);
});

test("legacy bots.json fields are ignored on read and stripped on write without losing bindings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-compat-"));
  const store = createBotStore(dir, { legacyFile: null });
  const id = "7de67147-bb4c-4c28-abac-b44333078ab1";
  try {
    const legacyBot = {
      id, name: "Opus", slug: "opus", mode: "discord", discordChannelName: "claude",
      workspaceId: "wks_existing", agentId: "agt_existing", memoryFile: "opus.md",
    };
    await writeFile(store.paths.file, JSON.stringify([legacyBot]));
    const [bot] = await readBotsSnapshot(store.paths.file);
    assert.deepEqual(await store.get(id), bot);
    assert.equal(bot.workspaceId, legacyBot.workspaceId);
    assert.equal(bot.agentId, legacyBot.agentId);
    assert.equal("mode" in bot, false);
    assert.equal("discordChannelName" in bot, false);

    await store.update(id, { name: "Opus Prime" });
    const [saved] = JSON.parse(await readFile(store.paths.file, "utf8"));
    assert.deepEqual(saved, { ...bot, name: "Opus Prime" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveBotsDir respects NEXUS_BOTS_DIR and defaults to ~/.local/share/nexus-bots", () => {
  assert.equal(resolveBotsDir({}), join(homedir(), ".local", "share", "nexus-bots"));
  assert.equal(resolveBotsDir({ NEXUS_BOTS_DIR: "  /tmp/custom-bots  " }), "/tmp/custom-bots");
});

test("static safety: server forbids destructive fs/tools/shell everywhere and confines each Paseo mutation/hook strictly to its dedicated module", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const serverEntries = (await readdir(join(root, "server")))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `server/${name}`);
  const allServerFiles = ["index.server.ts", ...serverEntries];
  const nativeLifecycleModule = "server/native-bots.ts";
  const rolloverModule = "server/rollover.ts";
  const timelineModules = new Set(["server/handoff.ts", "server/cards.ts", "server/spaces.ts"]);
  const agentTools = new Map([
    ["server/rollover.ts", ["send_to_bot"]],
    ["server/decisions.ts", ["decision_inbox"]],
    // Private bot memory, capped at write time.
    ["server/bot-memory.ts", ["bot_memory"]],
    ["server/cards.ts", ["bighelp_render_card"]],
    // Signed Feed posts on explicit request, from a bot's own current chat only.
    ["server/feed-posts.ts", ["nexus_post_to_feed"]],
    ["server/image-export.ts", ["nexus_export_png"]],
    ["server/spaces.ts", ["bighelp_draft_space", "bighelp_refresh_space"]],
    ["server/schedules.ts", [
      "bot_schedules_list",
      "bot_schedules_runs",
      "bot_schedules_create",
      "bot_schedules_update",
      "bot_schedules_control",
    ]],
  ]);
  const hookEntryModule = "index.server.ts";

  // Strictly forbidden across EVERY server module.
  const alwaysForbidden = [
    /\brm\s*\(/,
    /\brmSync\s*\(/,
    /\brmdir\s*\(/,
    /\brmdirSync\s*\(/,
    /\bunlink\s*\(/,
    /\bunlinkSync\s*\(/,
    /\bexecCommand\s*\(/,
    /\bspawnProcess\s*\(/,
    /\.setMetadata\s*\(/,
    /\.setLabels\s*\(/,
  ];

  // Allowed ONLY in server/native-bots.ts for native bot workspace/agent lifecycle.
  const nativeOnlyMutations = [
    /workspaces\.create\s*\(/,
    /agents\.create\s*\(/,
    /\.archive\s*\(/,
  ];

  // A chat's model changes only in its own composer, so nothing here may change a live agent's config.
  const liveConfigCalls = [/\bapplyAgentConfig\s*\(/, /\bsetAgentModel\s*\(/, /\bsetAgentThinkingOption\s*\(/, /\bsetAgentMode\s*\(/];

  // Only rollover and the bot queue (edit and its rollback) may send agent prompts.
  // Push notifications remain allowed elsewhere.
  const promptModules = new Set([rolloverModule, "server/bot-queue.ts"]);
  const promptCall = /(?<!notifications)\.send\s*\(/;
  const rolloverOnlyCalls = [/\.run\s*\(/, /\.reload\s*\(/];

  // Allowed ONLY in index.server.ts for native-bot lifecycle hooks.
  const hookRegistrationPattern = /\baddHook\s*\(/;
  const allowedHooks = new Set(["agent.open.before", "agent.archive.after", "agent.turn.before", "agent.turn.after"]);

  for (const rel of allServerFiles) {
    const content = await readFile(join(root, rel), "utf8");
    for (const pattern of alwaysForbidden) {
      assert.equal(pattern.test(content), false, `${rel} must not match forbidden pattern ${pattern}`);
    }
    const tools = [...content.matchAll(/\bdefineAgentTool\s*\(\s*\{\s*name:\s*"([^"]+)"/g)];
    const definitions = [...content.matchAll(/\bdefineAgentTool\s*\(/g)];
    assert.deepEqual(tools.map((match) => match[1]), agentTools.get(rel) ?? [],
      `Unexpected agent tool in ${rel}`);
    assert.equal(definitions.length, tools.length, `${rel} must declare any agent tool by name`);
    if (rel !== nativeLifecycleModule) {
      for (const pattern of nativeOnlyMutations) {
        assert.equal(pattern.test(content), false, `${rel} must not mutate Paseo (${pattern}); only ${nativeLifecycleModule} may`);
      }
    }
    for (const pattern of liveConfigCalls) {
      assert.equal(pattern.test(content), false, `${rel} must not change a live agent's config (${pattern})`);
    }
    if (!promptModules.has(rel)) {
      assert.equal(promptCall.test(content), false, `${rel} must not send agent prompts`);
    }
    if (rel !== rolloverModule) {
      for (const pattern of rolloverOnlyCalls) {
        assert.equal(pattern.test(content), false, `${rel} must not call ${pattern}; only ${rolloverModule} may`);
      }
    }
    if (!timelineModules.has(rel)) {
      assert.equal(/timeline\.append\s*\(/.test(content), false, `${rel} must not append timeline items; only handoff and card delivery may`);
    }
    if (rel !== hookEntryModule) {
      assert.equal(hookRegistrationPattern.test(content), false, `${rel} must not register hooks; only ${hookEntryModule} may`);
    } else {
      const hookMatches = [...content.matchAll(/addHook\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
      assert.ok(hookMatches.length > 0, "index.server.ts should register native bot hooks");
      for (const hookName of hookMatches) {
        assert.equal(allowedHooks.has(hookName), true, `unexpected hook registered in ${rel}: ${hookName}`);
      }
    }
  }
});

test("a keyed queue orders work per key, lets the caller continue first, and survives failures", async () => {
  const queue = createKeyedQueue();
  const log = [];
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  const first = (async () => {
    await queue("a", async () => { await pause(); log.push("a1"); });
    log.push("a1 caller");
  })();
  const failing = queue("a", async () => { log.push("a2"); throw new Error("boom"); });
  const third = queue("a", async () => { log.push("a3"); return 3; });
  const other = queue("b", async () => { log.push("b1"); });
  await assert.rejects(failing, /boom/);
  assert.equal(await third, 3);
  await Promise.all([first, other]);
  assert.deepEqual(log, ["b1", "a1", "a1 caller", "a2", "a3"]);
});
