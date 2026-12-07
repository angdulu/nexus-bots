import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAgent, useComposers, useRpc, useSubscription, type PluginComposer, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "../shared/briefings";
import { petChanges, petRpc, type Pet } from "../shared/pets";
import { TODOS_SCREEN_ID, countUrgentTodos, todoChanges, todosRpc } from "../shared/todos";
import { briefingsQueryKey, type BriefingsData } from "./briefings";
import { BotSettings } from "./settings";
import { todosQueryKey, type TodosData } from "./todos";
import { Label, Portrait, StatusBanner, row, type Theme } from "./ui";

// Messenger-style list: one full-width row per bot, sized to outweigh plain sidebar rows.
function rowMetrics(compact: boolean) {
  return compact
    ? { avatar: 44, minHeight: 60, nameSize: 16, settings: 32 }
    : { avatar: 38, minHeight: 52, nameSize: 14, settings: 28 };
}

function formatOpenError(code: string | undefined, bot: Pet): string {
  const ch = bot.discordChannelName ? `#${bot.discordChannelName}` : "channel";
  switch (code) {
    case "CHANNEL_NOT_CONFIGURED":
      return `Set a Discord channel in ${bot.name}'s settings first.`;
    case "CHANNEL_NOT_FOUND":
      return `No Paseo workspace found for ${ch}. Send a message in Discord first.`;
    case "CHANNEL_NO_MAIN_TAB":
      return `No active main chat in ${ch}. Send a message or run /new in Discord.`;
    case "INVALID_WORKING_DIRECTORY":
      return `Working directory for ${bot.name} is invalid. Check bot settings.`;
    case "PET_AGENT_UNAVAILABLE":
      return `No available provider/model found for ${bot.name}.`;
    case "PET_PROVIDER_UNAVAILABLE":
      return `Configured provider for ${bot.name} is unavailable.`;
    case "PET_MODEL_UNAVAILABLE":
      return `Configured model for ${bot.name} is unavailable.`;
    case "PET_THINKING_UNAVAILABLE":
      return `Configured thinking effort for ${bot.name} is unavailable.`;
    case "PET_MODE_UNAVAILABLE":
      return `Configured permission mode for ${bot.name} is unavailable.`;
    case "NOT_NATIVE_BOT":
      return `${bot.name} is not a Paseo-native bot.`;
    case "BOT_NOT_FOUND":
      return "Bot not found.";
    default:
      return code || "Could not open bot chat.";
  }
}

type BotState = { statusColor: string | null; unread: boolean };

// Paseo's own "finished, not yet viewed" attention flag doubles as the unread signal.
// It is a boolean (no message count); Paseo clears it when the chat is opened.
function useBotState(bot: Pet, hostId: string, theme: Theme): BotState {
  const agentId = bot.resolvedAgentId ?? "";
  const state = useAgent({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }, (agent) => ({
    status: agent.status,
    attentionReason: agent.attentionReason,
    requiresAttention: !agent.background && agent.requiresAttention,
  }));
  if (!agentId) return { statusColor: null, unread: false };
  const running = state?.status === "running" || state?.status === "initializing";
  const statusColor = state?.attentionReason === "permission"
    ? theme.colors.statusWarning
    : state?.requiresAttention && state.attentionReason === "error"
      ? theme.colors.statusDanger
      : running
        ? theme.colors.accent
        : null;
  const unread = Boolean(state?.requiresAttention && state.attentionReason === "finished");
  return { statusColor, unread };
}

function BotAvatar({ bot, size, theme, statusColor, backdrop }: {
  bot: Pet;
  size: number;
  theme: Theme;
  statusColor: string | null;
  backdrop: string;
}) {
  const dot = Math.round(size * 0.3);
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: theme.colors.surface2,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Portrait pet={bot} size={Math.round(size * 0.8)} />
      </View>
      {statusColor && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: dot,
            height: dot,
            borderRadius: dot / 2,
            backgroundColor: backdrop,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: dot - 4, height: dot - 4, borderRadius: (dot - 4) / 2, backgroundColor: statusColor }} />
        </View>
      )}
    </View>
  );
}

