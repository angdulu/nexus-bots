import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, View } from "react-native";
import {
  avatarPresetById,
  avatarSets,
  buildDropdownChoices,
  defaultPetColor,
  petRpc,
  portraitChoices,
  type AvatarId,
  type AvatarSetId,
  type Pet,
  type PetAgentConfig,
  type PetProfileInput,
} from "../shared/pets";
import { ActionBar, Button, Field, Label, Portrait, StatusBanner, row, wrapRow, type Theme } from "./ui";

const DEFAULT_WORKDIR = "/home/ubuntu/vault";

const avatarSetLabels: Record<AvatarSetId, string> = {
  bits: "Bits",
  classics: "Classics",
  helpers: "Helpers",
  "bitty-bots": "Bitty Bots",
  "pocket-curios": "Pocket Curios",
  hermes: "Hermes",
  shapes: "Shapes",
  thanksgiving: "Thanksgiving",
  christmas: "Christmas",
};

const swatchColors = [
  defaultPetColor,
  "#C8ADC4",
  "#FBA414",
  "#8ABCD1",
  "#EC9BAD",
  "#F0D695",
  "#B2CF87",
  "#2C9678",
  "#144A74",
  "#DAD4CB",
] as const;

const errorMessages: Record<string, string> = {
  PET_NOT_FOUND: "Pet not found.",
  INVALID_WORKING_DIRECTORY: "Working directory must be an existing absolute directory outside plugin data.",
  PET_AGENT_UNAVAILABLE: "No available provider/model found for this directory.",
  PET_PROVIDER_UNAVAILABLE: "Selected provider is unavailable.",
  PET_MODEL_UNAVAILABLE: "Selected model is unavailable.",
  PET_THINKING_UNAVAILABLE: "Selected thinking effort is unavailable for this model.",
  PET_MODE_UNAVAILABLE: "Selected permission mode is unavailable.",
};

