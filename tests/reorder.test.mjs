import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import { createPetStore } from "../server/store.ts";
import { mergeBotOrder } from "../shared/pets.ts";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const C = "cccccccc-0000-4000-8000-000000000003";
const D = "dddddddd-0000-4000-8000-000000000004";

function storedBot(id, name) {
  return { id, name, mode: "discord", discordChannelName: name.toLowerCase(), portrait: "bean", color: "#83CBAC" };
}

async function withBotsFile(entries, run) {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-reorder-"));
  try {
    if (entries) await writeFile(join(dir, "bots.json"), JSON.stringify(entries, null, 2) + "\n");
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("mergeBotOrder puts requested ids first, drops unknown and repeated ids, keeps the rest in place", () => {
  assert.deepEqual(mergeBotOrder([A, B, C], [C, A, B]), [C, A, B]);
  assert.deepEqual(mergeBotOrder([A, B, C], [C, D, C, A]), [C, A, B]);
  assert.deepEqual(mergeBotOrder([A, B, C], []), [A, B, C]);
  assert.deepEqual(mergeBotOrder([], [A]), []);
});

test("files without manual ordering keep their array order; reorder rewrites it atomically", async () => {
  await withBotsFile([storedBot(A, "Opus"), storedBot(B, "Neon"), storedBot(C, "Sol")], async (dir) => {
    const store = createPetStore(dir, { legacyFile: null });
    assert.deepEqual((await store.list()).map((bot) => bot.name), ["Opus", "Neon", "Sol"]);

    const result = await store.reorder([C, A]);
    assert.equal(result.changed, true);
    assert.deepEqual(result.bots.map((bot) => bot.name), ["Sol", "Opus", "Neon"]);

    const onDisk = JSON.parse(await readFile(join(dir, "bots.json"), "utf8"));
    assert.deepEqual(onDisk.map((bot) => bot.name), ["Sol", "Opus", "Neon"]);
    assert.equal(onDisk[0].discordChannelName, "sol", "entries are written back whole");
    await assert.rejects(stat(join(dir, "bots.json.tmp")), { code: "ENOENT" });
    await assert.rejects(stat(join(dir, "bots.json.lock")), { code: "ENOENT" });
  });
});

test("reorder skips the write when the order is unchanged", async () => {
  await withBotsFile([storedBot(A, "Opus"), storedBot(B, "Neon"), storedBot(C, "Sol")], async (dir) => {
    const store = createPetStore(dir, { legacyFile: null });
    const before = await stat(join(dir, "bots.json"));
    const same = await store.reorder([A, B]);
    assert.equal(same.changed, false);
    assert.equal((await stat(join(dir, "bots.json"))).mtimeMs, before.mtimeMs);
  });
});

test("reorder never drops an entry, even a repeated id in a malformed file", async () => {
  await withBotsFile([storedBot(A, "Opus"), storedBot(B, "Neon"), storedBot(A, "Opus copy")], async (dir) => {
    const store = createPetStore(dir, { legacyFile: null });
    const moved = await store.reorder([B, A]);
    assert.equal(moved.changed, true);
    assert.deepEqual(moved.bots.map((bot) => bot.name), ["Neon", "Opus", "Opus copy"]);
  });
});

test("reorder RPC returns and persists the bot list in the new order", async () => {
  await withBotsFile([storedBot(A, "Opus"), storedBot(B, "Neon")], async (dir) => {
    const service = createPetService(Promise.resolve(dir), { legacyPetsFile: null });
    const paseo = {
      hosts: { async list() { return { self: { serverId: "srv_test" }, hosts: [] }; } },
      workspaces: { async list() { return { entries: [], pageInfo: { nextCursor: null } }; } },
      agents: {
        async list() { return { entries: [], pageInfo: { nextCursor: null } }; },
        ref: () => ({ async refresh() { return null; } }),
      },
    };
    const res = await service.handleRpc({ op: "reorder", ids: [B, A] }, paseo);
    assert.equal(res.error, undefined);
    assert.deepEqual(res.pets.map((bot) => bot.name), ["Neon", "Opus"]);
    const listed = await service.handleRpc({ op: "list" }, paseo);
    assert.deepEqual(listed.pets.map((bot) => bot.name), ["Neon", "Opus"]);
  });
});
