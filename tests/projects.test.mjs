import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { projectConversationId, projectsRpc } from "../shared/projects.ts";
import { setup } from "./chat-mock.mjs";

const CHAT_A = "11111111-1111-4111-8111-111111111111";
const CHAT_B = "22222222-2222-4222-8222-222222222222";
// Bighelp's PaseoProjectsStore writes Swift UUID strings (uppercase).
const P1 = "AAAAAAAA-0000-4000-8000-000000000001";
const P2 = "AAAAAAAA-0000-4000-8000-000000000002";
const p1 = P1.toLowerCase();
const p2 = P2.toLowerCase();

async function projectSetup(t) {
  const ctx = await setup(t);
  const projects = (input, on = ctx.service) => on.handleProjects(projectsRpc.input.parse(input));
  return { ...ctx, projects };
}

test("projects schema matches Bighelp's IDs and conversation keys", () => {
  assert.equal(projectsRpc.input.parse({ op: "create", projectId: P1, name: "Trip" }).projectId, p1);
  assert.throws(() => projectsRpc.input.parse({ op: "create", projectId: "folder-1", name: "x" }));
  assert.throws(() => projectsRpc.input.parse({ op: "assignChat", projectId: P1, botId: "x" }));
  assert.equal(projectConversationId("BOT", null), "paseo:bot");
  assert.equal(projectConversationId("bot", CHAT_A.toUpperCase()), `paseo:chat:bot:${CHAT_A}`);
});

test("project CRUD persists across restart, is idempotent by ID, and never touches chats", async (t) => {
  const { projects, makeService, dataDir, changes, mock } = await projectSetup(t);
  const created = await projects({ op: "create", projectId: P1, name: "  Trip \n plans ", description: "Summer", icon: "airplane", color: "blue", createdAt: 5 });
  assert.equal(created.created, true);
  assert.deepEqual(created.project, {
    id: p1, name: "Trip plans", description: "Summer", icon: "airplane", color: "blue",
    isArchived: false, createdAt: 5, updatedAt: created.project.updatedAt, archivedAt: null,
  });
  // A retried or imported create with the same ID changes nothing.
  const retried = await projects({ op: "create", projectId: P1, name: "Other" });
  assert.deepEqual(retried, { project: created.project, created: false });
  const generated = await projects({ op: "create", name: "Work" });
  assert.match(generated.project.id, /^[0-9a-f-]{36}$/);
  assert.equal(generated.project.icon, null);

  assert.deepEqual(await projects({ op: "create", name: "   " }), { error: "PROJECT_INVALID" });
  assert.deepEqual(await projects({ op: "create", name: "x".repeat(121) }), { error: "PROJECT_INVALID" });
  assert.deepEqual(await projects({ op: "update", projectId: P2, name: "Nope" }), { error: "PROJECT_NOT_FOUND" });

  const updated = await projects({ op: "update", projectId: P1, name: "Trips", icon: null });
  assert.equal(updated.project.name, "Trips");
  assert.equal(updated.project.icon, null);
  assert.equal(updated.project.color, "blue");
  assert.ok(updated.project.updatedAt > created.project.updatedAt);

  const restarted = makeService();
  t.after(() => restarted.dispose());
  const listed = await restarted.handleProjects({ op: "list" });
  assert.deepEqual(listed.projects.map((p) => p.name), ["Trips", "Work"]);
  assert.deepEqual(listed.assignments, []);
  const file = JSON.parse(await readFile(join(dataDir, "projects.json"), "utf8"));
  assert.equal(file.version, 1);
  assert.equal(file.projects.length, 2);
  assert.ok(changes.every((change) => change.reason === "projects" && change.botId === null));
  assert.equal(changes.length, 3);
  assert.deepEqual(mock.state.archivedAgents, []);
});