function Dropdown({ theme, label, value, choices, open, onToggle, onSelect, disabled }: {
  theme: Theme;
  label: string;
  value: string;
  choices: readonly { value: string; label: string }[];
  open: boolean;
  onToggle(): void;
  onSelect(value: string): void;
  disabled?: boolean;
}) {
  const current = choices.find((choice) => choice.value === value)?.label ?? (value || choices[0]?.label || "—");
  const expanded = open && !disabled;
  return (
    <View style={{ gap: 4 }}>
      <Label theme={theme} strong size="caption">{label}</Label>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded, disabled }}
        disabled={disabled}
        onPress={onToggle}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
          ...row,
          justifyContent: "space-between",
          minHeight: 34,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: expanded ? theme.colors.accent : theme.colors.border,
          backgroundColor: hovered || pressed ? theme.colors.surface1 : theme.colors.surface0,
          opacity: disabled ? 0.5 : 1,
        })}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Label theme={theme} size="caption" numberOfLines={1}>{current}</Label>
        </View>
        <Icon name={expanded ? "ChevronUp" : "ChevronsUpDown"} size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {expanded && (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{
            maxHeight: 180,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          {choices.map((choice) => {
            const selected = choice.value === value;
            return (
              <Pressable
                key={choice.value || "__default__"}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => onSelect(choice.value)}
                style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
                  ...row,
                  justifyContent: "space-between",
                  minHeight: 34,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  backgroundColor: selected ? theme.colors.surface2 : hovered || pressed ? theme.colors.surface1 : "transparent",
                })}
              >
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Label theme={theme} size="caption" strong={selected} numberOfLines={1}>{choice.label}</Label>
                </View>
                {selected && <Icon name="Check" size={13} color={theme.colors.accent} />}
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </View>
  );
}

export function PetSettings({ theme, pet, onSaved, onClose }: {
  theme: Theme;
  pet?: Pet;
  onSaved(): void;
  onClose(): void;
}) {
  const call = useRpc(petRpc);
  const [name, setName] = useState(pet?.name ?? "");
  const [portrait, setPortrait] = useState<Pet["portrait"]>(pet?.portrait ?? "bean");
  const [color, setColor] = useState(pet?.color ?? defaultPetColor);
  const [avatar, setAvatar] = useState<AvatarId | undefined>(pet?.avatar);
  const [avatarMode, setAvatarMode] = useState<"character" | "custom">(!pet || pet.avatar ? "character" : "custom");
  const [workingDirectory, setWorkingDirectory] = useState(pet?.workingDirectory ?? DEFAULT_WORKDIR);
  const [agentConfig, setAgentConfig] = useState<PetAgentConfig | null>(pet?.agentConfig ?? null);
  const [openDropdown, setOpenDropdown] = useState<"provider" | "model" | "thinking" | "mode" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const trimmedDir = workingDirectory.trim();
  const providersQuery = useQuery({
    queryKey: ["paseo-pets", "providers", trimmedDir],
    queryFn: async () => {
      const res = await call({ op: "agent-options", workingDirectory: trimmedDir || undefined });
      if (res.error) throw new Error(res.error);
      return res.agentOptions?.providers ?? [];
    },
    retry: false,
  });

  const activeProvider = agentConfig?.provider;
  const optionsQuery = useQuery({
    queryKey: ["paseo-pets", "options", trimmedDir, activeProvider],
    enabled: Boolean(activeProvider),
    queryFn: async () => {
      const res = await call({
        op: "agent-options",
        workingDirectory: trimmedDir || undefined,
        config: activeProvider ? { provider: activeProvider } : undefined,
      });
      if (res.error) throw new Error(res.error);
      return res.agentOptions;
    },
    retry: false,
  });

  const providers = providersQuery.data ?? [];
  const models = optionsQuery.data?.models ?? [];
  const modes = optionsQuery.data?.modes ?? [];
  const selectedModel = models.find((item) => item.id === agentConfig?.model)
    ?? models.find((item) => item.isDefault)
    ?? models[0];
  const thinkingOptions = selectedModel?.thinkingOptions ?? [];
  const selectedAvatar = avatar ? avatarPresetById.get(avatar) : undefined;

  async function save() {
    if (!name.trim()) return setError("Name is required.");
    if (!trimmedDir) return setError("Working directory is required.");
    setPending(true);
    setError("");
    try {
      const normalizedAvatar = avatarMode === "character" ? (avatar ?? null) : null;
      const profile: PetProfileInput = {
        name: name.trim(),
        portrait,
        color,
        avatar: normalizedAvatar,
        workingDirectory: trimmedDir,
        agentConfig,
      };
      const res = pet
        ? await call({ op: "update", id: pet.id, profile })
        : await call({ op: "create", profile: { ...profile, ...(normalizedAvatar ? { avatar: normalizedAvatar } : { avatar: undefined }) } });
      if (res.error) {
        setError(errorMessages[res.error] ?? res.error);
        return;
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setPending(false);
    }
  }

  async function remove() {
    if (!pet) return;
    setPending(true);
    setError("");
    try {
      const res = await call({ op: "delete", id: pet.id });
      if (res.error) {
        setError(errorMessages[res.error] ?? res.error);
        return;
      }
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setPending(false);
    }
  }

  if (pet && confirmDelete) {
    return (
      <View style={{ gap: 16 }}>
        <Label theme={theme} strong>{`Remove ${pet.name}?`}</Label>
        <Label theme={theme} muted size="caption">
          Archives this pet&apos;s chat and background workspace. Never deletes files in its working directory.
        </Label>
        <StatusBanner theme={theme} text={error} />
        <ActionBar>
          <Button theme={theme} outline label="Cancel" disabled={pending} onPress={() => setConfirmDelete(false)} />
          <Button theme={theme} primary danger label="Remove" busy={pending} onPress={() => void remove()} />
        </ActionBar>
      </View>
    );
  }

  return (
    <View style={{ gap: 14 }}>
      <Field theme={theme} label="Name" placeholder="e.g. Opus" value={name} onChangeText={setName} editable={!pending} maxLength={80} />

      <Field
        theme={theme}
        label="Working directory"
        placeholder="/home/ubuntu/vault"
        value={workingDirectory}
        onChangeText={setWorkingDirectory}
        editable={!pending}
        autoCapitalize="none"
        autoCorrect={false}
      />

      <View style={{ gap: 8 }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Label theme={theme} strong size="caption">Avatar</Label>
          {avatarMode === "character" && selectedAvatar && (
            <Label theme={theme} muted size="caption">{`${avatarSetLabels[selectedAvatar.set]} · ${selectedAvatar.label}`}</Label>
          )}
        </View>
        <View style={{ ...row, gap: 4 }}>
          {(["character", "custom"] as const).map((mode) => {
            const selected = avatarMode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                disabled={pending}
                onPress={() => setAvatarMode(mode)}
                style={{
                  minHeight: 30,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                  justifyContent: "center",
                }}
              >
                <Label theme={theme} size="caption" strong={selected} muted={!selected}>
                  {mode === "character" ? "Character" : "Custom"}
                </Label>
              </Pressable>
            );
          })}
        </View>

        {avatarMode === "character" ? (
          <ScrollView
            nestedScrollEnabled
            style={{ maxHeight: 210, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface0 }}
            contentContainerStyle={{ padding: 8, gap: 10 }}
          >
            {avatarSets.map((set) => (
              <View key={set.id} style={{ gap: 6 }}>
                <Label theme={theme} muted strong size="caption">{avatarSetLabels[set.id]}</Label>
                <View style={{ ...wrapRow, gap: 4 }}>
                  {set.items.map((item) => {
                    const selected = avatar === item.id;
                    return (
                      <Pressable
                        key={item.id}
                        accessibilityRole="button"
                        accessibilityLabel={`${avatarSetLabels[set.id]}: ${item.label}`}
                        disabled={pending}
                        onPress={() => setAvatar(item.id)}
                        style={{
                          width: 46,
                          height: 46,
                          borderRadius: 8,
                          borderWidth: 2,
                          borderColor: selected ? theme.colors.accent : "transparent",
                          backgroundColor: selected ? theme.colors.surface2 : "transparent",
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Portrait pet={{ portrait, color, avatar: item.id }} size={32} />
                        {selected && (
                          <View style={{ position: "absolute", top: 2, right: 2, width: 13, height: 13, borderRadius: 7, backgroundColor: theme.colors.accent, alignItems: "center", justifyContent: "center" }}>
                            <Icon name="Check" size={10} color={theme.colors.accentForeground} />
                          </View>
                        )}
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ))}
          </ScrollView>
        ) : (
          <View style={{ gap: 10 }}>
            <View style={{ ...wrapRow, gap: 4 }}>
              {portraitChoices.map((choice) => {
                const selected = choice === portrait;
                return (
                  <Pressable
                    key={choice}
                    accessibilityRole="button"
                    disabled={pending}
                    onPress={() => setPortrait(choice)}
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 8,
                      borderWidth: 2,
                      borderColor: selected ? theme.colors.accent : "transparent",
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Portrait pet={{ portrait: choice, color }} size={30} />
                  </Pressable>
                );
              })}
            </View>
            <View style={{ ...wrapRow, gap: 6 }}>
              {swatchColors.map((swatch) => {
                const selected = color.toUpperCase() === swatch.toUpperCase();
                return (
                  <Pressable
                    key={swatch}
                    accessibilityRole="button"
                    disabled={pending}
                    onPress={() => setColor(swatch)}
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 14,
                      borderWidth: 2,
                      borderColor: selected ? theme.colors.foreground : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: swatch }} />
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}
      </View>

      <View style={{ gap: 10, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>
        <Label theme={theme} strong size="caption">Model</Label>
        {providersQuery.isPending ? (
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        ) : (
          <>
            <Dropdown
              theme={theme}
              label="Provider"
              value={agentConfig?.provider ?? ""}
              disabled={pending}
              open={openDropdown === "provider"}
              onToggle={() => setOpenDropdown((cur) => (cur === "provider" ? null : "provider"))}
              choices={buildDropdownChoices(providers.map((p) => ({ id: p, label: p })), "Host default")}
              onSelect={(provider) => {
                setAgentConfig(provider ? { provider } : null);
                setOpenDropdown(null);
              }}
            />
            {agentConfig && optionsQuery.isPending && <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />}
            {agentConfig && models.length > 0 && (
              <Dropdown
                theme={theme}
                label="Model"
                value={agentConfig.model ?? ""}
                disabled={pending}
                open={openDropdown === "model"}
                onToggle={() => setOpenDropdown((cur) => (cur === "model" ? null : "model"))}
                choices={buildDropdownChoices(models, "Provider default")}
                onSelect={(model) => {
                  setAgentConfig({ ...agentConfig, model: model || undefined, thinkingOptionId: undefined });
                  setOpenDropdown(null);
                }}
              />
            )}
            {agentConfig && thinkingOptions.length > 0 && (
              <Dropdown
                theme={theme}
                label="Thinking"
                value={agentConfig.thinkingOptionId ?? ""}
                disabled={pending}
                open={openDropdown === "thinking"}
                onToggle={() => setOpenDropdown((cur) => (cur === "thinking" ? null : "thinking"))}
                choices={buildDropdownChoices(thinkingOptions, "Model default")}
                onSelect={(thinkingOptionId) => {
                  setAgentConfig({ ...agentConfig, thinkingOptionId: thinkingOptionId || undefined });
                  setOpenDropdown(null);
                }}
              />
            )}
            {agentConfig && modes.length > 0 && (
              <Dropdown
                theme={theme}
                label="Permissions"
                value={agentConfig.modeId ?? ""}
                disabled={pending}
                open={openDropdown === "mode"}
                onToggle={() => setOpenDropdown((cur) => (cur === "mode" ? null : "mode"))}
                choices={buildDropdownChoices(modes, "Provider default")}
                onSelect={(modeId) => {
                  setAgentConfig({ ...agentConfig, modeId: modeId || undefined });
                  setOpenDropdown(null);
                }}
              />
            )}
          </>
        )}
      </View>

      <StatusBanner theme={theme} text={error} />

      <ActionBar
        leading={pet && (
          <Button theme={theme} label="Remove pet" icon="Trash2" iconOnly danger disabled={pending} onPress={() => setConfirmDelete(true)} />
        )}
      >
        <Button theme={theme} outline label="Cancel" disabled={pending} onPress={onClose} />
        <Button theme={theme} primary label={pet ? "Save" : "Add"} busy={pending} onPress={() => void save()} />
      </ActionBar>
    </View>
  );
}
