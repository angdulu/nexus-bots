import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coreFilePaths, readCoreFile } from "../server/core-files.ts";
import { coreFilesRpc } from "../shared/core-files.ts";

test("Core Files uses only the selected bot memory and vault instructions", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "core-files-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memory = join(root, "memory");
  await mkdir(memory);
  await mkdir(join(root, "vault"));
  const paths = coreFilePaths(memory, "fixture", root);
  assert.deepEqual(paths, { memory: join(memory, "fixture.md"), agents: join(root, "vault", "AGENTS.md") });
  assert.throws(() => coreFilePaths(memory, "../fixture", root), /BOT_NOT_FOUND/);
  assert.equal(await readCoreFile(paths.memory, true), null);
  await writeFile(paths.agents, "# Rules");
  await writeFile(paths.memory, "# Fixture notes");
  assert.deepEqual(await readCoreFile(paths.memory, true), { text: "# Fixture notes", truncated: false });
  assert.deepEqual(await readCoreFile(paths.agents, true), { text: "# Rules", truncated: false });
  await writeFile(paths.memory, "x".repeat(512 * 1024 + 10));
  assert.equal((await readCoreFile(paths.memory, true)).truncated, true);
  const alias = coreFilePaths(memory, "other", root).memory;
  await symlink(paths.memory, alias);
  assert.equal(await readCoreFile(alias, true), null);
});

test("Core Files RPC rejects write operations and arbitrary paths", () => {
  const id = "11111111-1111-1111-1111-111111111111";
  assert.equal(coreFilesRpc.input.safeParse({ id, kind: "memory" }).success, true);
  assert.equal(coreFilesRpc.input.safeParse({ id, kind: "../AGENTS.md" }).success, false);
  assert.equal(coreFilesRpc.input.safeParse({ id, kind: "agents", path: "/tmp/file" }).success, false);
  assert.equal(coreFilesRpc.input.safeParse({ id, kind: "memory", text: "write" }).success, false);
});
