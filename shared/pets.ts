import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  avatarPresetById,
  avatarPresetIds,
  avatarPresets,
  avatarSets,
  isAvatarId,
  type AvatarId,
  type AvatarPreset,
  type AvatarSet,
  type AvatarSetId,
} from "./avatars.ts";

export {
  avatarPresetById,
  avatarPresetIds,
  avatarPresets,
  avatarSets,
  isAvatarId,
  type AvatarId,
  type AvatarPreset,
  type AvatarSet,
  type AvatarSetId,
};

// Kept unchanged for compatibility with existing installs/filters.
export const PET_ID_KEY = "paseo-pets.pet-id";
export const PET_HOST_KEY = "paseo-pets.host-id";
export const defaultPetColor = "#83CBAC";
export const portraitChoices = ["bean", "square", "cushion", "bun", "diamond", "arch", "riverStone", "pudding"] as const;

export function normalizeChannelName(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^#+/, "").trim().toLowerCase();
}

const portrait = z.enum(portraitChoices);
const avatar = z.enum(avatarPresetIds);
const botId = z.string().regex(/^[0-9a-f-]{36}$/);
const shortId = z.string().min(1).max(160);
const name = z.string().trim().min(1).max(80);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const channelNameInput = z.string().transform((value) => normalizeChannelName(value)).pipe(z.string().min(1).max(100));
const storedChannelName = z.string().max(100);

export const petProfile = z.object({
  name,
  portrait: portrait.optional(),
  color: color.optional(),
  avatar: avatar.nullable().optional(),
  // Main color of the character; null/absent keeps the character's own color.
  avatarColor: color.nullable().optional(),
  discordChannelName: channelNameInput,
});
export type PetProfileInput = z.infer<typeof petProfile>;

export const petProfileUpdate = petProfile.partial();
export type PetProfileUpdate = z.infer<typeof petProfileUpdate>;

export const petSchema = z.object({
  id: botId,
  name,
  portrait,
  color,
  avatar: avatar.optional(),
  avatarColor: color.optional(),
  discordChannelName: storedChannelName,
  resolvedAgentId: shortId.nullable().optional(),
});
export type Pet = z.infer<typeof petSchema>;

const agentRef = z.object({
  kind: z.literal("agent"),
  id: shortId,
  hostId: shortId,
  key: z.string(),
});

const workspaceRef = z.object({
  id: shortId,
  hostId: shortId,
});

export const petRpc = defineRpc({
  name: "pets",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("create"), profile: petProfile }),
    z.object({ op: z.literal("update"), id: botId, profile: petProfileUpdate }),
    z.object({ op: z.literal("delete"), id: botId }),
    z.object({ op: z.literal("open"), id: botId }),
  ]),
  output: z.object({
    pets: z.array(petSchema).optional(),
    pet: petSchema.optional(),
    agent: agentRef.optional(),
    workspace: workspaceRef.optional(),
    error: z.string().optional(),
  }),
});

export const petChanges = defineSubscription({
  name: "pet-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

// Push to every Paseo client (phone via Expo). Called by VPS scripts (briefings, alerts)
// through the daemon client: invokePluginRpc("paseo-pets", "notify", input).
export const PUSH_BODY_MAX = 900;
export const notifyRpc = defineRpc({
  name: "notify",
  input: z.object({
    title: z.string().trim().min(1).max(120),
    body: z.string().max(20000),
    // Same key within 60 s is dropped by Paseo as a duplicate.
    key: z.string().min(1).max(200).optional(),
    // Optional bot channel (e.g. "claude"): tapping the push opens that bot's main chat.
    channel: channelNameInput.optional(),
  }),
  output: z.object({
    status: z.enum(["sent", "deduplicated", "rate_limited"]).optional(),
    error: z.string().optional(),
  }),
});

export function pushBody(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > PUSH_BODY_MAX ? trimmed.slice(0, PUSH_BODY_MAX - 1).trimEnd() + "…" : trimmed;
}
