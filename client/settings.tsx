import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, ScrollView, View } from "react-native";
import {
  avatarPresetById,
  avatarSets,
  buildDropdownChoices,
  DEFAULT_BOT_CWD,
  defaultPetColor,
  normalizeChannelName,
  petRpc,
  type AvatarId,
  type AvatarSetId,
  type BotMode,
  type Pet,
  type PetAgentConfig,
  type PetProfileInput,
} from "../shared/pets";
import { defaultAvatarColor } from "./avatar-svg";
import { ActionBar, Button, Field, FormLabel, Label, Portrait, StatusBanner, row, wrapRow, type Theme } from "./ui";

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

export const errorMessages: Record<string, string> = {
  AGENT_UNAVAILABLE: "Active bot session is unavailable.",
  BOT_NOT_FOUND: "Bot not found.",
  CHANNEL_NOT_CONFIGURED: "Enter a Discord channel name.",
  CHANNEL_NOT_FOUND: "Discord channel workspace not found.",
  CHANNEL_NO_MAIN_TAB: "No active main chat in that Discord channel.",
  NOT_NATIVE_BOT: "Session rollover is only available for Paseo-native bots.",
  INVALID_WORKING_DIRECTORY: "Working directory must be an existing absolute directory outside plugin data.",
  PET_AGENT_UNAVAILABLE: "No available provider/model found for this directory.",
  PET_PROVIDER_UNAVAILABLE: "Selected provider is unavailable.",
  PET_MODEL_UNAVAILABLE: "Selected model is unavailable.",
  PET_THINKING_UNAVAILABLE: "Selected thinking effort is unavailable for this model.",
  PET_MODE_UNAVAILABLE: "Selected permission mode is unavailable.",
  ROLLOVER_BUSY: "Wait for the current turn or queued messages to finish before rolling over.",
  ROLLOVER_IN_PROGRESS: "A rollover is already running for this bot.",
  ROLLOVER_PERMISSION_PENDING: "Resolve the pending permission request before rolling over.",
  ROLLOVER_QUOTA_ERROR: "Provider quota or auth error during wrap-up. Current session was kept intact.",
  ROLLOVER_SUBAGENTS_ACTIVE: "Wait for active subagents to finish before rolling over.",
  ROLLOVER_WRAPUP_FAILED: "Wrap-up failed. Current session was kept intact.",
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
    <View style={{ gap: 8 }}>
      <FormLabel theme={theme}>{label}</FormLabel>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded, disabled }}
        disabled={disabled}
        onPress={onToggle}
        style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
          ...row,
          justifyContent: "space-between",
          minHeight: 32,
          paddingHorizontal: 12,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: expanded ? theme.colors.accent : hovered || pressed ? theme.colors.foregroundMuted : theme.colors.border,
          backgroundColor: theme.colors.surface2,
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
            borderRadius: 8,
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
                  minHeight: 32,
                  paddingHorizontal: 12,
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

