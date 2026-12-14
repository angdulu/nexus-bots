import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Switch, TextInput, View, type TextInputProps } from "react-native";
import {
  avatarPresetById,
  avatarSets,
  buildDropdownChoices,
  DEFAULT_BOT_CWD,
  defaultBotColor,
  botRpc,
  type AvatarId,
  type AvatarSetId,
  type Bot,
  type BotAgentConfig,
  type BotProfileInput,
} from "../shared/bots";
import { defaultAvatarColor } from "./avatar-svg";
import { ActionBar, Button, Label, Portrait, StatusBanner, row, wrapRow, type Theme } from "./ui";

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
  defaultBotColor,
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

export const errorMessages: Record<string, string> = {
  AGENT_UNAVAILABLE: "Active bot session is unavailable.",
  BOT_NOT_FOUND: "Bot not found.",
  INVALID_WORKING_DIRECTORY: "Working directory must be an existing absolute directory outside plugin data.",
  BOT_AGENT_UNAVAILABLE: "No available provider/model found for this directory.",
  BOT_PROVIDER_UNAVAILABLE: "Selected provider is unavailable.",
  BOT_MODEL_UNAVAILABLE: "Selected model is unavailable.",
  BOT_THINKING_UNAVAILABLE: "Selected thinking effort is unavailable for this model.",
  BOT_MODE_UNAVAILABLE: "Selected permission mode is unavailable.",
  ROLLOVER_BUSY: "Wait for the current turn or queued messages to finish before rolling over.",
  ROLLOVER_IN_PROGRESS: "A rollover is already running for this bot.",
  ROLLOVER_PERMISSION_PENDING: "Resolve the pending permission request before rolling over.",
  ROLLOVER_QUOTA_ERROR: "Provider quota or auth error during wrap-up. Current session was kept intact.",
  ROLLOVER_SUBAGENTS_ACTIVE: "Wait for active subagents to finish before rolling over.",
  ROLLOVER_WRAPUP_FAILED: "Wrap-up failed. Current session was kept intact.",
};

const settingRow = { ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 };

function Section({ theme, title, caption, children }: {
  theme: Theme;
  title?: string;
  caption?: string;
  children: ReactNode;
}) {
  return (
    <View style={{ gap: 6 }}>
      {title && (
        <View style={{ paddingHorizontal: 14 }}>
          <Label theme={theme} size="caption" muted strong>{title}</Label>
        </View>
      )}
      <View style={{ borderRadius: 12, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
        {children}
      </View>
      {caption && (
        <View style={{ paddingHorizontal: 14 }}>
          <Label theme={theme} size="caption" muted>{caption}</Label>
        </View>
      )}
    </View>
  );
}

function SettingsField({ theme, label, ...props }: TextInputProps & {
  theme: Theme;
  label: string;
}) {
  return (
    <View style={settingRow}>
      <Label theme={theme}>{label}</Label>
      <TextInput
        {...props}
        accessibilityLabel={label}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          flex: 1,
          minWidth: 0,
          color: theme.colors.foreground,
          fontSize: 14,
          paddingVertical: 4,
          textAlign: "right",
        }}
      />
    </View>
  );
}

