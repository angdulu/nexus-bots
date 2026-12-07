import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetStore } from "../server/store.ts";
import { normalizeChannelName } from "../shared/pets.ts";

test("store CRUD normalizes discordChannelName and tolerates legacy standalone pets.json entries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-store-"));
  try {
    // Legacy file with workingDirectory/agentConfig and no discordChannelName loads cleanly
    await writeFile(join(dir, "pets.json"), JSON.stringify([
      {
        id: "7de67147-bb4c-4c28-abac-b44333078ab1",
        name: "Opus",
        portrait: "bean",
        color: "#83CBAC",
        avatar: "classics/inky",
        workingDirectory: "/home/ubuntu/vault",
        agentId: "old-agent",
      },
    ]));
    const store = createPetStore(dir);
    const initial = await store.list();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].avatar, "classics/inky");
    assert.equal(initial[0].discordChannelName, "");

    // Update to channel-linked
    const linked = await store.update(initial[0].id, { discordChannelName: " #Claude " });
    assert.equal(linked.discordChannelName, "claude");
    assert.equal(linked.avatar, "classics/inky");

    const created = await store.create({
      name: "Neon",
      avatar: "classics/pinch",
      discordChannelName: "#Gemini",
    });
    assert.equal(created.discordChannelName, "gemini");
    assert.equal(normalizeChannelName("##Schedule "), "schedule");

    const reloaded = createPetStore(dir);
    const list = await reloaded.list();
    assert.equal(list.length, 2);
    assert.equal(list[0].discordChannelName, "claude");
    assert.equal(list[1].discordChannelName, "gemini");

    // avatarColor: set, persisted, cleared with null
    const recolored = await reloaded.update(created.id, { avatarColor: "#2C9678" });
    assert.equal(recolored.avatarColor, "#2C9678");
    assert.equal((await createPetStore(dir).get(created.id)).avatarColor, "#2C9678");
    const reset = await reloaded.update(created.id, { avatarColor: null });
    assert.equal("avatarColor" in reset, false);

    await reloaded.remove(created.id);
    assert.equal((await reloaded.list()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("static safety: server is strictly read-only against Paseo and user directories (0 rm/hooks/tools/create/archive/mutate)", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = ["index.server.ts", "server/store.ts", "server/inbox.ts", "server/todos.ts"];
  const forbidden = [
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
    /workspaces\.create\s*\(/,
    /agents\.create\s*\(/,
    /\.archive\s*\(/,
    /\.setMetadata\s*\(/,
    /\.setLabels\s*\(/,
    // Push notifications are the one allowed send (never agent.send).
    /(?<!notifications)\.send\s*\(/,
  ];
  for (const rel of files) {
    const content = await readFile(join(root, rel), "utf8");
    for (const pattern of forbidden) {
      assert.equal(pattern.test(content), false, `${rel} must not match forbidden pattern ${pattern}`);
    }
  }
});
