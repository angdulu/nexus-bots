import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetStore, resolveBotsDir } from "../server/store.ts";
import { DEFAULT_BOT_CWD, normalizeChannelName } from "../shared/pets.ts";

test("store CRUD normalizes discordChannelName and migrates legacy pets.json losslessly with backup", async () => {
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

    const store = createPetStore(dir, { legacyFile });
    const initial = await store.list();
    assert.equal(initial.length, 2);

    // Lossless migration: preserves all fields, migrates as discord mode, clears legacy agentId
    assert.equal(initial[0].id, "7de67147-bb4c-4c28-abac-b44333078ab1");
    assert.equal(initial[0].slug, "opus");
    assert.equal(initial[0].mode, "discord");
    assert.equal(initial[0].avatar, "classics/inky");
    assert.equal(initial[0].discordChannelName, "claude");
    assert.equal(initial[0].cwd, "/home/ubuntu/vault");
    assert.equal(initial[0].agentId, null);
    assert.equal(initial[0].workspaceId, null);
    assert.equal(initial[0].memoryFile, "opus.md");
    assert.deepEqual(initial[0].rollover, { enabled: true, lastRolledOverAt: null });

    assert.equal(initial[1].id, "aba45d25-6cbe-4b61-8f30-57656f065b5d");
    assert.equal(initial[1].slug, "neon");
    assert.equal(initial[1].mode, "discord");
    assert.equal(initial[1].avatarColor, "#8ABCD1");
    assert.equal(initial[1].discordChannelName, "gemini");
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

    // Update channel & native fields; slug and memoryFile remain stable on rename
    const updated = await store.update(initial[0].id, {
      name: "Opus Prime",
      discordChannelName: " #Claude ",
    });
    assert.equal(updated.name, "Opus Prime");
    assert.equal(updated.slug, "opus");
    assert.equal(updated.memoryFile, "opus.md");
    assert.equal(updated.discordChannelName, "claude");

    // Creating a native bot requires no discordChannelName and allocates a unique slug
    const nativeBot = await store.create({
      name: "Atlas",
      mode: "native",
      avatar: "classics/pinch",
      agentConfig: { provider: "claude", model: "claude-opus-5-5" },
      rolePrompt: "Be concise.",
    });
    assert.equal(nativeBot.mode, "native");
    assert.equal(nativeBot.slug, "atlas");
    assert.equal(nativeBot.memoryFile, "atlas.md");
    assert.equal(nativeBot.discordChannelName, "");
    assert.equal(nativeBot.cwd, DEFAULT_BOT_CWD);
    assert.equal(nativeBot.rolePrompt, "Be concise.");
    assert.equal(normalizeChannelName("##Schedule "), "schedule");

    // Duplicate name gets disambiguated slug
    const duplicate = await store.create({ name: "Atlas", mode: "native" });
    assert.equal(duplicate.slug, "atlas-2");
    assert.equal(duplicate.memoryFile, "atlas-2.md");

    // Reloading reads from bots.json cleanly
    const reloaded = createPetStore(dir, { legacyFile });
    assert.equal((await reloaded.list()).length, 4);

    // avatarColor: set, persisted, cleared with null
    const recolored = await reloaded.update(nativeBot.id, { avatarColor: "#2C9678" });
    assert.equal(recolored.avatarColor, "#2C9678");
    assert.equal((await createPetStore(dir, { legacyFile }).get(nativeBot.id)).avatarColor, "#2C9678");
    const reset = await reloaded.update(nativeBot.id, { avatarColor: null });
    assert.equal("avatarColor" in reset, false);

    // bind + findByAgentId
    await reloaded.bind(nativeBot.id, { workspaceId: "wks_1", agentId: "agt_1" });
    const found = await reloaded.findByAgentId("agt_1");
    assert.equal(found?.id, nativeBot.id);

    await reloaded.remove(duplicate.id);
    assert.equal((await reloaded.list()).length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(legacyDir, { recursive: true, force: true });
  }
});

test("resolveBotsDir respects NEXUS_BOTS_DIR and defaults to ~/.local/share/nexus-bots", () => {
  assert.equal(resolveBotsDir({}), join(homedir(), ".local", "share", "nexus-bots"));
  assert.equal(resolveBotsDir({ NEXUS_BOTS_DIR: "  /tmp/custom-bots  " }), "/tmp/custom-bots");
});

test("static safety: server forbids destructive fs/hooks/tools/shell everywhere and isolates Paseo create/archive strictly to server/native-bots.ts", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const serverEntries = (await readdir(join(root, "server")))
    .filter((name) => name.endsWith(".ts"))
    .sort()
    .map((name) => `server/${name}`);
  const allServerFiles = ["index.server.ts", ...serverEntries];
  const nativeLifecycleModule = "server/native-bots.ts";

  // Strictly forbidden across EVERY server module (including server/native-bots.ts).
  const alwaysForbidden = [
    /\brm\s*\(/,
    /\brmSync\s*\(/,
    /\brmdir\s*\(/,
    /\brmdirSync\s*\(/,
    /\bunlink\s*\(/,
    /\bunlinkSync\s*\(/,
    /\baddHook\s*\(/,
    /\bdefineAgentTool\s*\(/,
    /\bexecCommand\s*\(/,
    /\bspawnProcess\s*\(/,
    /\.setMetadata\s*\(/,
    /\.setLabels\s*\(/,
    // Push notifications are the one allowed send (never agent.send).
    /(?<!notifications)\.send\s*\(/,
  ];

  // Allowed ONLY in server/native-bots.ts for native bot workspace/agent lifecycle.
  const nativeOnlyMutations = [
    /workspaces\.create\s*\(/,
    /agents\.create\s*\(/,
    /\.archive\s*\(/,
  ];

  for (const rel of allServerFiles) {
    const content = await readFile(join(root, rel), "utf8");
    for (const pattern of alwaysForbidden) {
      assert.equal(pattern.test(content), false, `${rel} must not match forbidden pattern ${pattern}`);
    }
    if (rel !== nativeLifecycleModule) {
      for (const pattern of nativeOnlyMutations) {
        assert.equal(pattern.test(content), false, `${rel} must not mutate Paseo (${pattern}); only ${nativeLifecycleModule} may`);
      }
    }
  }
});
