import { memo, useCallback, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useAgent,
  useComposers,
  useRpc,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, SidebarRow } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View, type ViewStyle } from "react-native";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "../shared/briefings";
import { petChanges, petRpc, type Pet } from "../shared/pets";
import { TODOS_SCREEN_ID, classifyTodoDue, countUrgentTodos, todoChanges, todosRpc } from "../shared/todos";
import { briefingsQueryKey, type BriefingsData } from "./briefings";
import { BotSettings, errorMessages } from "./settings";
import { todosQueryKey, type TodosData } from "./todos";
import { Label, Portrait, StatusBanner, row, type Theme } from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";
import { claimPopoverAnchor, contextMenuProps } from "./web";

export function petsListQueryKey(hostId: string) {
  return ["paseo-pets", "list", hostId] as const;
}


// Messenger-style list: one full-width row per bot, sized to outweigh plain sidebar rows.
function rowMetrics(compact: boolean) {
  return compact
    ? { avatar: 44, minHeight: 60, nameSize: 16 }
    : { avatar: 38, minHeight: 52, nameSize: 14 };
}

function formatBotError(code: string | undefined, bot: Pet): string {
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
    case "NOT_NATIVE_BOT":
      return `${bot.name} is not a Paseo-native bot.`;
    default:
      return (code && errorMessages[code]) || code || "Something went wrong.";
  }
}

type BotState = { statusColor: string | null; unread: boolean };

