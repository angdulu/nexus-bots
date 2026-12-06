import { useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, View } from "react-native";
import {
  avatarPresetById,
  avatarSets,
  defaultPetColor,
  normalizeChannelName,
  petRpc,
  type AvatarId,
  type AvatarSetId,
  type Pet,
  type PetProfileInput,
} from "../shared/pets";
import { defaultAvatarColor } from "./avatar-svg";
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
  // New bots start on the first character; a legacy bot without one keeps its old portrait until a character is picked.
  const [avatar, setAvatar] = useState<AvatarId | undefined>(bot ? bot.avatar : avatarSets[0].items[0].id);
  const [avatarColor, setAvatarColor] = useState<string | undefined>(bot?.avatarColor);
  const [activeSet, setActiveSet] = useState<AvatarSetId>(
    (bot?.avatar && avatarPresetById.get(bot.avatar)?.set) || avatarSets[0].id,
  );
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
      const profile: PetProfileInput = {
        name: name.trim(),
        avatar: avatar ?? null,
        avatarColor: avatarColor ?? null,
        discordChannelName: normalizedChannel,
      };
      const res = bot
        ? await call({ op: "update", id: bot.id, profile })
        : await call({ op: "create", profile });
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

      <View style={{ gap: 10 }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Label theme={theme} strong size="caption">Avatar</Label>
          {selectedAvatar && (
            <Label theme={theme} muted size="caption">{`${avatarSetLabels[selectedAvatar.set]} · ${selectedAvatar.label}`}</Label>
          )}
        </View>

        <View style={{ ...row, gap: 14, alignItems: "center" }}>
          <View style={{ width: 76, height: 76, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, alignItems: "center", justifyContent: "center" }}>
            {avatar
              ? <Portrait pet={{ portrait: bot?.portrait ?? "bean", color: bot?.color ?? defaultPetColor, avatar, avatarColor }} size={64} />
              : bot && <Portrait pet={bot} size={64} />}
          </View>
          <View style={{ flex: 1, gap: 6 }}>
            <Label theme={theme} muted size="caption">Color</Label>
            <View style={{ ...wrapRow, gap: 4 }}>
              {[undefined, ...swatchColors].map((swatch) => {
                const selected = swatch === undefined ? avatarColor === undefined : avatarColor?.toUpperCase() === swatch.toUpperCase();
                const fill = swatch ?? (avatar ? defaultAvatarColor(avatar) : theme.colors.surface2);
                return (
                  <Pressable
                    key={swatch ?? "original"}
                    accessibilityRole="button"
                    accessibilityLabel={swatch ? `Color ${swatch}` : "Original color"}
                    accessibilityState={{ selected, disabled: pending || !avatar }}
                    disabled={pending || !avatar}
                    onPress={() => setAvatarColor(swatch)}
                    style={{
                      width: 30,
                      height: 30,
                      borderRadius: 15,
                      borderWidth: 2,
                      borderColor: selected ? theme.colors.foreground : "transparent",
                      alignItems: "center",
                      justifyContent: "center",
                      opacity: avatar ? 1 : 0.4,
                    }}
                  >
                    <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: fill, alignItems: "center", justifyContent: "center" }}>
                      {swatch === undefined && <Icon name="RotateCcw" size={12} color="#FFFFFF" />}
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>

        <View style={{ ...wrapRow, gap: 4 }}>
          {avatarSets.map((set) => {
            const selected = activeSet === set.id;
            return (
              <Pressable
                key={set.id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                disabled={pending}
                onPress={() => setActiveSet(set.id)}
                style={{
                  minHeight: 28,
                  paddingHorizontal: 10,
                  borderRadius: 14,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                  justifyContent: "center",
                }}
              >
                <Label theme={theme} size="caption" strong={selected} muted={!selected}>{avatarSetLabels[set.id]}</Label>
              </Pressable>
            );
          })}
        </View>

        <View style={{ ...wrapRow, gap: 6, padding: 8, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, backgroundColor: theme.colors.surface0 }}>
          {(avatarSets.find((set) => set.id === activeSet) ?? avatarSets[0]).items.map((item) => {
            const selected = avatar === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={`${avatarSetLabels[item.set]}: ${item.label}`}
                accessibilityState={{ selected }}
                disabled={pending}
                onPress={() => setAvatar(item.id)}
                style={{
                  width: 58,
                  height: 58,
                  borderRadius: 10,
                  borderWidth: 2,
                  borderColor: selected ? theme.colors.accent : "transparent",
                  backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Portrait pet={{ portrait: "bean", color: defaultPetColor, avatar: item.id, avatarColor }} size={44} />
                {selected && (
                  <View style={{ position: "absolute", top: 3, right: 3, width: 14, height: 14, borderRadius: 7, backgroundColor: theme.colors.accent, alignItems: "center", justifyContent: "center" }}>
                    <Icon name="Check" size={10} color={theme.colors.accentForeground} />
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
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
