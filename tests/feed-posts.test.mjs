import assert from "node:assert/strict";
import { test } from "node:test";
import { publishFeedPost } from "../server/feed-posts.ts";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";

const opus = { id: "11111111-1111-4111-8111-111111111111", slug: "opus", name: "Opus", agentId: "agt_opus" };

function deps({ chats = [], groupAgents = [] } = {}) {
  const posts = [];
  let changes = 0;
  return {
    posts,
    changes: () => changes,
    bot: async (id) => (id === opus.id ? opus : undefined),
    chatByAgentId: async (id) => chats.find((entry) => entry.agentId === id),
    isGroupAgent: async (id) => groupAgents.includes(id),
    append: async (input) => { posts.push(input); return { id: `b${posts.length}` }; },
    changed: () => { changes += 1; },
  };
}

const chat = { id: "agt_opus", metadata: { [BOT_ID_METADATA_KEY]: opus.id } };
const personal = { ...chat, id: "agt_opus_personal" };
const readyChat = { botId: opus.id, agentId: personal.id, state: "ready", archivedAt: null };

test("a bot's own chat posts to Feed signed by that bot, whatever the input says", async () => {
  const d = deps();
  const result = await publishFeedPost(d, chat, { title: " Weekly plan ", body: "**Mon** gym", author: "sonnet" });
  assert.deepEqual(result, { id: "b1", author: "Opus" });
  assert.deepEqual(d.posts, [{ title: "Weekly plan", body: "**Mon** gym", author: "opus" }]);
  assert.equal(d.changes(), 1);
});

test("workers, background runs, stale sessions and strangers can't post", async () => {
  const d = deps();
  for (const agent of [
    { ...chat, parentAgentId: "agt_opus" },
    { ...chat, background: true },
    { ...chat, id: "agt_old_session" },
    { id: "agt_opus", metadata: {} },
    { id: "agt_x", metadata: { [BOT_ID_METADATA_KEY]: "33333333-3333-4333-8333-333333333333" } },
  ]) {
    assert.deepEqual(await publishFeedPost(d, agent, { title: "t", body: "b" }), { error: "NOT_A_BOT_CHAT" });
  }
  assert.deepEqual(await publishFeedPost(d, chat, { title: " ", body: "b" }), { error: "INVALID_POST" });
  assert.deepEqual(d.posts, []);
  assert.equal(d.changes(), 0);
});

test("a current ready additional chat posts under its stored bot's signature", async () => {
  const d = deps({ chats: [readyChat] });
  assert.deepEqual(await publishFeedPost(d, personal, { title: "Plan", body: "A fixture post" }), {
    id: "b1",
    author: "Opus",
  });
  assert.deepEqual(d.posts, [{ title: "Plan", body: "A fixture post", author: "opus" }]);
  assert.equal(d.changes(), 1);
});

test("additional chat publishing requires a current ready unarchived record and a foreground bot chat", async () => {
  for (const [label, agent, options] of [
    ["pending chat", personal, { chats: [{ ...readyChat, state: "pending" }] }],
    ["archived chat", personal, { chats: [{ ...readyChat, archivedAt: 123 }] }],
    ["archived agent", { ...personal, archivedAt: "2026-01-01" }, { chats: [readyChat] }],
    ["old session", { ...personal, id: "agt_old_personal" }, { chats: [readyChat] }],
    ["another bot's chat", personal, { chats: [{ ...readyChat, botId: "other-bot" }] }],
    ["group chat", personal, { groupAgents: [personal.id] }],
    ["group membership takes precedence", personal, { chats: [readyChat], groupAgents: [personal.id] }],
    ["worker", { ...personal, parentAgentId: chat.id }, { chats: [readyChat] }],
    ["worker with parent label", { ...personal, labels: { "paseo.parent-agent-id": chat.id } }, { chats: [readyChat] }],
    ["background", { ...personal, background: true }, { chats: [readyChat] }],
  ]) {
    const d = deps(options);
    assert.deepEqual(await publishFeedPost(d, agent, { title: "Plan", body: "Fixture" }), {
      error: "NOT_A_BOT_CHAT",
    }, label);
    assert.deepEqual(d.posts, [], label);
    assert.equal(d.changes(), 0, label);
  }
});
