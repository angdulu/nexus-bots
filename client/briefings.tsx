import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, View } from "react-native";
import {
  briefingChanges,
  briefingDayKst,
  briefingPreview,
  briefingsRpc,
  formatBriefingClockKst,
  formatBriefingDayLabel,
  groupBriefingsByDay,
  withBriefingUnread,
  withoutBriefing,
  type Briefing,
} from "../shared/briefings";
import {
  EmptyState,
  Hairline,
  LoadingState,
  RowIconButton,
  StatusBanner,
  TextAction,
  row,
  useRowHover,
  type Theme,
} from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";

export type BriefingsData = {
  items: Briefing[];
  unread: number;
};

export function briefingsQueryKey(hostId: string) {
  return ["paseo-pets", "briefings", hostId] as const;
}

// Rows follow Paseo's History list (components/agent-list.tsx): padded 8 / 12, hover fill surface1,
// pressed and selected surface2, radius 8, headings 14 medium muted inset 12 with 8 below.
// Mac/web shows list and detail side by side like Mail; compact layouts push to the detail.
const LIST_PANE_WIDTH = 360;
const ROW_RADIUS = 8;
const ROW_PAD_X = 12;

type BriefingActions = {
  onOpen(id: string): void;
  onToggleRead(item: Briefing): void;
  onDelete(id: string): void;
};

const BriefingRow = memo(function BriefingRow({ item, theme, compact, hoverable, selected, actions }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  hoverable: boolean;
  selected: boolean;
  actions: BriefingActions;
}) {
  const { hovered, hoverProps } = useRowHover(hoverable);
  const time = formatBriefingClockKst(item.ts);
  const preview = briefingPreview(item.body);
  const secondary = `${item.channel ? `#${item.channel}${preview ? " · " : ""}` : ""}${preview}`;
  return (
    <View
      {...hoverProps}
      style={{
        borderRadius: ROW_RADIUS,
        marginBottom: compact ? 4 : 2,
        backgroundColor: selected ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${item.read ? "" : "Unread. "}${item.title}${time ? `, ${time}` : ""}`}
        onPress={() => actions.onOpen(item.id)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          paddingVertical: 8,
          paddingHorizontal: ROW_PAD_X,
          borderRadius: ROW_RADIUS,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ width: 8, height: 20, justifyContent: "center" }}>
          {!item.read && <View accessible={false} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.accent }} />}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ ...row, gap: 8, paddingRight: hovered ? 56 : 0 }}>
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: theme.colors.foreground, fontSize: 14, lineHeight: 20, fontWeight: item.read ? "400" : "600" }}
            >
              {item.title}
            </Text>
            {time && !hovered ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{time}</Text> : null}
          </View>
          {secondary ? (
            <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 20 }}>{secondary}</Text>
          ) : null}
        </View>
      </Pressable>
      {/* Siblings of the row's button (web cannot nest buttons), level with the title line. */}
      {hovered && (
        <View style={{ ...row, gap: 2, position: "absolute", top: 6, right: 8 }}>
          <RowIconButton
            theme={theme}
            icon={item.read ? "Mail" : "MailOpen"}
            label={item.read ? "Mark unread" : "Mark read"}
            onPress={() => actions.onToggleRead(item)}
          />
          <RowIconButton theme={theme} icon="Trash2" label="Delete" onPress={() => actions.onDelete(item.id)} />
        </View>
      )}
    </View>
  );
});

function BriefingDetail({ item, theme, compact, onBack, actions }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  /** Compact layouts only: on Mac the list stays beside the detail. */
  onBack?: () => void;
  actions: BriefingActions;
}) {
  const day = formatBriefingDayLabel(briefingDayKst(item.ts));
  const time = formatBriefingClockKst(item.ts);
  const meta = [day, time, item.channel ? `#${item.channel}` : ""].filter(Boolean).join(" · ");
  return (
    <ScrollView
      key={`detail-${item.id}`}
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: compact ? 16 : 24, paddingTop: compact ? 8 : 16, paddingBottom: 48, flexGrow: 1 }}
    >
      <View style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: 6 }}>
        {onBack && (
          <View style={{ flexDirection: "row", marginLeft: -4, marginBottom: 8 }}>
            <TextAction theme={theme} icon="ChevronLeft" label="Briefings" color={theme.colors.foregroundMuted} onPress={onBack} />
          </View>
        )}
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <Text selectable style={{ flex: 1, color: theme.colors.foreground, fontSize: compact ? 22 : 20, lineHeight: compact ? 28 : 26, fontWeight: "700" }}>
            {item.title}
          </Text>
          <View style={{ ...row, gap: 2, marginTop: compact ? -2 : 1 }}>
            <RowIconButton
              theme={theme}
              compact={compact}
              icon={item.read ? "Mail" : "MailOpen"}
              label={item.read ? "Mark unread" : "Mark read"}
              onPress={() => actions.onToggleRead(item)}
            />
            <RowIconButton theme={theme} compact={compact} icon="Trash2" label="Delete" onPress={() => actions.onDelete(item.id)} />
          </View>
        </View>
        {meta ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{meta}</Text> : null}
        <View style={{ paddingVertical: 12 }}>
          <Hairline theme={theme} />
        </View>
        {item.body.trim() ? (
          <Markdown>{item.body}</Markdown>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>No additional details.</Text>
        )}
      </View>
    </ScrollView>
  );
}