// Paseo's own "finished, not yet viewed" attention flag doubles as the unread signal.
// It is a boolean (no message count); Paseo clears it when the chat is opened.
function useBotState(agentId: string, hostId: string, theme: Theme): BotState {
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

const BotAvatar = memo(function BotAvatar({ bot, size, theme, statusColor, backdrop }: {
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
});

type BotRowViewProps = {
  bot: Pet;
  theme: Theme;
  compact: boolean;
  hoverMenu: boolean;
  active: boolean;
  unread: boolean;
  busy: boolean;
  statusColor: string | null;
  onOpen(bot: Pet): void;
  onMenu(bot: Pet): void;
  registerAnchor(botId: string, node: unknown): void;
};

// An invisible kit SidebarRow over the top of a bot row: the popover anchor (see claimPopoverAnchor).
// `visibility` also drops it from the tab order and the accessibility tree; it still measures.
const ANCHOR_PROXY_STYLE = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  opacity: 0,
  visibility: "hidden",
} as unknown as ViewStyle;
const noop = () => {};

const BotAnchorProxy = memo(function BotAnchorProxy({ botId, label, registerAnchor }: {
  botId: string;
  label: string;
  registerAnchor(botId: string, node: unknown): void;
}) {
  const ref = useCallback((node: View | null) => registerAnchor(botId, node), [botId, registerAnchor]);
  return (
    <View ref={ref} pointerEvents="none" aria-hidden style={ANCHOR_PROXY_STYLE}>
      <SidebarRow id={`anchor-${botId}`} label={label} onPress={noop} />
    </View>
  );
});

// Pure view: re-renders only when one of its primitive props changes.
const BotRowView = memo(function BotRowView({ bot, theme, compact, hoverMenu, active, unread, busy, statusColor, onOpen, onMenu, registerAnchor }: BotRowViewProps) {
  const [hovered, setHovered] = useState(false);
  const m = rowMetrics(compact);
  const bg = active || hovered ? theme.colors.surface1 : "transparent";
  const backdrop = bg === "transparent" ? theme.colors.surface0 : bg;
  return (
    <View
      {...contextMenuProps(() => onMenu(bot))}
      onPointerEnter={hoverMenu ? () => setHovered(true) : undefined}
      onPointerLeave={hoverMenu ? () => setHovered(false) : undefined}
      style={{ ...row, gap: 4, borderRadius: 8, backgroundColor: bg, paddingRight: 8 }}
    >
      {hoverMenu && <BotAnchorProxy botId={bot.id} label={bot.name} registerAnchor={registerAnchor} />}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={unread ? `${bot.name}, new reply` : bot.name}
        accessibilityHint="Long-press for settings and session actions"
        accessibilityActions={[{ name: "longpress", label: "Bot actions" }]}
        onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "longpress") onMenu(bot); }}
        onPress={() => onOpen(bot)}
        onLongPress={() => onMenu(bot)}
        delayLongPress={350}
        style={({ pressed }) => ({
          ...row,
          flex: 1,
          gap: 12,
          minHeight: m.minHeight,
          paddingLeft: 8,
          paddingVertical: 6,
          borderRadius: 8,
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
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        ) : unread ? (
          <View accessible={false} style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: theme.colors.accent }} />
        ) : null}
      </Pressable>
      {hoverMenu && hovered && !busy && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${bot.name} actions`}
          hitSlop={6}
          onPress={() => onMenu(bot)}
          style={({ pressed }) => ({
            width: 24,
            height: 24,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
          })}
        >
          <Icon name="Ellipsis" size={16} color={theme.colors.foregroundMuted} />
        </Pressable>
      )}
    </View>
  );
});

// Owns the fast-changing subscriptions (composer focus, agent status) so that keystrokes or
// streaming tokens re-render only this thin wrapper; BotRowView bails out unless a value changed.
function BotRow(props: Omit<BotRowViewProps, "active" | "unread" | "statusColor"> & { hostId: string }) {
  const { bot, hostId, theme } = props;
  const agentId = bot.resolvedAgentId ?? "";
  const [botComposer] = useComposers({ agentId });
  const [focusedComposer] = useComposers({ focused: true });
  const active = Boolean(agentId && focusedComposer && botComposer === focusedComposer);
  const { statusColor, unread } = useBotState(agentId, hostId, theme);
  return (
    <BotRowView
      bot={bot}
      theme={theme}
      compact={props.compact}
      hoverMenu={props.hoverMenu}
      busy={props.busy}
      onOpen={props.onOpen}
      onMenu={props.onMenu}
      registerAnchor={props.registerAnchor}
      active={active}
      unread={unread && !active}
      statusColor={statusColor}
    />
  );
}

// The host wraps popover content in 12pt padding (plugins/popover.tsx PluginPopoverContent).
// A menu cancels it and uses Paseo's own menu page geometry instead: 4pt vertical and side insets.
const HOST_POPOVER_PADDING = 12;
const MENU_INSET = 4;

function MenuItem({ theme, compact, icon, label, onPress, danger }: {
  theme: Theme;
  compact: boolean;
  icon: string;
  label: string;
  onPress(): void;
  danger?: boolean;
}) {
  const tint = danger ? theme.colors.statusDanger : theme.colors.foreground;
  // Paseo's menu row (components/ui/menu/menu-item.tsx `item`): 28pt (44 touch) tall, inset 4,
  // padding 8 + 1 border, radius 6, 14pt label on an 18pt line.
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        ...row,
        gap: 8,
        minHeight: compact ? 44 : 28,
        marginHorizontal: MENU_INSET,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderWidth: 1,
        borderColor: "transparent",
        borderRadius: 6,
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
      })}
    >
      <Icon name={icon} size={16} color={danger ? tint : theme.colors.foregroundMuted} />
      <Text style={{ color: tint, fontSize: 14, lineHeight: 18 }}>{label}</Text>
    </Pressable>
  );
}

type BotAction = "settings" | "newSession" | "rollover";

function makeBotMenu(bot: Pet, onAction: (bot: Pet, action: BotAction) => void) {
  return function BotMenu({ theme, layout, close }: PluginPopoverProps) {
    const run = (action: BotAction) => { close(); onAction(bot, action); };
    return (
      <View style={{ margin: -HOST_POPOVER_PADDING, paddingVertical: MENU_INSET }}>
        <View style={{ ...row, gap: 8, paddingHorizontal: MENU_INSET + 9, paddingTop: 6, paddingBottom: 4 }}>
          <Portrait pet={bot} size={16} />
          <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>{bot.name}</Text>
        </View>
        <MenuItem theme={theme} compact={layout.compact} icon="Settings2" label="Settings" onPress={() => run("settings")} />
        {bot.mode === "native" && (
          <>
            <MenuItem theme={theme} compact={layout.compact} icon="RotateCcw" label="New session" onPress={() => run("newSession")} />
            <MenuItem theme={theme} compact={layout.compact} icon="ArrowRight" label="Wrap up & roll over" onPress={() => run("rollover")} />
          </>
        )}
      </View>
    );
  };
}

// Change streams live in a component that renders nothing, so connection state changes
// ("connecting" → "live") never re-render the sidebar itself.
function SidebarLiveSync({ hostId }: { hostId: string }) {
  // The bot list is the expensive call (walks Paseo agents); it relies on its staleTime for catch-up.
  useLiveInvalidate(petChanges, petsListQueryKey(hostId), null);
  useLiveInvalidate(briefingChanges, briefingsQueryKey(hostId));
  useLiveInvalidate(todoChanges, todosQueryKey(hostId));
  return null;
}

function CountBadge({ theme, count, tone }: { theme: Theme; count: number; tone: "accent" | "danger" | "muted" }) {
  if (count <= 0) return null;
  const color = tone === "accent" ? theme.colors.accent : tone === "danger" ? theme.colors.statusDanger : theme.colors.foregroundMuted;
  return (
    <Text accessible={false} style={{ color, fontSize: 12, fontWeight: tone === "muted" ? "400" : "600", paddingRight: 8, fontVariant: ["tabular-nums"] }}>
      {count > 99 ? "99+" : String(count)}
    </Text>
  );
}

export function BotsSidebar({ theme, host, layout, currentScreen, openScreen, openPopover }: PluginSidebarItemProps) {
  const call = useRpc(petRpc);
  const callBriefings = useRpc(briefingsRpc);
  const callTodos = useRpc(todosRpc);
  const queryClient = useQueryClient();
  const [modal, setModal] = useState<{ bot?: Pet } | null>(null);
  const [error, setError] = useState("");
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const latestOpen = useRef(0);

  const listQuery = useQuery({
    queryKey: petsListQueryKey(host.id),
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return res.pets ?? [];
    },
    // Bot rows change through petChanges events; this only bounds Discord main-tab drift.
    staleTime: 15_000,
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
      return { todos, done: res.done ?? [], urgentCount: res.urgentCount ?? countUrgentTodos(todos) };
    },
  });

  const bots = listQuery.data ?? [];
  const unreadBriefings = briefingsQuery.data?.unread ?? 0;
  const openTodos = todosQuery.data?.todos ?? [];
  const urgentTodos = countUrgentTodos(openTodos);
  const hasOverdue = openTodos.some((todo) => classifyTodoDue(todo.due) === "overdue");
  const briefingsActive = currentScreen?.screenId === BRIEFINGS_SCREEN_ID;
  const todosActive = currentScreen?.screenId === TODOS_SCREEN_ID;
  const hoverMenu = !layout.compact && layout.platform === "web";

  // Stable callbacks keep memoized rows from re-rendering when the sidebar does.
  const handlersRef = useRef({ open: (_bot: Pet) => {}, menu: (_bot: Pet) => {} });

  handlersRef.current.open = async (bot: Pet) => {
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
        setError(formatBotError(res.error, bot));
        return;
      }
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
      if (res.agent.id !== bot.resolvedAgentId) {
        void queryClient.invalidateQueries({ queryKey: petsListQueryKey(host.id) }, NO_CANCEL);
      }
    } catch (err) {
      if (seq === latestOpen.current) setError(err instanceof Error ? err.message : "Could not open bot chat.");
    }
  };

  async function rotateSession(bot: Pet, wrapUp: boolean) {
    setError("");
    setBusyBotId(bot.id);
    try {
      const res = await call({ op: "newSession", id: bot.id, ...(wrapUp ? { wrapUp: true } : {}) });
      if (res.error || !res.agent) {
        setError(formatBotError(res.error, bot));
        return;
      }
      void queryClient.invalidateQueries({ queryKey: petsListQueryKey(host.id) }, NO_CANCEL);
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start a new session.");
    } finally {
      setBusyBotId((current) => (current === bot.id ? null : current));
    }
  }

  const actionRef = useRef<(bot: Pet, action: BotAction) => void>(() => {});
  actionRef.current = (bot, action) => {
    if (action === "settings") setModal({ bot });
    else void rotateSession(bot, action === "rollover");
  };

  // Wide web layouts anchor the menu to the bot's row; compact layouts open a bottom sheet.
  const anchorsRef = useRef(new Map<string, unknown>());
  const registerAnchor = useCallback((botId: string, node: unknown) => {
    if (node) anchorsRef.current.set(botId, node);
    else anchorsRef.current.delete(botId);
  }, []);

  handlersRef.current.menu = (bot: Pet) => {
    const menu = makeBotMenu(bot, (target, action) => actionRef.current(target, action));
    const anchor = hoverMenu ? anchorsRef.current.get(bot.id) : undefined;
    if (!anchor) {
      openPopover(menu);
      return;
    }
    // After the current press or contextmenu event has finished dispatching.
    setTimeout(() => {
      claimPopoverAnchor(anchor);
      openPopover(menu);
    }, 0);
  };

  const onOpen = useCallback((bot: Pet) => { void handlersRef.current.open(bot); }, []);
  const onMenu = useCallback((bot: Pet) => { handlersRef.current.menu(bot); }, []);

  return (
    <>
      <SidebarLiveSync hostId={host.id} />

      {/* Paseo's header group spaces its rows 2px apart; our two rows share one item, so repeat it. */}
      <View style={{ gap: 2 }}>
        <SidebarRow
          id="briefings"
          icon="Inbox"
          label="Briefings"
          active={briefingsActive}
          onPress={() => openScreen({ screenId: BRIEFINGS_SCREEN_ID })}
          trailing={<CountBadge theme={theme} count={unreadBriefings} tone="accent" />}
        />
        <SidebarRow
          id="todos"
          icon="ListChecks"
          label="To-dos"
          active={todosActive}
          onPress={() => openScreen({ screenId: TODOS_SCREEN_ID })}
          trailing={<CountBadge theme={theme} count={urgentTodos} tone={hasOverdue ? "danger" : "muted"} />}
        />
      </View>

      <View style={{ marginTop: 4, paddingTop: 2, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
        <View style={{ ...row, justifyContent: "space-between", marginHorizontal: 8, minHeight: layout.compact ? 44 : 36, paddingLeft: 8, paddingRight: 4, marginBottom: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Bots</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add bot"
            hitSlop={8}
            onPress={() => setModal({})}
            style={({ pressed }) => ({
              width: layout.compact ? 32 : 24,
              height: layout.compact ? 32 : 24,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {error !== "" && (
          <Pressable accessibilityLabel={`${error}. Tap to dismiss.`} onPress={() => setError("")} style={{ paddingHorizontal: 8, paddingBottom: 8 }}>
            <StatusBanner theme={theme} text={error} />
          </Pressable>
        )}

        {listQuery.isPending && (
          <View style={{ ...row, paddingHorizontal: 16, minHeight: 32 }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            <Label theme={theme} muted size="caption">Loading…</Label>
          </View>
        )}

        {!listQuery.isPending && bots.length === 0 && (
          <Pressable onPress={() => setModal({})} style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
            <Label theme={theme} muted size="caption">No bots yet. Tap + to add one.</Label>
          </Pressable>
        )}

        <View style={{ marginHorizontal: 8, gap: 2 }}>
          {bots.map((bot) => (
            <BotRow
              key={bot.id}
              bot={bot}
              hostId={host.id}
              theme={theme}
              compact={layout.compact}
              hoverMenu={hoverMenu}
              busy={busyBotId === bot.id}
              onOpen={onOpen}
              onMenu={onMenu}
              registerAnchor={registerAnchor}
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
              compact={layout.compact}
              hostId={host.id}
              bot={modal.bot}
              onSaved={() => void queryClient.invalidateQueries({ queryKey: petsListQueryKey(host.id) }, NO_CANCEL)}
              onOpenAgent={(agent) => openScreen({ screenId: "open-chat", params: { agentId: agent.id, serverId: agent.hostId } })}
              onClose={() => setModal(null)}
            />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
