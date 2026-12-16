import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// Marks a group member agent: one persistent Paseo agent per (group, bot). Never present on a
// bot's canonical agent or on a personal chat agent.
export const GROUP_ID_METADATA_KEY = "nexus-bots.group-id";
export const GROUP_ID_LABEL_KEY = "nexus-bots.group-id";
export const GROUP_MEMBER_METADATA_KEY = "nexus-bots.group-member-id";

/** Push notifications for a group open this screen with `{ groupId }`. */
export const GROUP_SCREEN_ID = "group";
export const GROUP_MIN_MEMBERS = 2;
export const GROUP_MAX_MEMBERS = 6;
export const GROUP_MAIN_THREAD = "main";
export const GROUP_NAME_MAX = 120;
export const GROUP_TEXT_MAX = 64 * 1024;
/** Default per-run caps: bot-to-bot rounds after the human message, and bot replies. */
export const GROUP_MAX_ROUNDS = 3;
export const GROUP_MAX_REPLIES = 10;
export const GROUP_LOG_LIMIT_MAX = 500;

/** Stable client-chosen identifiers (group, event, thread): same rule as Hermes BotMode. */
export const groupIdentifier = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const botId = z.string().regex(/^[0-9a-f-]{36}$/);

/** A group name as stored: whitespace collapsed, trimmed, cut to GROUP_NAME_MAX; "" when blank. */
export function cleanGroupName(raw: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, GROUP_NAME_MAX).trim();
}

/** Lowercase @handle for a bot: [a-z0-9._-], never a reserved word. */
export function baseGroupHandle(raw: string): string {
  const handle = raw.toLowerCase().normalize("NFKD").replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 32);
  if (!handle) return "bot";
  return GROUP_RESERVED_HANDLES.has(handle) ? `${handle}-bot` : handle;
}
export const GROUP_RESERVED_HANDLES = new Set(["all", "everyone", "user", "here"]);

export const groupMemberSchema = z.object({
  /** Stable for this membership; a bot removed and added again gets a new member ID. */
  memberId: z.string(),
  botId: z.string(),
  handle: z.string(),
  name: z.string(),
  /** The member's own persistent Paseo agent in this group (planned before creation). */
  agentId: z.string(),
  joinedAt: z.number(),
  /** Set once the member left or its bot was deleted; such members never receive turns. */
  removedAt: z.number().nullable(),
});
export type GroupMember = z.infer<typeof groupMemberSchema>;

export const groupRunSchema = z.object({
  /** idle: nothing pending. routing: choosing responders. running: turns pending. paused: a cap was hit. */
  status: z.enum(["idle", "routing", "running", "paused"]),
  /** The human message that started the current run. */
  triggerEventId: z.string().nullable(),
  rounds: z.number(),
  replies: z.number(),
  maxRounds: z.number(),
  maxReplies: z.number(),
  /** Members with a turn in flight. */
  pendingMemberIds: z.array(z.string()),
  /** Members that would have answered when the run paused; Continue runs them. */
  deferredMemberIds: z.array(z.string()),
});
export type GroupRun = z.infer<typeof groupRunSchema>;