test("assign, move and remove chats with optimistic checks and stable references", async (t) => {
  const { projects, create, rpc, changes, makeService, mock } = await projectSetup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  const canonicalId = (await rpc({ op: "open", id: atlas.id })).agent.id;
  await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  await projects({ op: "create", projectId: P1, name: "One" });
  await projects({ op: "create", projectId: P2, name: "Two" });
  changes.length = 0;

  // Canonical chat: keyed by bot, not by the current agent.
  const canonical = await projects({ op: "assignChat", projectId: P1, botId: atlas.id, expectedProjectId: null });
  assert.deepEqual(canonical.assignment, {
    conversationId: `paseo:${atlas.id}`, projectId: p1, botId: atlas.id, chatId: null, assignedAt: canonical.assignment.assignedAt,
  });
  assert.equal(canonical.previousProjectId, null);
  assert.ok(!JSON.stringify(canonical).includes(canonicalId));

  const personal = await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_A.toUpperCase() });
  assert.equal(personal.assignment.conversationId, `paseo:chat:${atlas.id}:${CHAT_A}`);
  // Same project again: no change event.
  await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_A });

  // Move with a stale expectation is refused; with the right one it moves.
  assert.deepEqual(await projects({ op: "assignChat", projectId: P2, botId: atlas.id, chatId: CHAT_A, expectedProjectId: null }),
    { error: "PROJECT_ASSIGNMENT_CHANGED" });
  const moved = await projects({ op: "assignChat", projectId: P2, botId: atlas.id, chatId: CHAT_A, expectedProjectId: P1 });
  assert.equal(moved.previousProjectId, p1);
  assert.equal(moved.assignment.projectId, p2);

  const removed = await projects({ op: "removeChat", botId: atlas.id, expectedProjectId: P1 });
  assert.deepEqual(removed, { previousProjectId: p1 });
  assert.deepEqual(await projects({ op: "removeChat", botId: atlas.id }), { previousProjectId: null });
  assert.deepEqual(await projects({ op: "removeChat", botId: atlas.id, chatId: CHAT_A, expectedProjectId: P1 }),
    { error: "PROJECT_ASSIGNMENT_CHANGED" });

  assert.deepEqual(changes, [
    { reason: "projects", botId: atlas.id, chatId: null },
    { reason: "projects", botId: atlas.id, chatId: CHAT_A },
    { reason: "projects", botId: atlas.id, chatId: CHAT_A },
    { reason: "projects", botId: atlas.id, chatId: null },
  ]);

  // Negative: foreign bot's chat, unknown chat, unknown bot, unknown project.
  assert.deepEqual(await projects({ op: "assignChat", projectId: P1, botId: nova.id, chatId: CHAT_A }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_B }), { error: "CHAT_NOT_FOUND" });
  assert.deepEqual(await projects({ op: "assignChat", projectId: P1, botId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }), { error: "BOT_NOT_FOUND" });
  assert.deepEqual(await projects({ op: "assignChat", projectId: "AAAAAAAA-0000-4000-8000-000000000009", botId: atlas.id }),
    { error: "PROJECT_NOT_FOUND" });

  const restarted = makeService();
  t.after(() => restarted.dispose());
  const listed = await restarted.handleProjects({ op: "list" });
  assert.deepEqual(listed.assignments.map((a) => [a.conversationId, a.projectId]), [[`paseo:chat:${atlas.id}:${CHAT_A}`, p2]]);
  assert.deepEqual(mock.state.archivedAgents, []);
});