function UtilityRow({ theme, compact, active, count, icon, label, accessibilityCountLabel, onOpen }: {
  theme: Theme;
  compact: boolean;
  active: boolean;
  count: number;
  icon: string;
  label: string;
  accessibilityCountLabel: string;
  onOpen(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const m = rowMetrics(compact);
  const bg = active || hovered ? theme.colors.surface1 : "transparent";
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ ...row, gap: 4, borderRadius: 10, backgroundColor: bg, paddingRight: 4 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={count > 0 ? `${label}, ${count} ${accessibilityCountLabel}` : label}
        onPress={onOpen}
        style={({ pressed }) => ({
          ...row,
          flex: 1,
          gap: 12,
          minHeight: m.minHeight,
          paddingLeft: 8,
          paddingRight: 8,
          paddingVertical: 6,
          borderRadius: 10,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View
          accessible={false}
          style={{
            width: m.avatar,
            height: m.avatar,
            borderRadius: m.avatar / 2,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon
            name={icon}
            size={Math.round(m.avatar * 0.48)}
            color={count > 0 || active ? theme.colors.accent : theme.colors.foreground}
          />
        </View>
        <Text
          numberOfLines={1}
          style={{ flex: 1, color: theme.colors.foreground, fontSize: m.nameSize, fontWeight: count > 0 || active ? "700" : "600" }}
        >
          {label}
        </Text>
        {count > 0 && (
          <View
            accessible={false}
            style={{
              minWidth: 22,
              height: 22,
              paddingHorizontal: 6,
              borderRadius: 11,
              backgroundColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "700" }}>
              {count > 99 ? "99+" : String(count)}
            </Text>
          </View>
        )}
      </Pressable>
    </View>
  );
}

function BotRow({ bot, hostId, theme, compact, focusedComposer, touchLayout, onOpen, onSettings }: {
  bot: Pet;
  hostId: string;
  theme: Theme;
  compact: boolean;
  focusedComposer?: PluginComposer;
  touchLayout: boolean;
  onOpen(): void;
  onSettings(): void;
}) {
  const [botComposer] = useComposers({ agentId: bot.resolvedAgentId ?? "" });
  const active = Boolean(bot.resolvedAgentId && focusedComposer && botComposer === focusedComposer);
  const { statusColor, unread: rawUnread } = useBotState(bot, hostId, theme);
  const unread = rawUnread && !active;
  const [hovered, setHovered] = useState(false);
  const m = rowMetrics(compact);
  const bg = active || hovered ? theme.colors.surface1 : "transparent";
  const backdrop = bg === "transparent" ? theme.colors.surface0 : bg;
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ ...row, gap: 4, borderRadius: 10, backgroundColor: bg, paddingRight: 4 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={unread ? `${bot.name}, new reply` : bot.name}
        onPress={onOpen}
        style={({ pressed }) => ({
          ...row,
          flex: 1,
          gap: 12,
          minHeight: m.minHeight,
          paddingLeft: 8,
          paddingVertical: 6,
          borderRadius: 10,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <BotAvatar bot={bot} size={m.avatar} theme={theme} statusColor={statusColor} backdrop={backdrop} />
        <Text
          numberOfLines={1}
          style={{ flex: 1, color: theme.colors.foreground, fontSize: m.nameSize, fontWeight: unread || active ? "700" : "600" }}
        >
          {bot.name}
        </Text>
        {unread && (
          <View
            accessible={false}
            style={{ width: 10, height: 10, borderRadius: 5, marginRight: 4, backgroundColor: theme.colors.accent }}
          />
        )}
      </Pressable>
      <View style={{ width: m.settings, height: m.settings }}>
        {(touchLayout || hovered) && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${bot.name} settings`}
            hitSlop={6}
            onPress={onSettings}
            style={({ pressed }) => ({
              width: m.settings,
              height: m.settings,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Settings2" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
        )}
      </View>
    </View>
  );
}

export function BotsSidebar({ theme, host, layout, currentScreen, openScreen }: PluginSidebarItemProps) {
  const call = useRpc(petRpc);
  const callBriefings = useRpc(briefingsRpc);
  const callTodos = useRpc(todosRpc);
  const queryClient = useQueryClient();
  const [focusedComposer] = useComposers({ focused: true });
  const [modal, setModal] = useState<{ bot?: Pet } | null>(null);
  const [error, setError] = useState("");
  const latestOpen = useRef(0);

  const listQuery = useQuery({
    queryKey: ["paseo-pets", "list", host.id],
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return res.pets ?? [];
    },
  });

  const briefingsQuery = useQuery<BriefingsData>({
    queryKey: briefingsQueryKey(host.id),
    queryFn: async () => {
      const res = await callBriefings({ op: "list" });
      if (res.error) throw new Error(res.error);
      return { items: res.items ?? [], unread: res.unread ?? 0 };
    },
  });

  const todosQuery = useQuery<TodosData>({
    queryKey: todosQueryKey(host.id),
    queryFn: async () => {
      const res = await callTodos({ op: "list" });
      if (res.error) throw new Error(res.error);
      const todos = res.todos ?? [];
      return {
        todos,
        done: res.done ?? [],
        urgentCount: res.urgentCount ?? countUrgentTodos(todos),
      };
    },
  });

  useSubscription(petChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
  });

  useSubscription(briefingChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey: briefingsQueryKey(host.id) });
  });

  useSubscription(todoChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey: todosQueryKey(host.id) });
  });

  const bots = listQuery.data ?? [];
  const unreadBriefings = briefingsQuery.data?.unread ?? 0;
  const urgentTodos = todosQuery.data ? countUrgentTodos(todosQuery.data.todos) : 0;
  const briefingsActive = currentScreen?.screenId === BRIEFINGS_SCREEN_ID;
  const todosActive = currentScreen?.screenId === TODOS_SCREEN_ID;
  const touchLayout = layout.compact || layout.platform !== "web";

  async function handleOpen(bot: Pet) {
    const seq = ++latestOpen.current;
    setError("");
    try {
      const res = await call({ op: "open", id: bot.id });
      if (seq !== latestOpen.current) return;
      if (!res.error && !res.agent && res.workspace) {
        openScreen({ screenId: "open-chat", params: { workspaceId: res.workspace.id, serverId: res.workspace.hostId } });
        return;
      }
      if (res.error || !res.agent) {
        setError(formatOpenError(res.error, bot));
        return;
      }
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
      if (res.agent.id !== bot.resolvedAgentId) {
        void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
      }
    } catch (err) {
      if (seq === latestOpen.current) setError(err instanceof Error ? err.message : "Could not open bot chat.");
    }
  }

  return (
    <>
      <View style={{ marginTop: 8, paddingTop: 4, paddingBottom: 10, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
        <View style={{ ...row, justifyContent: "space-between", marginHorizontal: 8, minHeight: 34, paddingLeft: 8, paddingRight: 4, marginBottom: 2 }}>
          <Label theme={theme} muted size="caption">Bots</Label>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add bot"
            hitSlop={8}
            onPress={() => setModal({})}
            style={({ pressed }) => ({
              width: 28,
              height: 28,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {error !== "" && (
          <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>
            <StatusBanner theme={theme} text={error} />
          </View>
        )}

        {listQuery.isPending && (
          <View style={{ ...row, paddingHorizontal: 16, minHeight: 32 }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            <Label theme={theme} muted size="caption">Loading…</Label>
          </View>
        )}

        <View style={{ marginHorizontal: 8, gap: 2 }}>
          <UtilityRow
            theme={theme}
            compact={layout.compact}
            active={briefingsActive}
            count={unreadBriefings}
            icon="Inbox"
            label="Briefings"
            accessibilityCountLabel="unread"
            onOpen={() => openScreen({ screenId: BRIEFINGS_SCREEN_ID })}
          />
          <UtilityRow
            theme={theme}
            compact={layout.compact}
            active={todosActive}
            count={urgentTodos}
            icon="ListChecks"
            label="To-dos"
            accessibilityCountLabel="due today or overdue"
            onOpen={() => openScreen({ screenId: TODOS_SCREEN_ID })}
          />
          {bots.map((bot) => (
            <BotRow
              key={bot.id}
              bot={bot}
              hostId={host.id}
              theme={theme}
              compact={layout.compact}
              focusedComposer={focusedComposer}
              touchLayout={touchLayout}
              onOpen={() => void handleOpen(bot)}
              onSettings={() => setModal({ bot })}
            />
          ))}
        </View>
      </View>

      {modal && (
        <Modal
          open
          title={modal.bot ? modal.bot.name : "Add bot"}
          icon={modal.bot ? <Portrait pet={modal.bot} size={22} /> : undefined}
          onOpenChange={(open) => { if (!open) setModal(null); }}
        >
          <Modal.Content contentContainerStyle={{ paddingHorizontal: layout.compact ? 16 : 24, paddingVertical: 20 }}>
            <BotSettings
              key={modal.bot?.id ?? "new"}
              theme={theme}
              hostId={host.id}
              bot={modal.bot}
              onSaved={() => void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] })}
              onOpenAgent={(agent) => openScreen({ screenId: "open-chat", params: { agentId: agent.id, serverId: agent.hostId } })}
              onClose={() => setModal(null)}
            />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