export const groupSchema = z.object({
  groupId: z.string(),
  name: z.string(),
  /** Active and removed members in join order; active ones have removedAt null. */
  members: z.array(groupMemberSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable(),
  /** Bumps on every change to name, membership, archive state or run state. */
  revision: z.number(),
  latestSeq: z.number(),
  run: groupRunSchema,
});
export type Group = z.infer<typeof groupSchema>;

export const groupEventKinds = [
  "group.created",
  "group.renamed",
  "group.archived",
  "group.restored",
  "group.members_changed",
  "message.user",
  "message.member",
  "route.selected",
  "turn.started",
  "turn.failed",
  "turn.cancelled",
  "run.paused",
  "run.stopped",
  "run.continued",
] as const;
export type GroupEventKind = (typeof groupEventKinds)[number];

export const groupEventSchema = z.object({
  groupId: z.string(),
  /** Contiguous from 1 per group. */
  seq: z.number(),
  /** Client event ID for message.user (idempotency key); server-generated otherwise. */
  eventId: z.string(),
  kind: z.enum(groupEventKinds),
  createdAt: z.number(),
  actor: z.object({
    kind: z.enum(["user", "member", "system"]),
    memberId: z.string().optional(),
    botId: z.string().optional(),
    name: z.string().optional(),
  }),
  threadId: z.string(),
  text: z.string().optional(),
  replyToEventId: z.string().nullable().optional(),
  /** route.selected / turn.* / run.paused: the members concerned. */
  memberIds: z.array(z.string()).optional(),
  /** route.selected: mention | all | reply | router | fallback | peer. run.paused: rounds | replies. */
  reason: z.string().optional(),
  /** message.member: a reply the bot sent on its own (e.g. after a worker finished), not a routed turn. */
  unsolicited: z.boolean().optional(),
  name: z.string().optional(),
  members: z.array(groupMemberSchema).optional(),
});
export type GroupEvent = z.infer<typeof groupEventSchema>;

const groupText = z.string().max(GROUP_TEXT_MAX);

export const groupsRpc = defineRpc({
  name: "groups",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list"), includeArchived: z.boolean().optional() }),
    z.object({
      op: z.literal("create"),
      /** Client-chosen; a repeated create with the same ID returns the existing group. */
      groupId: groupIdentifier,
      name: z.string().max(400),
      botIds: z.array(botId).min(GROUP_MIN_MEMBERS).max(GROUP_MAX_MEMBERS),
    }),
    z.object({
      op: z.literal("read"),
      groupId: groupIdentifier,
      /** Events with seq > sinceSeq, in order. */
      sinceSeq: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(GROUP_LOG_LIMIT_MAX).optional(),
    }),
    z.object({ op: z.literal("rename"), groupId: groupIdentifier, name: z.string().max(400) }),
    z.object({ op: z.literal("archive"), groupId: groupIdentifier }),
    z.object({ op: z.literal("restore"), groupId: groupIdentifier }),
    z.object({ op: z.literal("addMember"), groupId: groupIdentifier, botId }),
    z.object({ op: z.literal("removeMember"), groupId: groupIdentifier, memberId: z.string().min(1).max(64) }),
    z.object({
      op: z.literal("send"),
      groupId: groupIdentifier,
      /** Idempotency key: a resend with the same ID returns the original event. */
      eventId: groupIdentifier,
      text: groupText,
      threadId: groupIdentifier.optional(),
      /** Replying to a member message directs the turn to that member. */
      replyToEventId: z.string().max(128).optional(),
    }),
    z.object({ op: z.literal("stop"), groupId: groupIdentifier }),
    z.object({ op: z.literal("continue"), groupId: groupIdentifier }),
  ]),
  output: z.object({
    groups: z.array(groupSchema).optional(),
    group: groupSchema.optional(),
    events: z.array(groupEventSchema).optional(),
    /** read: last returned seq (sinceSeq when none); pass it as the next sinceSeq. */
    cursor: z.number().optional(),
    hasMore: z.boolean().optional(),
    /** send: the message.user event; continue: the run.continued event when the run resumed. */
    event: groupEventSchema.optional(),
    /** send: true when eventId was already accepted (nothing new happened). */
    duplicate: z.boolean().optional(),
    error: z.string().optional(),
  }),
});
export type GroupsInput = z.infer<typeof groupsRpc.input>;

/**
 * Pushed after a group change is persisted (no polling).
 * - groups: a group was created, renamed, archived, restored or its membership changed.
 * - events: new events up to latestSeq (messages, routing, turns, run state).
 */
export const groupChanges = defineSubscription({
  name: "group-changes",
  input: z.object({}),
  event: z.object({
    changed: z.literal(true),
    reason: z.enum(["groups", "events"]),
    groupId: z.string(),
    latestSeq: z.number(),
  }),
});
export type GroupChange = { reason: "groups" | "events"; groupId: string; latestSeq: number };

/** Strips code and quoted lines so only the author's own words can address members. */
export function addressableText(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .split("\n")
    .filter((line) => !/^\s*>/.test(line))
    .join("\n");
}

/** Lowercased @handles addressed in the text (quotes and code ignored), in order, deduplicated. */
export function parseGroupMentions(text: string): string[] {
  const found: string[] = [];
  for (const match of addressableText(text).matchAll(/(^|[^A-Za-z0-9_.@/])@([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
    const handle = match[2].replace(/[._-]+$/, "").toLowerCase();
    if (handle && !found.includes(handle)) found.push(handle);
  }
  return found;
}
