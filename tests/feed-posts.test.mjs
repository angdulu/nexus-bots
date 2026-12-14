import assert from "node:assert/strict";
import { test } from "node:test";
import { publishFeedPost } from "../server/feed-posts.ts";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";

const opus = { id: "11111111-1111-4111-8111-111111111111", slug: "opus", name: "Opus", agentId: "agt_opus" };

function deps() {
  const posts = [];
  let changes = 0;
  return {
    posts,
    changes: () => changes,
    bot: async (id) => (id === opus.id ? opus : undefined),
    append: async (input) => { posts.push(input); return { id: `b${posts.length}` }; },
    changed: () => { changes += 1; },
  };
}

const chat = { id: "agt_opus", metadata: { [BOT_ID_METADATA_KEY]: opus.id } };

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