function RolloverSwitch({ theme, value, disabled, onValueChange }: {
  theme: Theme;
  value: boolean;
  disabled: boolean;
  onValueChange(value: boolean): void;
}) {
  if (Platform.OS !== "ios") {
    return (
      <Switch
        accessibilityLabel="Auto-rollover"
        disabled={disabled}
        value={value}
        onValueChange={onValueChange}
        trackColor={{ true: theme.colors.statusSuccess }}
      />
    );
  }

  return (
    <Pressable
      accessibilityLabel="Auto-rollover"
      accessibilityRole="switch"
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      style={{ minHeight: 44, justifyContent: "center", opacity: disabled ? 0.5 : 1 }}
    >
      <View style={{
        width: 51,
        height: 31,
        borderRadius: 16,
        padding: 2,
        alignItems: value ? "flex-end" : "flex-start",
        backgroundColor: value ? "#34C759" : theme.colors.surface2,
      }}>
        <View style={{ width: 27, height: 27, borderRadius: 14, backgroundColor: "#FFFFFF" }} />
      </View>
    </Pressable>
  );
}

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
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityValue={{ text: current }}
        accessibilityState={{ expanded, disabled }}
        disabled={disabled}
        onPress={onToggle}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
          ...settingRow,
          backgroundColor: hovered || pressed ? theme.colors.surface2 : "transparent",
          opacity: disabled ? 0.5 : 1,
        })}
      >
        <Label theme={theme}>{label}</Label>
        <View style={{ flex: 1, minWidth: 0, alignItems: "flex-end" }}>
          <Label theme={theme} size="caption" muted numberOfLines={2}>{current}</Label>
        </View>
        <Icon name={expanded ? "ChevronUp" : "ChevronsUpDown"} size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {expanded && (
        <ScrollView
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
          style={{ maxHeight: 180, backgroundColor: theme.colors.surface0 }}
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
                  ...settingRow,
                  justifyContent: "space-between",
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

export function BotSettings({ theme, compact, hostId, bot, onSaved, onClose }: {
  theme: Theme;
  compact?: boolean;
  hostId: string;
  bot?: Bot;
  onSaved(): void;
  onClose(): void;
}) {
  const call = useRpc(botRpc);
  const [name, setName] = useState(bot?.name ?? "");
  const [cwd, setCwd] = useState(bot?.cwd ?? DEFAULT_BOT_CWD);
  const [agentConfig, setAgentConfig] = useState<BotAgentConfig | null>(bot?.agentConfig ?? null);
  const [rolePrompt, setRolePrompt] = useState(bot?.rolePrompt ?? "");
  const [rolloverEnabled, setRolloverEnabled] = useState(bot?.rollover?.enabled ?? false);
  const [openDropdown, setOpenDropdown] = useState<"provider" | "model" | "thinking" | "mode" | null>(null);
  // New bots start on the first character; a legacy bot without one keeps its old portrait until a character is picked.
  const [avatar, setAvatar] = useState<AvatarId | undefined>(bot ? bot.avatar : avatarSets[0].items[0].id);
  const [avatarColor, setAvatarColor] = useState<string | undefined>(bot?.avatarColor);
  const [activeSet, setActiveSet] = useState<AvatarSetId>(
    (bot?.avatar && avatarPresetById.get(bot.avatar)?.set) || avatarSets[0].id,
  );
  const [editingAvatar, setEditingAvatar] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const trimmedCwd = cwd.trim();
  const providersQuery = useQuery({
    queryKey: ["nexus-bots", "providers", hostId, trimmedCwd],
    enabled: trimmedCwd.length > 0,
    queryFn: async () => {
      const res = await call({ op: "agent-options", cwd: trimmedCwd });
      if (res.error) throw new Error(res.error);
      return res.agentOptions?.providers ?? [];
    },
  });

  const providerDetailsQuery = useQuery({
    queryKey: ["nexus-bots", "provider-details", hostId, trimmedCwd, agentConfig?.provider ?? ""],
    enabled: trimmedCwd.length > 0 && Boolean(agentConfig?.provider),
    queryFn: async () => {
      if (!agentConfig?.provider) return { models: [], modes: [] };
      const res = await call({ op: "agent-options", cwd: trimmedCwd, config: { provider: agentConfig.provider } });
      if (res.error) throw new Error(res.error);
      return {
        models: res.agentOptions?.models ?? [],
        modes: res.agentOptions?.modes ?? [],
      };
    },
  });

  const providers = providersQuery.data ?? [];
  const models = providerDetailsQuery.data?.models ?? [];
  const modes = providerDetailsQuery.data?.modes ?? [];
  const selectedModel = (agentConfig?.model ? models.find((item) => item.id === agentConfig.model) : undefined)
    ?? models.find((item) => item.isDefault)
    ?? models[0];
  const thinkingOptions = selectedModel?.thinkingOptions ?? [];
  const selectedAvatar = avatar ? avatarPresetById.get(avatar) : undefined;

  async function save() {
    if (!name.trim()) return setError("Name is required.");
    if (!trimmedCwd) return setError("Working directory is required.");
    setPending(true);
    setError("");
    try {
      const profile: BotProfileInput = {
        name: name.trim(),
        avatar: avatar ?? null,
        avatarColor: avatarColor ?? null,
        cwd: trimmedCwd,
        agentConfig,
        rolePrompt: rolePrompt.trim() || null,
        rollover: {
          enabled: rolloverEnabled,
        },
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

  const busy = pending;

  if (bot && confirmDelete) {
    return (
      <View style={{ gap: 16 }}>
        <Label theme={theme} strong>{`Remove ${bot.name}?`}</Label>
        <Label theme={theme} muted size="caption">
          This archives the bot’s active chat and keeps its memory and files.
        </Label>
        <StatusBanner theme={theme} text={error} />
        <ActionBar>
          <Button theme={theme} compact={compact} outline label="Cancel" disabled={busy} onPress={() => setConfirmDelete(false)} />
          <Button theme={theme} compact={compact} primary danger label="Remove" busy={pending} onPress={() => void remove()} />
        </ActionBar>
      </View>
    );
  }

  const providerChoices = buildDropdownChoices(
    providers.map((id) => ({ id, label: id })),
    "Automatic",
  );
  const modelChoices = buildDropdownChoices(models, "Provider default");
  const thinkingChoices = buildDropdownChoices(thinkingOptions, "Model default");
  const modeChoices = buildDropdownChoices(modes, "Full access");

  return (
    <View style={{ gap: compact ? 16 : 20 }}>
      <Section theme={theme}>
        <SettingsField theme={theme} label="Name" placeholder="Bot name" value={name} onChangeText={setName} editable={!busy} maxLength={80} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Avatar"
          accessibilityValue={{ text: selectedAvatar?.label ?? "Original" }}
          accessibilityState={{ expanded: editingAvatar }}
          disabled={busy}
          onPress={() => setEditingAvatar((open) => !open)}
          style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
            ...settingRow,
            backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
          })}
        >
          <View style={{ flex: 1 }}>
            <Label theme={theme}>Avatar</Label>
          </View>
          <Label theme={theme} size="caption" muted>{selectedAvatar?.label ?? "Original"}</Label>
          <Portrait
            pet={{
              portrait: bot?.portrait ?? "bean", color: bot?.color ?? defaultBotColor, avatar, avatarColor,
              look: editingAvatar ? undefined : bot?.look,
            }}
            size={28}
          />
          <Icon name={editingAvatar ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
        </Pressable>
        {editingAvatar && (
          <View style={{ gap: 12, paddingHorizontal: 14, paddingBottom: 12 }}>
            <View style={{ ...wrapRow, gap: 2 }}>
              {[undefined, ...swatchColors].map((swatch) => {
                const selected = swatch === undefined ? avatarColor === undefined : avatarColor?.toUpperCase() === swatch.toUpperCase();
                const fill = swatch ?? (avatar ? defaultAvatarColor(avatar) : theme.colors.surface2);
                return (
                  <Pressable
                    key={swatch ?? "original"}
                    accessibilityRole="button"
                    accessibilityLabel={swatch ? `Avatar color ${swatch}` : "Original avatar color"}
                    accessibilityState={{ selected, disabled: busy || !avatar }}
                    disabled={busy || !avatar}
                    onPress={() => setAvatarColor(swatch)}
                    style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center", opacity: avatar ? 1 : 0.4 }}
                  >
                    <View style={{
                      width: 26, height: 26, borderRadius: 13, borderWidth: 2,
                      borderColor: selected ? theme.colors.foreground : "transparent",
                      backgroundColor: fill, alignItems: "center", justifyContent: "center",
                    }}>
                      {swatch === undefined && <Icon name="RotateCcw" size={12} color={theme.colors.foreground} />}
                    </View>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ ...wrapRow, gap: 4 }}>
              {avatarSets.map((set) => {
                const selected = activeSet === set.id;
                return (
                  <Pressable
                    key={set.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    disabled={busy}
                    onPress={() => setActiveSet(set.id)}
                    style={{
                      minHeight: compact ? 44 : 32,
                      paddingHorizontal: 10,
                      borderRadius: 8,
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      justifyContent: "center",
                    }}
                  >
                    <Label theme={theme} size="caption" strong={selected} muted={!selected}>{avatarSetLabels[set.id]}</Label>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ ...wrapRow, gap: 4 }}>
              {(avatarSets.find((set) => set.id === activeSet) ?? avatarSets[0]).items.map((item) => {
                const selected = avatar === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected }}
                    disabled={busy}
                    onPress={() => setAvatar(item.id)}
                    style={{
                      width: 52, height: 52, borderRadius: 8,
                      backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      alignItems: "center", justifyContent: "center",
                    }}
                  >
                    <Portrait pet={{ portrait: "bean", color: defaultBotColor, avatar: item.id, avatarColor }} size={40} />
                    {selected && <View style={{ position: "absolute", top: 3, right: 3 }}>
                      <Icon name="Check" size={13} color={theme.colors.accent} />
                    </View>}
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}
      </Section>

      <Section theme={theme} title="Agent">
        <SettingsField
          theme={theme}
          label="Working directory"
          value={cwd}
          onChangeText={setCwd}
          editable={!busy}
          autoCapitalize="none"
          autoCorrect={false}
        />
        <Dropdown
          theme={theme}
          label="Provider"
          value={agentConfig?.provider ?? ""}
          choices={providerChoices}
          open={openDropdown === "provider"}
          disabled={busy || providersQuery.isPending}
          onToggle={() => setOpenDropdown((cur) => (cur === "provider" ? null : "provider"))}
          onSelect={(value) => {
            setAgentConfig(value ? { provider: value } : null);
            setOpenDropdown(null);
          }}
        />

        {agentConfig?.provider && (
          <>
            <Dropdown
              theme={theme}
              label="Model"
              value={agentConfig.model ?? ""}
              choices={modelChoices}
              open={openDropdown === "model"}
              disabled={busy || providerDetailsQuery.isPending}
              onToggle={() => setOpenDropdown((cur) => (cur === "model" ? null : "model"))}
              onSelect={(value) => {
                setAgentConfig((cur) => cur ? {
                  provider: cur.provider,
                  ...(value ? { model: value } : {}),
                  ...(cur.modeId ? { modeId: cur.modeId } : {}),
                } : cur);
                setOpenDropdown(null);
              }}
            />

            {thinkingOptions.length > 0 && (
              <Dropdown
                theme={theme}
                label="Thinking"
                value={agentConfig.thinkingOptionId ?? ""}
                choices={thinkingChoices}
                open={openDropdown === "thinking"}
                disabled={busy || providerDetailsQuery.isPending}
                onToggle={() => setOpenDropdown((cur) => (cur === "thinking" ? null : "thinking"))}
                onSelect={(value) => {
                  setAgentConfig((cur) => cur ? {
                    ...cur,
                    ...(value ? { thinkingOptionId: value } : { thinkingOptionId: undefined }),
                  } : cur);
                  setOpenDropdown(null);
                }}
              />
            )}

            {modes.length > 0 && (
              <Dropdown
                theme={theme}
                label="Permissions"
                value={agentConfig.modeId ?? ""}
                choices={modeChoices}
                open={openDropdown === "mode"}
                disabled={busy || providerDetailsQuery.isPending}
                onToggle={() => setOpenDropdown((cur) => (cur === "mode" ? null : "mode"))}
                onSelect={(value) => {
                  setAgentConfig((cur) => cur ? {
                    ...cur,
                    ...(value ? { modeId: value } : { modeId: undefined }),
                  } : cur);
                  setOpenDropdown(null);
                }}
              />
            )}
          </>
        )}
      </Section>
      {(providersQuery.isError || providerDetailsQuery.isError) && (
        <StatusBanner theme={theme} text={errorMessages[(providersQuery.error ?? providerDetailsQuery.error)?.message ?? ""] ?? "Could not load agent options."} />
      )}

      <Section theme={theme} title="Instructions">
        <TextInput
          accessibilityLabel="Instructions"
          placeholder="Optional instructions for this bot"
          placeholderTextColor={theme.colors.foregroundMuted}
          value={rolePrompt}
          onChangeText={setRolePrompt}
          editable={!busy}
          multiline
          maxLength={4000}
          style={{ paddingHorizontal: 14, paddingVertical: 12, minHeight: 64, fontSize: 14, color: theme.colors.foreground, textAlignVertical: "top" }}
        />
      </Section>

      <Section theme={theme} title="Session" caption="Start a fresh chat at the token threshold. Manual rollover and overflow recovery stay available when off.">
        <View style={{ ...settingRow, justifyContent: "space-between" }}>
          <Label theme={theme}>Auto-rollover</Label>
          <RolloverSwitch theme={theme} value={rolloverEnabled} disabled={busy} onValueChange={setRolloverEnabled} />
        </View>
      </Section>

      <StatusBanner theme={theme} text={error} />
      <ActionBar
        leading={bot && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => { setError(""); setConfirmDelete(true); }}
            style={{ justifyContent: "center", minHeight: compact ? 44 : 32, paddingHorizontal: 8 }}
          >
            <Label theme={theme} color={theme.colors.statusDanger}>Remove bot</Label>
          </Pressable>
        )}
      >
        <Button theme={theme} compact={compact} label="Cancel" disabled={busy} onPress={onClose} />
        <Button theme={theme} compact={compact} primary label={bot ? "Save" : "Add"} busy={pending} onPress={() => void save()} />
      </ActionBar>
    </View>
  );
}
