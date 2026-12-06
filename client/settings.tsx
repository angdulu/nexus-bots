import { useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, View } from "react-native";
import {
  avatarPresetById,
  avatarSets,
  defaultPetColor,
  normalizeChannelName,
  petRpc,
  portraitChoices,
  type AvatarId,
  type AvatarSetId,
  type Pet,
  type PetProfileInput,
} from "../shared/pets";
import { ActionBar, Button, Field, Label, Portrait, StatusBanner, row, wrapRow, type Theme } from "./ui";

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
  BOT_NOT_FOUND: "Bot not found.",
  CHANNEL_NOT_CONFIGURED: "Enter a Discord channel name.",
  CHANNEL_NOT_FOUND: "Discord channel workspace not found.",
  CHANNEL_NO_MAIN_TAB: "No active main chat in that Discord channel.",
};

export function BotSettings({ theme, bot, onSaved, onClose }: {
  theme: Theme;
  bot?: Pet;
  onSaved(): void;
  onClose(): void;
}) {
  const call = useRpc(petRpc);
  const [name, setName] = useState(bot?.name ?? "");
  const [channelName, setChannelName] = useState(bot?.discordChannelName ?? "");
  const [portrait, setPortrait] = useState<Pet["portrait"]>(bot?.portrait ?? "bean");
  const [color, setColor] = useState(bot?.color ?? defaultPetColor);
  const [avatar, setAvatar] = useState<AvatarId | undefined>(bot?.avatar);
  const [avatarMode, setAvatarMode] = useState<"character" | "custom">(!bot || bot.avatar ? "character" : "custom");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const selectedAvatar = avatar ? avatarPresetById.get(avatar) : undefined;

  async function save() {
    if (!name.trim()) return setError("Name is required.");
    const normalizedChannel = normalizeChannelName(channelName);
    if (!normalizedChannel) return setError("Discord channel name is required.");
    setPending(true);
    setError("");
    try {
      const normalizedAvatar = avatarMode === "character" ? (avatar ?? null) : null;
      const profile: PetProfileInput = {
        name: name.trim(),
        portrait,
        color,
        avatar: normalizedAvatar,
        discordChannelName: normalizedChannel,
      };
      const res = bot
        ? await call({ op: "update", id: bot.id, profile })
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
    if (!bot) return;
    setPending(true);
    setError("");
    try {
      const res = await call({ op: "delete", id: bot.id });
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

  if (bot && confirmDelete) {
    return (
      <View style={{ gap: 16 }}>
        <Label theme={theme} strong>{`Remove ${bot.name}?`}</Label>
        <Label theme={theme} muted size="caption">
          Removes this shortcut from the sidebar. Never deletes or archives the Discord channel or its chats.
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

      <View style={{ gap: 4 }}>
        <Field
          theme={theme}
          label="Discord channel"
          placeholder="e.g. claude"
          value={channelName}
          onChangeText={setChannelName}
          editable={!pending}
          autoCapitalize="none"
          autoCorrect={false}
          maxLength={100}
        />
        <Label theme={theme} muted size="caption">
          Channel name without #. Opens that channel&apos;s main chat; model and permissions stay managed in Discord /panel.
        </Label>
      </View>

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
            style={{ maxHeight: 220, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface0 }}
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

      <StatusBanner theme={theme} text={error} />

      <ActionBar
        leading={bot && (
          <Button theme={theme} label="Remove bot" icon="Trash2" iconOnly danger disabled={pending} onPress={() => setConfirmDelete(true)} />
        )}
      >
        <Button theme={theme} outline label="Cancel" disabled={pending} onPress={onClose} />
        <Button theme={theme} primary label={bot ? "Save" : "Add"} busy={pending} onPress={() => void save()} />
      </ActionBar>
    </View>
  );
}
