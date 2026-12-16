import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import { readParentAgentId } from "./agents.ts";
import type { ChatRecord } from "./chats.ts";
import { readGroupId } from "./native-bots.ts";

export const feedPostInput = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(20000),
});
export type FeedPostInput = z.infer<typeof feedPostInput>;

export type FeedPostAgent = {
  id: string;
  metadata?: Record<string, unknown>;
  labels?: Record<string, string>;
  background?: boolean;
  internal?: boolean;
  archivedAt?: string | null;
  parentAgentId?: string | null;
};

export type FeedPostDeps = {
  bot(id: string): Promise<{ id: string; slug: string; name: string; agentId?: string | null } | undefined>;
  chatByAgentId(id: string): Promise<Pick<ChatRecord, "botId" | "agentId" | "state" | "archivedAt"> | undefined>;
  isGroupAgent(id: string): Promise<boolean>;
  append(input: { title: string; body: string; author: string }): Promise<{ id: string }>;
  changed(): void;
};

/**
 * The bot's current main chat and its ready additional chats can sign a Feed post. Stored
 * bindings authorize the session, not its claimed bot identity or the post input. The post
 * only goes to Feed: no notification is sent.
 */
export async function publishFeedPost(deps: FeedPostDeps, agent: FeedPostAgent, input: FeedPostInput) {
  const botId = agent.metadata?.[BOT_ID_METADATA_KEY];
  if (typeof botId !== "string" || agent.background || agent.internal || agent.archivedAt != null ||
      readParentAgentId(agent) || readGroupId(agent)) {
    return { error: "NOT_A_BOT_CHAT" as const };
  }
  const bot = await deps.bot(botId).catch(() => undefined);
  if (!bot || bot.id !== botId) return { error: "NOT_A_BOT_CHAT" as const };
  if (bot.agentId !== agent.id) {
    const chat = await deps.chatByAgentId(agent.id).catch(() => undefined);
    if (!chat || chat.botId !== bot.id || chat.agentId !== agent.id || chat.state !== "ready" || chat.archivedAt !== null) {
      return { error: "NOT_A_BOT_CHAT" as const };
    }
  }
  if (await deps.isGroupAgent(agent.id).catch(() => true)) return { error: "NOT_A_BOT_CHAT" as const };
  const parsed = feedPostInput.safeParse(input);
  if (!parsed.success) return { error: "INVALID_POST" as const };
  const item = await deps.append({ title: parsed.data.title, body: parsed.data.body, author: bot.slug });
  deps.changed();
  return { id: item.id, author: bot.name };
}

export function createFeedPostTool(deps: FeedPostDeps) {
  return defineAgentTool({
    name: "nexus_post_to_feed",
    title: "Post to the Feed",
    description: "Publish one post to Andrew's Feed (Today › Feed), signed with your name. Use it only when Andrew " +
      "explicitly asks you to post something to his Feed in this conversation; never on your own, on a schedule, " +
      "or for routine alerts or summaries. It sends no notification. Title: one short line. Body: Markdown.",
    input: feedPostInput,
    async execute(input, { agent }) {
      const result = await publishFeedPost(deps, agent as FeedPostAgent, input);
      if ("error" in result) {
        return { isError: true, text: result.error === "NOT_A_BOT_CHAT"
          ? "Only a bot's own current chat can post to the Feed."
          : "The post needs a title and a body." };
      }
      return { text: `Posted to the Feed, signed ${result.author}.`, structuredContent: result };
    },
  });
}
