import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  openExternalUrl,
  useAgent,
  useAgents,
  useComposers,
  useRpc,
  type PluginPopoverProps,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Animated, Easing, PanResponder, Pressable, Text, View, type ViewStyle } from "react-native";
import { BRIEFINGS_SCREEN_ID, briefingChanges, briefingsRpc } from "../shared/briefings";
import { browserLiveViewRpc } from "../shared/browser";
import { MANUAL_ROLLOVER_ENABLED, mergeBotOrder, botChanges, botRpc, type Bot } from "../shared/bots";
import { TODOS_SCREEN_ID, classifyTodoDue, countUrgentTodos, todoChanges, todosRpc } from "../shared/todos";
import { briefingsQueryKey, type BriefingsData } from "./briefings";
import { BotSchedules } from "./schedules";
import { BotSettings, errorMessages } from "./settings";
import { todosDataFromList, todosQueryKey, type TodosData } from "./todos";
import { Label, Portrait, StatusBanner, row, type Theme } from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";
import { blockClicksWhile, claimPopoverAnchor, contextMenuProps, listenDragCancel, readElementHeight, setDocumentDragLock } from "./web";
import { buildRowFrames, clampDragOffset, dropIndex, moveId, rowShift, settleOffset, type RowFrame } from "./reorder";

export function botsListQueryKey(hostId: string) {
  return ["nexus-bots", "list", hostId] as const;
}


// Paseo 0.20.2 sidebar-workspace-list: spacing[2] for the list and row,
// with a 24-point action box and a 6-point optical outset. The plugin SDK
// exposes colors only, so mirror that geometry here.
const SIDEBAR_ROW_INSET = 8;
const SIDEBAR_ACTION_BOX = 24;
const SIDEBAR_TOUCH_ACTION_BOX = 32;
const SIDEBAR_ACTION_OUTSET = 6;
const SIDEBAR_ACTION_INSET = SIDEBAR_ROW_INSET - SIDEBAR_ACTION_OUTSET;

// Messenger-style list: one full-width row per bot, sized to outweigh plain sidebar rows.
function rowMetrics(compact: boolean) {
  return compact
    ? { avatar: 44, minHeight: 60, nameSize: 16 }
    : { avatar: 38, minHeight: 52, nameSize: 14 };
}

function formatBotError(code: string | undefined, bot: Bot): string {
  switch (code) {
    case "INVALID_WORKING_DIRECTORY":
      return `Working directory for ${bot.name} is invalid. Check bot settings.`;
    case "BOT_AGENT_UNAVAILABLE":
      return `No available provider/model found for ${bot.name}.`;
    default:
      return (code && errorMessages[code]) || code || "Something went wrong.";
  }
}

type BotState = { statusColor: string | null; running: boolean; unread: boolean };

function isRunning(status: string | undefined) {
  return status === "running" || status === "initializing";
}

// Paseo's own "finished, not yet viewed" attention flag doubles as the unread signal.
// It is a boolean (no message count); Paseo clears it when the chat is opened.
function useBotState(agentId: string, hostId: string, theme: Theme): BotState {
  const state = useAgent({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }, (agent) => ({
    status: agent.status,
    attentionReason: agent.attentionReason,
    requiresAttention: !agent.background && agent.requiresAttention,
  }));
  const activeChildren = useAgents({
    where: (agent) => {
      if (!agentId || !isRunning(agent.status)) return false;
      if (agent.parentAgent) {
        return agent.parentAgent.hostId === hostId && agent.parentAgent.id === agentId;
      }
      return agent.hostId === hostId && agent.parentAgentId === agentId;
    },
  });
  const running = isRunning(state?.status) || activeChildren.length > 0;
  const statusColor = state?.attentionReason === "permission"
    ? theme.colors.statusWarning
    : state?.requiresAttention && state.attentionReason === "error"
      ? theme.colors.statusDanger
      : null;
  const unread = Boolean(!running && state?.requiresAttention && state.attentionReason === "finished");
  return { statusColor, running, unread };
}

