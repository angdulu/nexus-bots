import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetStore } from "../server/store.ts";
import { buildDropdownChoices } from "../shared/pets.ts";

test("store CRUD persists pets atomically and clears binding only when workingDirectory changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-pets-store-"));
  try {
    const store = createPetStore(dir);
    assert.deepEqual(await store.list(), []);

    const created = await store.create({
      name: "Opus",
      avatar: "bits/hexo",
      workingDirectory: "/tmp/vault-a",
      agentConfig: { provider: "antigravity", model: "claude-opus-5-5", thinkingOptionId: "medium" },
    });
    assert.equal(created.name, "Opus");
    assert.equal(created.avatar, "bits/hexo");
    assert.equal(created.workspaceId, null);
    assert.equal(created.agentId, null);

    const bound = await store.bind(created.id, { workspaceId: "wks_1", agentId: "agt_1" });
    assert.equal(bound.workspaceId, "wks_1");
    assert.equal(bound.agentId, "agt_1");

    // Cosmetic update keeps workspaceId + agentId
    const renamed = await store.update(created.id, { name: "Opus Pet", color: "#FBA414" });
    assert.equal(renamed.name, "Opus Pet");
    assert.equal(renamed.workspaceId, "wks_1");
    assert.equal(renamed.agentId, "agt_1");

    // Changing workingDirectory clears workspaceId + agentId so old cwd session is not reused
    const moved = await store.update(created.id, { workingDirectory: "/tmp/vault-b" });
    assert.equal(moved.workingDirectory, "/tmp/vault-b");
    assert.equal(moved.workspaceId, null);
    assert.equal(moved.agentId, null);

    // Reload from disk
    const reloaded = createPetStore(dir);
    const list = await reloaded.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].id, created.id);
    assert.equal(list[0].name, "Opus Pet");

    await reloaded.remove(created.id);
    assert.deepEqual(await reloaded.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("static safety: server code has zero fs delete calls, zero hooks, zero agent tools, zero CLI exec", async () => {
  const root = new URL("..", import.meta.url).pathname;
  const files = ["index.server.ts", "server/store.ts", "server/agent-config.ts"];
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
  ];
  for (const rel of files) {
    const content = await readFile(join(root, rel), "utf8");
    for (const pattern of forbidden) {
      assert.equal(pattern.test(content), false, `${rel} must not match forbidden pattern ${pattern}`);
    }
  }
});

test("buildDropdownChoices avoids duplicate Default labels and disambiguates colliding labels", () => {
  const modeChoices = buildDropdownChoices(
    [
      { id: "default", label: "Default" },
      { id: "accept-edits", label: "Accept edits" },
      { id: "full-access", label: "Full access" },
    ],
    "Provider default",
  );
  assert.deepEqual(modeChoices, [
    { value: "", label: "Provider default" },
    { value: "default", label: "Default" },
    { value: "accept-edits", label: "Accept edits" },
    { value: "full-access", label: "Full access" },
  ]);

  // Colliding fallback label + duplicate item labels are disambiguated cleanly
  const colliding = buildDropdownChoices(
    [
      { id: "custom-default", label: "Provider default" },
      { id: "fast-v1", label: "Fast" },
      { id: "fast-v2", label: "Fast" },
      { id: "fast-v2", label: "Fast" }, // duplicate id dropped
    ],
    "Provider default",
  );
  assert.deepEqual(colliding, [
    { value: "", label: "Provider default" },
    { value: "custom-default", label: "Provider default (custom-default)" },
    { value: "fast-v1", label: "Fast (fast-v1)" },
    { value: "fast-v2", label: "Fast (fast-v2)" },
  ]);
  const labels = colliding.map((c) => c.label.toLowerCase());
  assert.equal(new Set(labels).size, labels.length);
});
