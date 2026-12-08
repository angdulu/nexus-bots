import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPetService } from "../index.server.ts";
import { createPetStore } from "../server/store.ts";
import { mergeBotOrder } from "../shared/pets.ts";
import { clampDragOffset, dropIndex, moveId, rowShift } from "../client/reorder.ts";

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

// Three 52pt rows, 2pt apart: tops 0, 54, 108.
const frames = [{ y: 0, height: 52 }, { y: 54, height: 52 }, { y: 108, height: 52 }];

test("dropIndex picks the slot whose resting centre is closest (dnd-kit closestCenter)", () => {
  // Resting centres 26, 80, 134.
  assert.equal(dropIndex(frames, 0, 0), 0);
  assert.equal(dropIndex(frames, 0, 26), 0, "centre 52: 26 from its own slot, 28 from row 1");
  assert.equal(dropIndex(frames, 0, 28), 1, "centre 54: past half a pitch");
  assert.equal(dropIndex(frames, 0, 82), 2);
  assert.equal(dropIndex(frames, 2, -28), 1);
  assert.equal(dropIndex(frames, 2, -82), 0);
  assert.equal(dropIndex(frames, 1, 0), 1);
  assert.equal(dropIndex(frames, 5, 10), 5, "unknown row stays put");
});

test("regression: with two bots, a clamped drag can still swap them", () => {
  // The sidebar clamps the drag, then asks dropIndex where the row lands. The first version
  // required passing the neighbour's centre, which the clamp never allows: no reorder RPC was sent.
  const two = [{ y: 0, height: 52 }, { y: 54, height: 52 }];
  for (const raw of [40, 54, 500]) {
    assert.equal(dropIndex(two, 0, clampDragOffset(two, 0, raw)), 1, `Opus dragged down ${raw}`);
  }
  for (const raw of [-40, -54, -500]) {
    assert.equal(dropIndex(two, 1, clampDragOffset(two, 1, raw)), 0, `Neon dragged up ${raw}`);
  }
  assert.equal(dropIndex(two, 0, clampDragOffset(two, 0, 20)), 0, "a short drag stays put");
});

test("clampDragOffset keeps the dragged row inside the list", () => {
  assert.equal(clampDragOffset(frames, 0, -40), 0);
  assert.equal(clampDragOffset(frames, 0, 500), 108);
  assert.equal(clampDragOffset(frames, 2, -500), -108);
  assert.equal(clampDragOffset(frames, 1, 20), 20);
  assert.equal(clampDragOffset([], 0, 20), 0);
});

test("rowShift slides only the rows between the old and new place, by one pitch", () => {
  // Dragging row 0 to index 2: rows 1 and 2 slide up.
  assert.deepEqual([0, 1, 2].map((i) => rowShift(i, 0, 2, 54)), [0, -54, -54]);
  // Dragging row 2 to index 0: rows 0 and 1 slide down.
  assert.deepEqual([0, 1, 2].map((i) => rowShift(i, 2, 0, 54)), [54, 54, 0]);
  assert.deepEqual([0, 1, 2].map((i) => rowShift(i, 1, 1, 54)), [0, 0, 0]);
});

test("moveId moves one id and leaves out-of-range moves alone", () => {
  assert.deepEqual(moveId([A, B, C], 0, 2), [B, C, A]);
  assert.deepEqual(moveId([A, B, C], 2, 0), [C, A, B]);
  assert.deepEqual(moveId([A, B, C], 1, 1), [A, B, C]);
  assert.deepEqual(moveId([A, B, C], 3, 0), [A, B, C]);
});