const BotAvatar = memo(function BotAvatar({ bot, size, theme, statusColor, backdrop }: {
  bot: Bot;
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
  bot: Bot;
  theme: Theme;
  compact: boolean;
  hoverMenu: boolean;
  active: boolean;
  dragging: boolean;
  dragActive: boolean;
  unread: boolean;
  running: boolean;
  busy: boolean;
  statusColor: string | null;
  onOpen(bot: Bot): void;
  onMenu(bot: Bot): void;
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
const BotRowView = memo(function BotRowView({ bot, theme, compact, hoverMenu, active, dragging, dragActive, unread, running, busy, statusColor, onOpen, onMenu, registerAnchor }: BotRowViewProps) {
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (dragActive) setHovered(false);
  }, [dragActive]);
  const m = rowMetrics(compact);
  const showHover = hovered && !dragActive;
  const bg = dragging ? theme.colors.surface2 : active || showHover ? theme.colors.surface1 : "transparent";
  const backdrop = bg === "transparent" ? theme.colors.surface0 : bg;
  return (
    <View
      {...contextMenuProps(() => onMenu(bot))}
      onPointerEnter={hoverMenu && !dragActive ? () => setHovered(true) : undefined}
      onPointerLeave={hoverMenu ? () => setHovered(false) : undefined}
      style={{ ...row, gap: 4, borderRadius: 8, backgroundColor: bg, paddingRight: SIDEBAR_ACTION_INSET }}
    >
      {hoverMenu && <BotAnchorProxy botId={bot.id} label={bot.name} registerAnchor={registerAnchor} />}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={running ? `${bot.name}, working` : unread ? `${bot.name}, new reply` : bot.name}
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
        {(busy || running || unread) && (
          <View style={{ width: SIDEBAR_ACTION_BOX, alignItems: "center" }}>
            {busy ? (
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            ) : running ? (
              <ActivityIndicator accessible={false} size={16} color={theme.colors.accent} />
            ) : (
              <View accessible={false} style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: theme.colors.accent }} />
            )}
          </View>
        )}
      </Pressable>
      {hoverMenu && showHover && !busy && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${bot.name} actions`}
          hitSlop={6}
          onPress={() => onMenu(bot)}
          style={({ pressed }) => ({
            width: SIDEBAR_ACTION_BOX,
            height: SIDEBAR_ACTION_BOX,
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
function BotRow(props: Omit<BotRowViewProps, "active" | "unread" | "running" | "statusColor"> & { hostId: string }) {
  const { bot, hostId, theme } = props;
  const agentId = bot.resolvedAgentId ?? "";
  const [botComposer] = useComposers({ agentId });
  const [focusedComposer] = useComposers({ focused: true });
  const active = Boolean(agentId && focusedComposer && botComposer === focusedComposer);
  const { statusColor, running, unread } = useBotState(agentId, hostId, theme);
  return (
    <BotRowView
      bot={bot}
      theme={theme}
      compact={props.compact}
      hoverMenu={props.hoverMenu}
      dragging={props.dragging}
      dragActive={props.dragActive}
      busy={props.busy}
      onOpen={props.onOpen}
      onMenu={props.onMenu}
      registerAnchor={props.registerAnchor}
      active={active}
      running={running}
      unread={unread && !active}
      statusColor={statusColor}
    />
  );
}

// ---- Drag to reorder (wide web layouts), modelled on Paseo's workspace rows ----
// draggable-list.web.tsx: the whole row is the handle, a mouse drag starts after 6pt of movement,
// movement is vertical only, the dragged row lifts (scale 1.02, opacity 0.9, raised) and the other
// rows slide aside to show where it will land.

const DRAG_ACTIVATION_PX = 6;
const ROW_GAP = 2;
const SHIFT_MS = 150;
const SETTLE_MS = 140;
const DRAG_SHADOW = {
  shadowColor: "rgba(0, 0, 0, 0.25)",
  shadowOffset: { width: 0, height: 4 },
  shadowRadius: 12,
  elevation: 4,
} as const;
const NO_SHADOW = {
  shadowColor: "transparent",
  shadowOffset: { width: 0, height: 0 },
  shadowRadius: 0,
  elevation: 0,
} as const;
// react-native-web ends a responder when text gets selected, which would drop the drag midway.
const NO_SELECT = { userSelect: "none" } as unknown as ViewStyle;

type RowAnimation = {
  node: unknown;
  translateY: Animated.Value;
  scale: Animated.Value;
};

type SettleState = {
  id: string;
  offset: number;
  seq: number;
};

type DragHandlers = {
  start(id: string): boolean;
  move(id: string, dy: number): void;
  end(id: string, commit: boolean): void;
  layout(id: string, height: number): void;
  registerRow(id: string, anim: RowAnimation | null): void;
  settled(seq: number): void;
};

function DraggableBotRow({ id, enabled, dragging, dragActive, shift, settle, handlers, children }: {
  id: string;
  enabled: boolean;
  dragging: boolean;
  dragActive: boolean;
  shift: number;
  settle: SettleState | null;
  handlers: DragHandlers;
  children: ReactNode;
}) {
  const rowRef = useRef<View | null>(null);
  // Keep a single Animated.Value pair per row so Animated.View never swaps node subscriptions mid-drag.
  const translateY = useRef(new Animated.Value(0)).current;
  const scale = useRef(new Animated.Value(1)).current;
  const appliedSettleSeq = useRef(0);

  useEffect(() => {
    handlers.registerRow(id, { node: rowRef.current, translateY, scale });
    return () => handlers.registerRow(id, null);
  }, [handlers, id, scale, translateY]);

  // Layout effect: when a drop reorders rows in the DOM, shifted rows snap to 0 and the dropped
  // row starts at its remaining visual offset so there is zero jump before the settle animation.
  useLayoutEffect(() => {
    if (dragging) {
      appliedSettleSeq.current = 0;
      translateY.stopAnimation();
      scale.stopAnimation();
      scale.setValue(1.02);
      return;
    }
    if (dragActive) {
      appliedSettleSeq.current = 0;
      scale.stopAnimation();
      scale.setValue(1);
      Animated.timing(translateY, {
        toValue: shift,
        duration: SHIFT_MS,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: false,
      }).start();
      return;
    }
    if (settle) {
      if (appliedSettleSeq.current === settle.seq) return;
      appliedSettleSeq.current = settle.seq;
      const seq = settle.seq;
      translateY.stopAnimation();
      translateY.setValue(settle.offset);
      scale.stopAnimation();
      scale.setValue(1.02);
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: 0,
          duration: SETTLE_MS,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: false,
        }),
        Animated.timing(scale, {
          toValue: 1,
          duration: SETTLE_MS,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: false,
        }),
      ]).start(({ finished }) => {
        if (finished) handlers.settled(seq);
      });
      return;
    }
    appliedSettleSeq.current = 0;
    translateY.stopAnimation();
    translateY.setValue(0);
    scale.stopAnimation();
    scale.setValue(1);
  }, [dragActive, dragging, handlers, scale, settle, shift, translateY]);

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const startPageYRef = useRef<number | null>(null);
  const pointerDy = (event: { nativeEvent?: { pageY?: number } }, fallbackDy: number) => {
    const pageY = event.nativeEvent?.pageY;
    if (typeof pageY === "number" && Number.isFinite(pageY) && startPageYRef.current !== null) {
      return pageY - startPageYRef.current;
    }
    return fallbackDy;
  };

  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponderCapture: (event) => {
      const button = (event.nativeEvent as unknown as { button?: number } | undefined)?.button;
      if (!enabledRef.current || (button !== undefined && button !== 0)) {
        startPageYRef.current = null;
        return false;
      }
      const pageY = event.nativeEvent?.pageY;
      startPageYRef.current = typeof pageY === "number" && Number.isFinite(pageY) ? pageY : null;
      return false;
    },
    onMoveShouldSetPanResponderCapture: (_event, gesture) =>
      enabledRef.current && Math.hypot(gesture.dx, gesture.dy) > DRAG_ACTIVATION_PX,
    onPanResponderGrant: (event, gesture) => {
      if (handlers.start(id)) {
        handlers.move(id, pointerDy(event, gesture.dy));
      }
    },
    onPanResponderMove: (event, gesture) => handlers.move(id, pointerDy(event, gesture.dy)),
    onPanResponderRelease: () => {
      startPageYRef.current = null;
      handlers.end(id, true);
    },
    onPanResponderTerminate: () => {
      startPageYRef.current = null;
      handlers.end(id, false);
    },
    onPanResponderTerminationRequest: () => false,
  })).current;

  return (
    <Animated.View
      ref={rowRef}
      {...pan.panHandlers}
      onLayout={(event) => handlers.layout(id, event.nativeEvent.layout.height)}
      style={{
        transform: [{ translateY }, { scale }],
        zIndex: dragging || settle !== null ? 10 : 0,
        opacity: dragging ? 0.9 : 1,
        borderRadius: 8,
        ...(dragging ? DRAG_SHADOW : NO_SHADOW),
      }}
    >
      {children}
    </Animated.View>
  );
}

function orderBots(bots: readonly Bot[], order: readonly string[]): Bot[] {
  const byId = new Map(bots.map((bot) => [bot.id, bot]));
  return mergeBotOrder(bots.map((bot) => bot.id), order).map((id) => byId.get(id)!);
}

const MENU_INSET = 4;

function MenuItem({ theme, compact, icon, label, onPress, busy = false }: {
  theme: Theme;
  compact: boolean;
  icon: string;
  label: string;
  onPress(): void;
  busy?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        ...row,
        gap: compact ? 12 : 8,
        minHeight: compact ? 44 : 28,
        marginHorizontal: compact ? 0 : MENU_INSET,
        paddingHorizontal: compact ? 12 : 9,
        paddingVertical: 5,
        borderRadius: compact ? 10 : 6,
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
      })}
    >
      {busy
        ? <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        : <Icon name={icon} size={compact ? 18 : 16} color={theme.colors.foregroundMuted} />}
      <Text style={{ color: theme.colors.foreground, fontSize: compact ? 16 : 14 }}>{label}</Text>
    </Pressable>
  );
}

type BotAction = "settings" | "schedules" | "rollover";

function makeBotMenu(bot: Bot, onAction: (bot: Bot, action: BotAction) => void) {
  return function BotMenu({ theme, layout, close }: PluginPopoverProps) {
    const run = (action: BotAction) => { close(); onAction(bot, action); };
    const compact = layout.compact;
    const startLiveView = useRpc(browserLiveViewRpc);
    const [openingBrowser, setOpeningBrowser] = useState(false);
    const [browserError, setBrowserError] = useState("");

    async function viewBrowser() {
      setOpeningBrowser(true);
      setBrowserError("");
      try {
        const result = await startLiveView({});
        if ("error" in result) {
          setBrowserError(result.error);
          return;
        }
        await openExternalUrl(result.url);
        close();
      } catch {
        setBrowserError("Could not open browser live view.");
      } finally {
        setOpeningBrowser(false);
      }
    }

    return (
      <View style={compact
        ? { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8 }
        : { paddingVertical: MENU_INSET }}>
        <View style={{
          ...row,
          gap: compact ? 10 : 8,
          paddingHorizontal: compact ? 12 : MENU_INSET + 9,
          paddingVertical: compact ? 8 : 5,
          marginBottom: compact ? 4 : 0,
          borderBottomWidth: compact ? 1 : 0,
          borderBottomColor: theme.colors.border,
        }}>
          <Portrait pet={bot} size={compact ? 28 : 16} />
          <Text numberOfLines={1} style={{
            flex: 1,
            color: compact ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontSize: compact ? 15 : 12,
            fontWeight: compact ? "600" : "500",
          }}>{bot.name}</Text>
        </View>
        <MenuItem
          theme={theme}
          compact={compact}
          icon="Monitor"
          label={openingBrowser ? "Opening browser…" : "View browser"}
          busy={openingBrowser}
          onPress={() => void viewBrowser()}
        />
        {browserError !== "" && (
          <View accessibilityRole="alert" style={{ paddingHorizontal: compact ? 12 : MENU_INSET + 9 }}>
            <StatusBanner theme={theme} text={browserError} />
          </View>
        )}
        <MenuItem theme={theme} compact={layout.compact} icon="Settings2" label="Settings" onPress={() => run("settings")} />
        <MenuItem theme={theme} compact={layout.compact} icon="CalendarClock" label="Schedules" onPress={() => run("schedules")} />
        {MANUAL_ROLLOVER_ENABLED && (
          <MenuItem theme={theme} compact={layout.compact} icon="ArrowRight" label="Wrap up & roll over" onPress={() => run("rollover")} />
        )}
      </View>
    );
  };
}

// Change streams live in a component that renders nothing, so connection state changes
// ("connecting" → "live") never re-render the sidebar itself.
function SidebarLiveSync({ hostId }: { hostId: string }) {
  // The bot list is the expensive call (walks Paseo agents); it relies on its staleTime for catch-up.
  useLiveInvalidate(botChanges, botsListQueryKey(hostId), null);
  useLiveInvalidate(briefingChanges, briefingsQueryKey(hostId));
  useLiveInvalidate(todoChanges, todosQueryKey(hostId));
  return null;
}

function CountBadge({ theme, count, tone }: { theme: Theme; count: number; tone: "accent" | "danger" | "muted" }) {
  if (count <= 0) return null;
  const color = tone === "accent" ? theme.colors.accent : tone === "danger" ? theme.colors.statusDanger : theme.colors.foregroundMuted;
  return (
    <Text accessible={false} style={{ color, fontSize: 12, fontWeight: tone === "muted" ? "400" : "600", width: SIDEBAR_ACTION_BOX, marginRight: -SIDEBAR_ACTION_OUTSET, textAlign: "center", fontVariant: ["tabular-nums"] }}>
      {count > 99 ? "99+" : String(count)}
    </Text>
  );
}

function BotSchedulesBody(props: Parameters<typeof BotSchedules>[0]) {
  const schedules = <BotSchedules key={props.bot.id} {...props} />;
  if (!props.compact) return schedules;

  return (
    <ScrollView
      style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{ padding: 16 }}
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      {schedules}
    </ScrollView>
  );
}

function BotSettingsBody(props: Parameters<typeof BotSettings>[0]) {
  const settings = <BotSettings key={props.bot?.id ?? "new"} {...props} />;
  if (!props.compact) return settings;

  return (
    <ScrollView
      style={{ flex: 1, minHeight: 0 }}
      contentContainerStyle={{ padding: 16 }}
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
    >
      {settings}
    </ScrollView>
  );
}

export function BotsSidebar({ theme, host, layout, currentScreen, openScreen, openPopover }: PluginSidebarItemProps) {
  const call = useRpc(botRpc);
  const callBriefings = useRpc(briefingsRpc);
  const callTodos = useRpc(todosRpc);
  const queryClient = useQueryClient();
  const [modal, setModal] = useState<{ kind: "settings"; bot?: Bot } | { kind: "schedules"; bot: Bot } | null>(null);
  const [error, setError] = useState("");
  const [busyBotId, setBusyBotId] = useState<string | null>(null);
  const latestOpen = useRef(0);

  const listQuery = useQuery({
    queryKey: botsListQueryKey(host.id),
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return res.bots ?? [];
    },
  });

  const briefingsQuery = useQuery<BriefingsData>({
    queryKey: briefingsQueryKey(host.id),
    queryFn: async () => {
      const res = await callBriefings({ op: "list" });
      if (res.error) throw new Error(res.error);
      return { items: res.items ?? [], trash: res.trash ?? [], unread: res.unread ?? 0 };
    },
  });

  const todosQuery = useQuery<TodosData>({
    queryKey: todosQueryKey(host.id),
    queryFn: async () => {
      const res = await callTodos({ op: "list" });
      if (res.error) throw new Error(res.error);
      return todosDataFromList(res);
    },
  });

  // Order from the drop until the server confirms it, so the list never flashes back.
  const [localOrder, setLocalOrder] = useState<string[] | null>(null);
  const [drag, setDrag] = useState<{ id: string; from: number; to: number; ids: string[]; pitch: number } | null>(null);
  const [settle, setSettle] = useState<SettleState | null>(null);
  const listedBots = listQuery.data ?? [];
  const bots = drag
    ? orderBots(listedBots, drag.ids)
    : localOrder
      ? orderBots(listedBots, localOrder)
      : listedBots;
  const unreadBriefings = briefingsQuery.data?.unread ?? 0;
  const openTodos = todosQuery.data?.todos ?? [];
  const urgentTodos = countUrgentTodos(openTodos);
  const hasOverdue = openTodos.some((todo) => classifyTodoDue(todo.due) === "overdue");
  const briefingsActive = currentScreen?.screenId === BRIEFINGS_SCREEN_ID;
  const todosActive = currentScreen?.screenId === TODOS_SCREEN_ID;
  const hoverMenu = !layout.compact && layout.platform === "web";

  // Stable callbacks keep memoized rows from re-rendering when the sidebar does.
  const handlersRef = useRef({ open: (_bot: Bot) => {}, menu: (_bot: Bot) => {} });

  handlersRef.current.open = async (bot: Bot) => {
    const seq = ++latestOpen.current;
    setError("");
    const optimisticAgentId = bot.resolvedAgentId ?? bot.agentId;
    if (optimisticAgentId) {
      openScreen({ screenId: "open-chat", params: { agentId: optimisticAgentId, serverId: host.id } });
    }
    try {
      const res = await call({ op: "open", id: bot.id });
      if (seq !== latestOpen.current) return;
      if (res.error || !res.agent) {
        setError(formatBotError(res.error, bot));
        return;
      }
      if (res.agent.id !== optimisticAgentId || res.agent.hostId !== host.id) {
        openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
      }
      if (res.agent.id !== bot.resolvedAgentId) {
        void queryClient.invalidateQueries({ queryKey: botsListQueryKey(host.id) }, NO_CANCEL);
      }
    } catch (err) {
      if (seq === latestOpen.current) setError(err instanceof Error ? err.message : "Could not open bot chat.");
    }
  };

  async function rollOver(bot: Bot) {
    setError("");
    setBusyBotId(bot.id);
    try {
      const res = await call({ op: "newSession", id: bot.id, wrapUp: true });
      if (res.error || !res.agent) {
        setError(formatBotError(res.error, bot));
        return;
      }
      void queryClient.invalidateQueries({ queryKey: botsListQueryKey(host.id) }, NO_CANCEL);
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start a new session.");
    } finally {
      setBusyBotId((current) => (current === bot.id ? null : current));
    }
  }

  const actionRef = useRef<(bot: Bot, action: BotAction) => void>(() => {});
  actionRef.current = (bot, action) => {
    if (action === "settings") setModal({ kind: "settings", bot });
    else if (action === "schedules") setModal({ kind: "schedules", bot });
    else if (MANUAL_ROLLOVER_ENABLED) void rollOver(bot);
  };

  // Wide web layouts anchor the menu to the bot's row; compact layouts open a bottom sheet.
  const anchorsRef = useRef(new Map<string, unknown>());
  const registerAnchor = useCallback((botId: string, node: unknown) => {
    if (node) anchorsRef.current.set(botId, node);
    else anchorsRef.current.delete(botId);
  }, []);

  handlersRef.current.menu = (bot: Bot) => {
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

  // Drag to reorder.
  const reorderable = hoverMenu && bots.length > 1;
  const heightsRef = useRef(new Map<string, number>());
  const rowCtrlRef = useRef(new Map<string, RowAnimation>());
  const dragRef = useRef<{ id: string; from: number; to: number; ids: string[]; frames: RowFrame[]; dy: number } | null>(null);
  const saveSeqRef = useRef(0);
  const settleSeqRef = useRef(0);
  const suppressClickRef = useRef(false);

  // Drop deleted bot heights so stale entries do not accumulate.
  useEffect(() => {
    const liveIds = new Set(listedBots.map((bot) => bot.id));
    for (const id of heightsRef.current.keys()) {
      if (!liveIds.has(id)) heightsRef.current.delete(id);
    }
  }, [listedBots]);

  // Cancel cleanly if reorderability drops or the dragged/listed set changes mid-drag.
  useEffect(() => {
    const active = dragRef.current;
    if (!active) return;
    const liveIds = new Set(listedBots.map((bot) => bot.id));
    if (!reorderable || !liveIds.has(active.id) || listedBots.length !== active.ids.length) {
      dragImpl.current.end(active.id, false);
    }
  }, [listedBots, reorderable]);

  const dragActive = drag !== null;
  useEffect(() => {
    if (!dragActive) return;
    const unlock = setDocumentDragLock(true);
    const unlisten = listenDragCancel((commit) => {
      const active = dragRef.current;
      if (active) dragImpl.current.end(active.id, commit);
    });
    return () => {
      unlisten();
      unlock();
    };
  }, [dragActive]);

  async function saveOrder(ids: string[]) {
    const seq = ++saveSeqRef.current;
    try {
      await queryClient.cancelQueries({ queryKey: botsListQueryKey(host.id) });
      const res = await call({ op: "reorder", ids });
      if (seq !== saveSeqRef.current) return;
      if (res.error || !res.bots) throw new Error(res.error || "Could not save the bot order.");
      await queryClient.cancelQueries({ queryKey: botsListQueryKey(host.id) });
      if (seq !== saveSeqRef.current) return;
      queryClient.setQueryData<Bot[]>(botsListQueryKey(host.id), res.bots);
    } catch (err) {
      if (seq !== saveSeqRef.current) return;
      const code = err instanceof Error ? err.message : "";
      setError(errorMessages[code] || "Could not save the bot order.");
      void queryClient.invalidateQueries({ queryKey: botsListQueryKey(host.id) }, NO_CANCEL);
    } finally {
      if (seq === saveSeqRef.current) {
        setLocalOrder((current) => (current === ids ? null : current));
      }
    }
  }

  const dragImpl = useRef<DragHandlers>(null as unknown as DragHandlers);
  dragImpl.current = {
    layout(id, height) {
      if (Number.isFinite(height) && height > 0) heightsRef.current.set(id, height);
    },
    registerRow(id, anim) {
      if (anim) rowCtrlRef.current.set(id, anim);
      else rowCtrlRef.current.delete(id);
    },
    settled(seq) {
      setSettle((current) => (current && current.seq === seq ? null : current));
    },
    start(id) {
      const ids = bots.map((bot) => bot.id);
      const from = ids.indexOf(id);
      if (from < 0) return false;
      const heights = new Map<string, number>();
      for (const botId of ids) {
        const h = heightsRef.current.get(botId) ?? readElementHeight(rowCtrlRef.current.get(botId)?.node);
        if (h !== null && h > 0) {
          heightsRef.current.set(botId, h);
          heights.set(botId, h);
        }
      }
      const frames = buildRowFrames(ids, heights, ROW_GAP);
      if (!frames) return false;
      for (const ctrl of rowCtrlRef.current.values()) {
        ctrl.translateY.stopAnimation();
        ctrl.translateY.setValue(0);
        ctrl.scale.stopAnimation();
        ctrl.scale.setValue(1);
      }
      setSettle(null);
      dragRef.current = { id, from, to: from, ids, frames, dy: 0 };
      setDrag({ id, from, to: from, ids, pitch: frames[from].height + ROW_GAP });
      return true;
    },
    move(id, rawDy) {
      const current = dragRef.current;
      if (!current || current.id !== id) return;
      const dy = clampDragOffset(current.frames, current.from, rawDy);
      current.dy = dy;
      rowCtrlRef.current.get(id)?.translateY.setValue(dy);
      const to = dropIndex(current.frames, current.from, dy);
      if (to !== current.to) {
        current.to = to;
        setDrag((prev) => (prev && prev.id === id ? { ...prev, to } : prev));
      }
    },
    end(id, commit) {
      const current = dragRef.current;
      if (!current || current.id !== id) return;
      dragRef.current = null;
      // The mouseup's click comes next in this same task; swallow it so the row does not open.
      suppressClickRef.current = true;
      setTimeout(() => { suppressClickRef.current = false; }, 0);
      const to = commit ? current.to : current.from;
      const offset = settleOffset(current.frames, current.from, to, current.dy);
      if (commit && to !== current.from) {
        const next = moveId(current.ids, current.from, to);
        setLocalOrder(next);
        queryClient.setQueryData<Bot[]>(botsListQueryKey(host.id), (cached) => cached && orderBots(cached, next));
        void saveOrder(next);
      }
      setDrag(null);
      setSettle({ id, offset, seq: ++settleSeqRef.current });
    },
  };
  const dragHandlers = useMemo<DragHandlers>(() => ({
    layout: (id, height) => dragImpl.current.layout(id, height),
    registerRow: (id, anim) => dragImpl.current.registerRow(id, anim),
    settled: (seq) => dragImpl.current.settled(seq),
    start: (id) => dragImpl.current.start(id),
    move: (id, dy) => dragImpl.current.move(id, dy),
    end: (id, commit) => dragImpl.current.end(id, commit),
  }), []);

  const clickBlockerRef = useRef<() => void>(() => {});
  const listRef = useCallback((node: View | null) => {
    clickBlockerRef.current();
    clickBlockerRef.current = node ? blockClicksWhile(node, () => suppressClickRef.current) : () => {};
  }, []);
  const dragPitch = drag?.pitch ?? 0;

  const onOpen = useCallback((bot: Bot) => { void handlersRef.current.open(bot); }, []);
  const onMenu = useCallback((bot: Bot) => { handlersRef.current.menu(bot); }, []);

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
        <View style={{ ...row, justifyContent: "space-between", marginHorizontal: SIDEBAR_ROW_INSET, minHeight: layout.compact ? 44 : 36, paddingLeft: 8, paddingRight: SIDEBAR_ACTION_INSET, marginBottom: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Bots</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add bot"
            hitSlop={8}
            onPress={() => setModal({ kind: "settings" })}
            style={({ pressed }) => ({
              width: layout.compact ? SIDEBAR_TOUCH_ACTION_BOX : SIDEBAR_ACTION_BOX,
              height: layout.compact ? SIDEBAR_TOUCH_ACTION_BOX : SIDEBAR_ACTION_BOX,
              marginRight: layout.compact ? (SIDEBAR_ACTION_BOX - SIDEBAR_TOUCH_ACTION_BOX) / 2 : 0,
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
          <Pressable onPress={() => setModal({ kind: "settings" })} style={{ paddingHorizontal: 16, paddingVertical: 8 }}>
            <Label theme={theme} muted size="caption">No bots yet. Tap + to add one.</Label>
          </Pressable>
        )}

        <View ref={listRef} style={[{ marginHorizontal: SIDEBAR_ROW_INSET, gap: ROW_GAP }, hoverMenu ? NO_SELECT : null]}>
          {bots.map((bot, index) => (
            <DraggableBotRow
              key={bot.id}
              id={bot.id}
              enabled={reorderable}
              dragging={drag?.id === bot.id}
              dragActive={drag !== null}
              shift={drag ? rowShift(index, drag.from, drag.to, dragPitch) : 0}
              settle={settle?.id === bot.id ? settle : null}
              handlers={dragHandlers}
            >
              <BotRow
                bot={bot}
                hostId={host.id}
                theme={theme}
                compact={layout.compact}
                hoverMenu={hoverMenu}
                dragging={drag?.id === bot.id}
                dragActive={drag !== null}
                busy={busyBotId === bot.id}
                onOpen={onOpen}
                onMenu={onMenu}
                registerAnchor={registerAnchor}
              />
            </DraggableBotRow>
          ))}
        </View>
      </View>

      {modal && (
        <Modal
          open
          title={modal.kind === "schedules" ? `${modal.bot.name} · Schedules` : modal.bot ? modal.bot.name : "Add bot"}
          icon={modal.bot ? <Portrait pet={modal.bot} size={22} /> : undefined}
          onOpenChange={(open) => { if (!open) setModal(null); }}
        >
          <Modal.Content
            scrollable={!layout.compact}
            style={{ backgroundColor: theme.colors.surface0 }}
            contentContainerStyle={layout.compact ? { padding: 0 } : { paddingHorizontal: 24, paddingVertical: 16 }}
          >
            {modal.kind === "schedules" ? (
              <BotSchedulesBody
                compact={layout.compact}
                theme={theme}
                hostId={host.id}
                bot={modal.bot}
              />
            ) : (
              <BotSettingsBody
                compact={layout.compact}
                theme={theme}
                hostId={host.id}
                bot={modal.bot}
                onSaved={() => void queryClient.invalidateQueries({ queryKey: botsListQueryKey(host.id) }, NO_CANCEL)}
                onClose={() => setModal(null)}
              />
            )}
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