function BriefingsLiveSync({ queryKey }: { queryKey: readonly unknown[] }) {
  useLiveInvalidate(briefingChanges, queryKey);
  return null;
}

export function BriefingsScreen({ theme, host, layout, params }: PluginScreenProps) {
  const call = useRpc(briefingsRpc);
  const queryClient = useQueryClient();
  const queryKey = briefingsQueryKey(host.id);

  const targetId = params.id?.trim() || "";
  const [openId, setOpenId] = useState<string | null>(targetId || null);
  const [actionError, setActionError] = useState("");
  const autoReadRef = useRef("");
  const openIdRef = useRef(openId);
  openIdRef.current = openId;

  const listQuery = useQuery<BriefingsData>({
    queryKey,
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return { items: res.items ?? [], unread: res.unread ?? 0 };
    },
  });

  const readMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "read", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => {
        if (!current) return current;
        let changed = false;
        const items = current.items.map((item) => {
          if (item.id !== id || item.read) return item;
          changed = true;
          return { ...item, read: true };
        });
        return changed ? { items, unread: Math.max(0, current.unread - 1) } : current;
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark the briefing read.");
      void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
    },
  });

  const readAllMutation = useMutation({
    mutationFn: async () => {
      const res = await call({ op: "readAll" });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: () => {
      setActionError("");
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && {
        items: current.items.map((item) => (item.read ? item : { ...item, read: true })),
        unread: 0,
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark all briefings read.");
      void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
    },
  });

  const items = listQuery.data?.items ?? [];
  const unread = listQuery.data?.unread ?? 0;
  const openItem = openId ? items.find((item) => item.id === openId) : undefined;

  // Deep link (notification tap): open the target and refresh in case it just arrived.
  useEffect(() => {
    if (!targetId) return;
    setOpenId(targetId);
    autoReadRef.current = "";
    void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
  }, [targetId]);

  // Opening a briefing marks it read (once per open).
  useEffect(() => {
    if (!openItem || openItem.read || autoReadRef.current === openItem.id) return;
    autoReadRef.current = openItem.id;
    readMutation.mutate(openItem.id);
  }, [openItem?.id, openItem?.read]);

  const unreadMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "unread", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      // An open briefing stays unread while it stays open (the open-marks-read effect already ran
      // for it); any other one is marked read again the next time it is opened.
      if (openIdRef.current === id) autoReadRef.current = id;
      else if (autoReadRef.current === id) autoReadRef.current = "";
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withBriefingUnread(current, id));
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark the briefing unread.");
      void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "delete", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      setOpenId((current) => (current === id ? null : current));
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withoutBriefing(current, id));
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not delete the briefing.");
      void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
    },
  });

  // Stable, so memoized rows skip re-rendering when the screen does.
  const mutationsRef = useRef({ read: readMutation.mutate, unread: unreadMutation.mutate, remove: deleteMutation.mutate });
  mutationsRef.current = { read: readMutation.mutate, unread: unreadMutation.mutate, remove: deleteMutation.mutate };
  const actions = useMemo<BriefingActions>(() => ({
    onOpen: (id) => setOpenId(id),
    onToggleRead: (item) => (item.read ? mutationsRef.current.unread(item.id) : mutationsRef.current.read(item.id)),
    onDelete: (id) => mutationsRef.current.remove(id),
  }), []);

  const queryError = listQuery.error instanceof Error ? listQuery.error.message : "";
  const errorText = actionError || queryError;
  const twoPane = !layout.compact;
  const hoverable = twoPane && Platform.OS === "web";

  // Compact: the detail replaces the list, with a back link.
  if (!twoPane && openItem) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <BriefingsLiveSync queryKey={queryKey} />
        <BriefingDetail item={openItem} theme={theme} compact onBack={() => setOpenId(null)} actions={actions} />
      </View>
    );
  }

  const sections = groupBriefingsByDay(items);
  const list = (
    <ScrollView
      key="list"
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: twoPane ? 8 : 12, paddingTop: twoPane ? 8 : 16, paddingBottom: 24, flexGrow: 1 }}
    >
      <View style={{ width: "100%", maxWidth: 720, alignSelf: "center" }}>
        {items.length > 0 && (
          <View style={{ ...row, justifyContent: "space-between", minHeight: 32, paddingHorizontal: ROW_PAD_X }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
              {unread > 0 ? `${unread} unread` : "All caught up"}
            </Text>
            {unread > 0 && (
              <TextAction
                theme={theme}
                icon="CheckCheck"
                label="Mark all read"
                busy={readAllMutation.isPending}
                onPress={() => readAllMutation.mutate()}
              />
            )}
          </View>
        )}

        {errorText !== "" && (
          <View style={{ paddingVertical: 8 }}>
            <StatusBanner theme={theme} text={errorText} />
          </View>
        )}

        {listQuery.isPending ? (
          <LoadingState theme={theme} label="Loading briefings…" />
        ) : items.length === 0 ? (
          <EmptyState theme={theme} icon="Inbox" title="No briefings yet" hint="Summaries and alerts sent to Paseo will show up here." />
        ) : (
          sections.map((section, sectionIndex) => (
            <View key={section.day || `s${sectionIndex}`}>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 14,
                  fontWeight: "500",
                  paddingHorizontal: ROW_PAD_X,
                  marginTop: sectionIndex === 0 ? 8 : 16,
                  marginBottom: 8,
                }}
              >
                {section.label}
              </Text>
              {section.items.map((item) => (
                <BriefingRow
                  key={item.id}
                  item={item}
                  theme={theme}
                  compact={layout.compact}
                  hoverable={hoverable}
                  selected={twoPane && item.id === openItem?.id}
                  actions={actions}
                />
              ))}
            </View>
          ))
        )}
      </View>
    </ScrollView>
  );

  if (!twoPane) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <BriefingsLiveSync queryKey={queryKey} />
        {list}
      </View>
    );
  }

  // Mac/web: list on the left, the open briefing on the right.
  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 }}>
      <BriefingsLiveSync queryKey={queryKey} />
      <View style={{ width: LIST_PANE_WIDTH, borderRightWidth: 1, borderRightColor: theme.colors.border }}>
        {list}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        {openItem ? (
          <BriefingDetail item={openItem} theme={theme} compact={false} actions={actions} />
        ) : items.length > 0 ? (
          <EmptyState theme={theme} icon="Inbox" title="No briefing selected" hint="Pick one from the list." />
        ) : null}
      </View>
    </View>
  );
}
