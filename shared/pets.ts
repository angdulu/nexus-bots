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

export const PET_ID_KEY = "paseo-pets.pet-id";
export const PET_HOST_KEY = "paseo-pets.host-id";
export const defaultPetColor = "#83CBAC";
export const portraitChoices = ["bean", "square", "cushion", "bun", "diamond", "arch", "riverStone", "pudding"] as const;

const portrait = z.enum(portraitChoices);
const avatar = z.enum(avatarPresetIds);
const petId = z.string().regex(/^[0-9a-f-]{36}$/);
const shortId = z.string().min(1).max(160);
const name = z.string().trim().min(1).max(80);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const workingDirectory = z.string().trim().min(1).max(4096);

export const petAgentConfig = z.object({
  provider: shortId,
  model: shortId.optional(),
  thinkingOptionId: shortId.optional(),
  modeId: shortId.optional(),
});
export type PetAgentConfig = z.infer<typeof petAgentConfig>;

export const petProfile = z.object({
  name,
  portrait: portrait.optional(),
  color: color.optional(),
  avatar: avatar.nullable().optional(),
  workingDirectory,
  agentConfig: petAgentConfig.nullable().optional(),
});
export type PetProfileInput = z.infer<typeof petProfile>;

export const petProfileUpdate = petProfile.partial();
export type PetProfileUpdate = z.infer<typeof petProfileUpdate>;

export const petSchema = z.object({
  id: petId,
  name,
  portrait,
  color,
  avatar: avatar.optional(),
  workingDirectory,
  agentConfig: petAgentConfig.nullable().optional(),
  workspaceId: shortId.nullable(),
  agentId: shortId.nullable(),
});
export type Pet = z.infer<typeof petSchema>;

const agentRef = z.object({
  kind: z.literal("agent"),
  id: shortId,
  hostId: shortId,
  key: z.string(),
});

const labeledOption = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
});

const agentOptions = z.object({
  providers: z.array(z.string()).optional(),
  models: z.array(labeledOption.extend({
    isDefault: z.boolean().optional(),
    thinkingOptions: z.array(labeledOption).optional(),
  })).optional(),
  modes: z.array(labeledOption).optional(),
});
export type PetAgentOptions = z.infer<typeof agentOptions>;

export const petRpc = defineRpc({
  name: "pets",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list") }),
    z.object({ op: z.literal("create"), profile: petProfile }),
    z.object({ op: z.literal("update"), id: petId, profile: petProfileUpdate }),
    z.object({ op: z.literal("delete"), id: petId }),
    z.object({ op: z.literal("open"), id: petId }),
    z.object({
      op: z.literal("agent-options"),
      workingDirectory: workingDirectory.optional(),
      config: petAgentConfig.optional(),
    }),
  ]),
  output: z.object({
    pets: z.array(petSchema).optional(),
    pet: petSchema.optional(),
    agent: agentRef.optional(),
    agentOptions: agentOptions.optional(),
    error: z.string().optional(),
  }),
});

export const petChanges = defineSubscription({
  name: "pet-changes",
  input: z.object({}),
  event: z.object({ changed: z.literal(true) }),
});

export type DropdownOption = { value: string; label: string };

export function buildDropdownChoices(
  items: readonly { id: string; label?: string }[],
  fallbackLabel: string,
): DropdownOption[] {
  const used = new Set<string>([fallbackLabel.trim().toLowerCase()]);
  const seenValues = new Set<string>([""]);
  const choices: DropdownOption[] = [{ value: "", label: fallbackLabel }];

  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.id || seenValues.has(item.id)) continue;
    const key = (item.label?.trim() || item.id).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (const item of items) {
    if (!item.id || seenValues.has(item.id)) continue;
    seenValues.add(item.id);
    const rawLabel = item.label?.trim() || item.id;
    const key = rawLabel.toLowerCase();
    const needsId = used.has(key) || (counts.get(key) ?? 0) > 1;
    let label = needsId && rawLabel.toLowerCase() !== item.id.toLowerCase()
      ? `${rawLabel} (${item.id})`
      : rawLabel;
    if (used.has(label.toLowerCase())) {
      label = `${rawLabel} (${item.id})`;
    }
    used.add(label.toLowerCase());
    choices.push({ value: item.id, label });
  }
  return choices;
}