export function BotSettings({ theme, compact, hostId, bot, onSaved, onOpenAgent, onClose }: {
  theme: Theme;
  compact?: boolean;
  hostId: string;
  bot?: Pet;
  onSaved(): void;
  onOpenAgent?(agent: { id: string; hostId: string }): void;
  onClose(): void;
}) {
  const call = useRpc(petRpc);
  const [name, setName] = useState(bot?.name ?? "");
  const [mode, setMode] = useState<BotMode>(bot?.mode ?? "discord");
  const [channelName, setChannelName] = useState(bot?.discordChannelName ?? "");
  const [cwd, setCwd] = useState(bot?.cwd ?? DEFAULT_BOT_CWD);
  const [agentConfig, setAgentConfig] = useState<PetAgentConfig | null>(bot?.agentConfig ?? null);
  const [rolePrompt, setRolePrompt] = useState(bot?.rolePrompt ?? "");
  const [rolloverEnabled, setRolloverEnabled] = useState(bot?.rollover?.enabled ?? true);
  const [openDropdown, setOpenDropdown] = useState<"provider" | "model" | "thinking" | "mode" | null>(null);
  // New bots start on the first character; a legacy bot without one keeps its old portrait until a character is picked.
  const [avatar, setAvatar] = useState<AvatarId | undefined>(bot ? bot.avatar : avatarSets[0].items[0].id);
  const [avatarColor, setAvatarColor] = useState<string | undefined>(bot?.avatarColor);
  const [activeSet, setActiveSet] = useState<AvatarSetId>(
    (bot?.avatar && avatarPresetById.get(bot.avatar)?.set) || avatarSets[0].id,
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pending, setPending] = useState(false);
  const [rotatingAction, setRotatingAction] = useState<"reset" | "rollover" | null>(null);
  const [error, setError] = useState("");

  const trimmedCwd = cwd.trim();
  const providersQuery = useQuery({
    queryKey: ["paseo-pets", "providers", hostId, trimmedCwd],
    enabled: mode === "native" && trimmedCwd.length > 0,
    queryFn: async () => {
      const res = await call({ op: "agent-options", cwd: trimmedCwd });
      if (res.error) throw new Error(res.error);
      return res.agentOptions?.providers ?? [];
    },
  });

  const providerDetailsQuery = useQuery({
    queryKey: ["paseo-pets", "provider-details", hostId, trimmedCwd, agentConfig?.provider ?? ""],
    enabled: mode === "native" && trimmedCwd.length > 0 && Boolean(agentConfig?.provider),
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

  function handleModeChange(nextMode: BotMode) {
    setMode(nextMode);
    setOpenDropdown(null);
    setError("");
    if (nextMode === "native" && !agentConfig && bot?.liveAgentConfig) {
      setAgentConfig({ ...bot.liveAgentConfig });
    }
  }

  async function save() {
    if (!name.trim()) return setError("Name is required.");
    const normalizedChannel = normalizeChannelName(channelName);
    if (mode === "discord" && !normalizedChannel) return setError("Discord channel name is required.");
    if (mode === "native" && !trimmedCwd) return setError("Working directory is required.");
    setPending(true);
    setError("");
    try {
      const profile: PetProfileInput = {
        name: name.trim(),
        avatar: avatar ?? null,
        avatarColor: avatarColor ?? null,
        mode,
        discordChannelName: normalizedChannel,
        cwd: trimmedCwd || DEFAULT_BOT_CWD,
        agentConfig: mode === "native" ? agentConfig : undefined,
        rolePrompt: rolePrompt.trim() ? rolePrompt.trim() : null,
        ...(mode === "native"
          ? {
            rollover: {
              enabled: rolloverEnabled,
              lastRolledOverAt: bot?.rollover?.lastRolledOverAt ?? null,
            },
          }
          : {}),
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

  async function handleRotateSession(wrapUp: boolean) {
    if (!bot || bot.mode !== "native") return;
    setRotatingAction(wrapUp ? "rollover" : "reset");
    setError("");
    try {
      const res = await call({ op: "newSession", id: bot.id, ...(wrapUp ? { wrapUp: true } : {}) });
      if (res.error || !res.agent) {
        setError(errorMessages[res.error ?? ""] ?? res.error ?? (wrapUp ? "Could not roll over session." : "Could not start a new session."));
        return;
      }
      onSaved();
      onClose();
      onOpenAgent?.({ id: res.agent.id, hostId: res.agent.hostId });
    } catch (err) {
      setError(err instanceof Error ? err.message : (wrapUp ? "Could not roll over session." : "Could not start a new session."));
    } finally {
      setRotatingAction(null);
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

  const rotating = rotatingAction !== null;
  const busy = pending || rotating;

  if (bot && confirmDelete) {
    return (
      <View style={{ gap: 16 }}>
        <Label theme={theme} strong>{`Remove ${bot.name}?`}</Label>
        <Label theme={theme} muted size="caption">
          {bot.mode === "native"
            ? "Archives this bot's active chat and background workspace. Never deletes files in its working directory or memory."
            : "Removes this shortcut from the sidebar. Never deletes or archives the Discord channel or its chats."}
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
    "Auto (default provider)",
  );
  const modelChoices = buildDropdownChoices(models, "Provider default");
  const thinkingChoices = buildDropdownChoices(thinkingOptions, "Model default");
  const modeChoices = buildDropdownChoices(modes, "Full access (default)");

  return (
    <View style={{ gap: 14 }}>
      <Field theme={theme} label="Name" placeholder="e.g. Opus" value={name} onChangeText={setName} editable={!busy} maxLength={80} />

      <View style={{ gap: 8 }}>
        <FormLabel theme={theme}>Mode</FormLabel>
        <View style={{ ...row, gap: 6 }}>
          {([
            { id: "discord", label: "Discord channel" },
            { id: "native", label: "Paseo native" },
          ] as const).map((choice) => {
            const selected = mode === choice.id;
            return (
              <Pressable
                key={choice.id}
                accessibilityRole="tab"
                accessibilityState={{ selected, disabled: busy }}
                disabled={busy}
                onPress={() => handleModeChange(choice.id)}
                style={{
                  flex: 1,
                  minHeight: 32,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Label theme={theme} size="caption" strong={selected} muted={!selected}>{choice.label}</Label>
              </Pressable>
            );
          })}
        </View>
        {bot && bot.mode === "discord" && mode === "native" && (
          <Label theme={theme} muted size="caption">
            Leaves the Discord workspace untouched. Creates a Paseo-native chat on next open; switch back any time.
          </Label>
        )}
      </View>

      {mode === "discord" ? (
        <View style={{ gap: 4 }}>
          <Field
            theme={theme}
            label="Discord channel"
            placeholder="e.g. claude"
            value={channelName}
            onChangeText={setChannelName}
            editable={!busy}
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={100}
          />
          <Label theme={theme} muted size="caption">
            Channel name without #. Opens that channel&apos;s main chat; model and permissions stay managed in Discord /panel.
          </Label>
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          <Field
            theme={theme}
            label="Working directory"
            placeholder={DEFAULT_BOT_CWD}
            value={cwd}
            onChangeText={setCwd}
            editable={!busy}
            autoCapitalize="none"
            autoCorrect={false}
          />

          <View style={{ gap: 8, padding: 12, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Label theme={theme} strong size="caption">Model settings</Label>
              {(providersQuery.isFetching || providerDetailsQuery.isFetching) && (
                <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
              )}
            </View>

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
                    label="Permission mode"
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
          </View>

          <Field
            theme={theme}
            label="Role prompt (optional)"
            placeholder="Optional persona or standing role instructions"
            value={rolePrompt}
            onChangeText={setRolePrompt}
            editable={!busy}
            multiline
            maxLength={4000}
          />

          <View style={{ ...row, justifyContent: "space-between", padding: 12, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
            <View style={{ flex: 1, gap: 2 }}>
              <Label theme={theme} strong size="caption">Auto-rollover</Label>
              <Label theme={theme} muted size="caption">
                Saves memory and starts a fresh session when context nears the limit (78% / 200k tokens).
              </Label>
            </View>
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="Auto-rollover"
              accessibilityState={{ checked: rolloverEnabled, disabled: busy }}
              disabled={busy}
              onPress={() => setRolloverEnabled((cur) => !cur)}
              style={{
                minWidth: 52,
                minHeight: 30,
                paddingHorizontal: 10,
                borderRadius: 15,
                borderWidth: 1,
                borderColor: rolloverEnabled ? theme.colors.accent : theme.colors.border,
                backgroundColor: rolloverEnabled ? theme.colors.accent : theme.colors.surface0,
                alignItems: "center",
                justifyContent: "center",
                opacity: busy ? 0.5 : 1,
              }}
            >
              <Label
                theme={theme}
                size="caption"
                strong
                color={rolloverEnabled ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              >
                {rolloverEnabled ? "On" : "Off"}
              </Label>
            </Pressable>
          </View>

          {bot && bot.mode === "native" && (
            <View style={{ gap: 10, padding: 12, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface1 }}>
              <View style={{ gap: 2 }}>
                <Label theme={theme} strong size="caption">Session</Label>
                <Label theme={theme} muted size="caption">
                  Wrap up saves memory + recent turns before opening a fresh chat; New session resets immediately.
                </Label>
              </View>
              <View style={{ ...wrapRow, gap: 8 }}>
                <Button
                  theme={theme}
                  compact={compact}
                  primary
                  label="Wrap up & roll over"
                  icon="ArrowRight"
                  busy={rotatingAction === "rollover"}
                  disabled={pending || rotatingAction === "reset"}
                  onPress={() => void handleRotateSession(true)}
                />
                <Button
                  theme={theme}
                  compact={compact}
                  label="New session"
                  icon="RotateCcw"
                  busy={rotatingAction === "reset"}
                  disabled={pending || rotatingAction === "rollover"}
                  onPress={() => void handleRotateSession(false)}
                />
              </View>
            </View>
          )}
        </View>
      )}

      <View style={{ gap: 10 }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <FormLabel theme={theme}>Avatar</FormLabel>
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
          <View style={{ flex: 1, gap: 8 }}>
            <FormLabel theme={theme}>Color</FormLabel>
            <View style={{ ...wrapRow, gap: 4 }}>
              {[undefined, ...swatchColors].map((swatch) => {
                const selected = swatch === undefined ? avatarColor === undefined : avatarColor?.toUpperCase() === swatch.toUpperCase();
                const fill = swatch ?? (avatar ? defaultAvatarColor(avatar) : theme.colors.surface2);
                return (
                  <Pressable
                    key={swatch ?? "original"}
                    accessibilityRole="button"
                    accessibilityLabel={swatch ? `Color ${swatch}` : "Original color"}
                    accessibilityState={{ selected, disabled: busy || !avatar }}
                    disabled={busy || !avatar}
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
                disabled={busy}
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

        <View style={{ ...wrapRow, gap: 6, padding: 8, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 12, backgroundColor: theme.colors.surface0 }}>
          {(avatarSets.find((set) => set.id === activeSet) ?? avatarSets[0]).items.map((item) => {
            const selected = avatar === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={`${avatarSetLabels[item.set]}: ${item.label}`}
                accessibilityState={{ selected }}
                disabled={busy}
                onPress={() => setAvatar(item.id)}
                style={{
                  width: 58,
                  height: 58,
                  borderRadius: 8,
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
          <Button theme={theme} compact={compact} label="Remove bot" icon="Trash2" iconOnly danger disabled={busy} onPress={() => setConfirmDelete(true)} />
        )}
      >
        <Button theme={theme} compact={compact} outline label="Cancel" disabled={busy} onPress={onClose} />
        <Button theme={theme} compact={compact} primary label={bot ? "Save" : "Add"} busy={pending} disabled={rotating} onPress={() => void save()} />
      </ActionBar>
    </View>
  );
}