test("archived chats and projects: no new assignments, archive keeps them, delete drops only assignments", async (t) => {
  const { projects, create, rpc, mock, agent } = await projectSetup(t);
  const atlas = await create("Atlas");
  const chat = await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_B });
  await projects({ op: "create", projectId: P1, name: "One" });
  await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_A });

  // An archived chat keeps its assignment but cannot be newly assigned; it can still be removed.
  await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_B });
  assert.deepEqual(await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_B }), { error: "CHAT_ARCHIVED" });
  await rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  assert.equal((await projects({ op: "list" })).assignments.length, 1);
  assert.deepEqual(await projects({ op: "removeChat", botId: atlas.id, chatId: CHAT_A }), { previousProjectId: p1 });
  await rpc({ op: "restoreChat", id: atlas.id, chatId: CHAT_A });
  await projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_A });

  // Archiving a project hides it (and its assignments) from the default list but keeps them.
  const archived = await projects({ op: "archive", projectId: P1 });
  assert.equal(archived.project.isArchived, true);
  assert.equal(typeof archived.project.archivedAt, "number");
  assert.deepEqual(await projects({ op: "list" }), { projects: [], assignments: [] });
  assert.equal((await projects({ op: "list", includeArchived: true })).assignments.length, 1);
  assert.deepEqual(await projects({ op: "assignChat", projectId: P1, botId: atlas.id }), { error: "PROJECT_ARCHIVED" });
  const restored = await projects({ op: "restore", projectId: P1 });
  assert.equal(restored.project.isArchived, false);
  assert.equal((await projects({ op: "list" })).assignments.length, 1);

  // Delete removes the project and its assignments, never the chat or its agent.
  const archivedBefore = mock.state.archivedAgents.length;
  assert.deepEqual(await projects({ op: "delete", projectId: P1 }), { removedAssignments: 1 });
  assert.deepEqual(await projects({ op: "list", includeArchived: true }), { projects: [], assignments: [] });
  assert.deepEqual(await projects({ op: "delete", projectId: P1 }), { error: "PROJECT_NOT_FOUND" });
  assert.deepEqual((await rpc({ op: "listChats", id: atlas.id })).chats.map((c) => c.chatId), [CHAT_A]);
  assert.equal(mock.state.archivedAgents.length, archivedBefore);
  assert.equal((await rpc({ op: "openChat", id: atlas.id, chatId: CHAT_A })).agent.id, chat.agent.id);
  assert.equal(agent(chat.agent.id).archivedAt, null);
});

test("deleting a bot drops only its assignments and notifies", async (t) => {
  const { projects, create, rpc, changes } = await projectSetup(t);
  const atlas = await create("Atlas");
  const nova = await create("Nova");
  await projects({ op: "create", projectId: P1, name: "One" });
  await projects({ op: "assignChat", projectId: P1, botId: atlas.id });
  await projects({ op: "assignChat", projectId: P1, botId: nova.id });
  changes.length = 0;
  assert.deepEqual(await rpc({ op: "delete", id: atlas.id }), {});
  assert.deepEqual((await projects({ op: "list" })).assignments.map((a) => a.botId), [nova.id]);
  assert.deepEqual(changes, [{ reason: "projects", botId: atlas.id, chatId: null }]);
});

test("an assignment that arrives while the chat is being archived waits and is refused", async (t) => {
  const { projects, create, rpc, mock } = await projectSetup(t);
  const atlas = await create("Atlas");
  await rpc({ op: "createChat", id: atlas.id, chatId: CHAT_A });
  await projects({ op: "create", projectId: P1, name: "One" });
  // Hold the archive inside its agent check until the assignment has been requested.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const inside = new Promise((resolve) => { entered = resolve; });
  const ref = mock.paseo.agents.ref;
  mock.paseo.agents.ref = (id) => {
    const real = ref(id);
    return { ...real, async refresh() { entered(); await gate; return real.refresh(); } };
  };
  const archiving = rpc({ op: "archiveChat", id: atlas.id, chatId: CHAT_A });
  await inside;
  const assigning = projects({ op: "assignChat", projectId: P1, botId: atlas.id, chatId: CHAT_A });
  release();
  const [archived, assigned] = await Promise.all([archiving, assigning]);
  mock.paseo.agents.ref = ref;
  assert.ok(archived.chat.archivedAt);
  assert.deepEqual(assigned, { error: "CHAT_ARCHIVED" });
  assert.deepEqual((await projects({ op: "list" })).assignments, []);
});
