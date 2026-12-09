import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, View } from "react-native";
import {
  briefingChanges,
  briefingDayKst,
  briefingPreview,
  briefingsRpc,
  formatBriefingClockKst,
  formatBriefingDayLabel,
  formatBriefingTimeKst,
  groupBriefingsByDay,
  withBriefingRestored,
  withBriefingTrashed,
  withEmptyTrash,
  withoutTrashedBriefing,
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
  type Theme,
} from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";
import { trackRowUnderPointer } from "./web";

export type BriefingsData = {
  items: Briefing[];
  trash: Briefing[];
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
const ROW_ID_PREFIX = "paseo-pets-briefing-row-";

type BriefingActions = {
  onOpen(id: string): void;
  onDelete(id: string): void;
  onRestore(id: string): void;
  onPurge(id: string): void;
};

const BriefingRow = memo(function BriefingRow({ item, theme, compact, hovered, selected, actions }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  hovered: boolean;
  selected: boolean;
  actions: BriefingActions;
}) {
  const time = formatBriefingClockKst(item.ts);
  const preview = briefingPreview(item.body);
  const secondary = `${item.channel ? `#${item.channel}${preview ? " · " : ""}` : ""}${preview}`;
  return (
    <View
      nativeID={ROW_ID_PREFIX + item.id}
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
          <View style={{ ...row, gap: 8, paddingRight: hovered ? 32 : 0 }}>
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
      {/* Sibling of the row's button (web cannot nest buttons), level with the title line. */}
      {hovered && (
        <View style={{ ...row, gap: 2, position: "absolute", top: 6, right: 8 }}>
          <RowIconButton theme={theme} icon="Trash2" label={`Delete ${item.title}`} onPress={() => actions.onDelete(item.id)} />
        </View>
      )}
    </View>
  );
});

const TrashRow = memo(function TrashRow({ item, theme, compact, hoverable, hovered, selected, busy, actions }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  hoverable: boolean;
  hovered: boolean;
  selected: boolean;
  busy: boolean;
  actions: BriefingActions;
}) {
  const showActions = !hoverable || hovered;
  const deletedTime = formatBriefingTimeKst(item.deletedAt ?? item.ts);
  const preview = briefingPreview(item.body);
  const secondary = `${item.channel ? `#${item.channel}${preview ? " · " : ""}` : ""}${preview}`;
  return (
    <View
      nativeID={ROW_ID_PREFIX + item.id}
      style={{
        borderRadius: ROW_RADIUS,
        marginBottom: compact ? 4 : 2,
        backgroundColor: selected ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${item.title}${deletedTime ? `, deleted ${deletedTime}` : ""}`}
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
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ ...row, gap: 8, paddingRight: showActions ? (compact ? 72 : 56) : 0 }}>
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: theme.colors.foreground, fontSize: 14, lineHeight: 20, fontWeight: "400" }}
            >
              {item.title}
            </Text>
            {deletedTime && !showActions ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{deletedTime}</Text>
            ) : null}
          </View>
          {secondary ? (
            <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 20 }}>{secondary}</Text>
          ) : null}
        </View>
      </Pressable>
      {showActions && (
        <View style={{ ...row, gap: 2, position: "absolute", top: compact ? 4 : 6, right: 8 }}>
          <RowIconButton
            theme={theme}
            compact={compact}
            icon="RotateCcw"
            label={`Restore ${item.title}`}
            disabled={busy}
            onPress={() => actions.onRestore(item.id)}
          />
          <RowIconButton
            theme={theme}
            compact={compact}
            icon="Trash2"
            label={`Delete permanently ${item.title}`}
            color={theme.colors.statusDanger}
            disabled={busy}
            onPress={() => actions.onPurge(item.id)}
          />
        </View>
      )}
    </View>
  );
});

function BriefingDetail({ item, theme, compact, onBack, backLabel, actions }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  /** Compact layouts only: on Mac the list stays beside the detail. */
  onBack?: () => void;
  backLabel?: string;
  actions: BriefingActions;
}) {
  const trashed = Boolean(item.deletedAt);
  const day = formatBriefingDayLabel(briefingDayKst(item.ts));
  const time = formatBriefingClockKst(item.ts);
  const meta = trashed
    ? [`Deleted ${formatBriefingTimeKst(item.deletedAt!)}`, item.channel ? `#${item.channel}` : ""].filter(Boolean).join(" · ")
    : [day, time, item.channel ? `#${item.channel}` : ""].filter(Boolean).join(" · ");
  return (
    <ScrollView
      key={`detail-${item.id}`}
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: compact ? 16 : 24, paddingTop: compact ? 8 : 16, paddingBottom: 48, flexGrow: 1 }}
    >
      <View style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: 6 }}>
        {onBack && (
          <View style={{ flexDirection: "row", marginLeft: -4, marginBottom: 8 }}>
            <TextAction theme={theme} icon="ChevronLeft" label={backLabel || "Briefings"} color={theme.colors.foregroundMuted} onPress={onBack} />
          </View>
        )}
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <Text selectable style={{ flex: 1, color: theme.colors.foreground, fontSize: compact ? 22 : 20, lineHeight: compact ? 28 : 26, fontWeight: "700" }}>
            {item.title}
          </Text>
          <View style={{ ...row, gap: 2, marginTop: compact ? -2 : 1 }}>
            {trashed ? (
              <>
                <RowIconButton theme={theme} compact={compact} icon="RotateCcw" label="Restore" onPress={() => actions.onRestore(item.id)} />
                <RowIconButton theme={theme} compact={compact} icon="Trash2" label="Delete permanently" color={theme.colors.statusDanger} onPress={() => actions.onPurge(item.id)} />
              </>
            ) : (
              <RowIconButton theme={theme} compact={compact} icon="Trash2" label="Delete" onPress={() => actions.onDelete(item.id)} />
            )}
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
  const [viewTrash, setViewTrash] = useState(false);
  const [openId, setOpenId] = useState<string | null>(targetId || null);
  const [actionError, setActionError] = useState("");
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const autoReadRef = useRef("");
  const listPaneRef = useRef<View>(null);
  const refreshHoveredRow = useRef<(() => void) | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  useEffect(() => {
    if (!confirmEmpty) return;
    const timer = setTimeout(() => setConfirmEmpty(false), 3000);
    return () => clearTimeout(timer);
  }, [confirmEmpty]);

  const listQuery = useQuery<BriefingsData>({
    queryKey,
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return { items: res.items ?? [], trash: res.trash ?? [], unread: res.unread ?? 0 };
    },
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);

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
        return changed ? { ...current, items, unread: Math.max(0, current.unread - 1) } : current;
      });
    },
    onError: (err) => {
      autoReadRef.current = "";
      setActionError(err instanceof Error ? err.message : "Could not mark the briefing read.");
      refresh();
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
        ...current,
        items: current.items.map((item) => (item.read ? item : { ...item, read: true })),
        unread: 0,
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark all briefings read.");
      refresh();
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
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withBriefingTrashed(current, id));
    },
    onSuccess: refresh,
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not delete the briefing.");
      refresh();
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "restore", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      setOpenId((current) => (current === id ? null : current));
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withBriefingRestored(current, id));
    },
    onSuccess: refresh,
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not restore the briefing.");
      refresh();
    },
  });

  const purgeMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "purge", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      setOpenId((current) => (current === id ? null : current));
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withoutTrashedBriefing(current, id));
    },
    onSuccess: refresh,
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not delete the briefing permanently.");
      refresh();
    },
  });

  const emptyTrashMutation = useMutation({
    mutationFn: async () => {
      const res = await call({ op: "emptyTrash" });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: () => {
      setActionError("");
      if (viewTrash) setOpenId(null);
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => current && withEmptyTrash(current));
    },
    onSuccess: refresh,
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not empty Trash.");
      refresh();
    },
  });

  const items = listQuery.data?.items ?? [];
  const trash = listQuery.data?.trash ?? [];
  const unread = listQuery.data?.unread ?? 0;
  const activeOpenItem = !viewTrash && openId ? items.find((item) => item.id === openId) : undefined;
  const trashOpenItem = viewTrash && openId ? trash.find((item) => item.id === openId) : undefined;
  const openItem = activeOpenItem ?? trashOpenItem;

  // Deep link (notification tap): open the target in the inbox and refresh in case it just arrived.
  useEffect(() => {
    if (!targetId) return;
    setViewTrash(false);
    setOpenId(targetId);
    autoReadRef.current = "";
    refresh();
  }, [targetId]);

  // Opening an active briefing marks it read on both Mac two-pane and iPhone detail.
  useEffect(() => {
    if (!activeOpenItem) {
      if (!openId) autoReadRef.current = "";
      return;
    }
    if (activeOpenItem.read || autoReadRef.current === activeOpenItem.id) return;
    autoReadRef.current = activeOpenItem.id;
    readMutation.mutate(activeOpenItem.id);
  }, [activeOpenItem?.id, activeOpenItem?.read, openId]);

  // Stable, so memoized rows skip re-rendering when the screen does.
  const mutationsRef = useRef({
    remove: deleteMutation.mutate,
    restore: restoreMutation.mutate,
    purge: purgeMutation.mutate,
  });
  mutationsRef.current = {
    remove: deleteMutation.mutate,
    restore: restoreMutation.mutate,
    purge: purgeMutation.mutate,
  };
  const actions = useMemo<BriefingActions>(() => ({
    onOpen: (id) => setOpenId(id),
    onDelete: (id) => mutationsRef.current.remove(id),
    onRestore: (id) => mutationsRef.current.restore(id),
    onPurge: (id) => mutationsRef.current.purge(id),
  }), []);

  const queryError = listQuery.error instanceof Error ? listQuery.error.message : "";
  const errorText = actionError || queryError;
  const twoPane = !layout.compact;
  const hoverable = twoPane && Platform.OS === "web";

  useLayoutEffect(() => {
    if (!hoverable) {
      setHoveredId(null);
      return;
    }
    const tracker = trackRowUnderPointer(listPaneRef.current, ROW_ID_PREFIX, setHoveredId);
    refreshHoveredRow.current = tracker?.refresh ?? null;
    return () => {
      tracker?.dispose();
      refreshHoveredRow.current = null;
    };
  }, [hoverable]);

  useLayoutEffect(() => {
    refreshHoveredRow.current?.();
  }, [listQuery.data, viewTrash, errorText]);

  // Compact: the detail replaces the list, with a back link.
  if (!twoPane && openItem) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <BriefingsLiveSync queryKey={queryKey} />
        <BriefingDetail
          item={openItem}
          theme={theme}
          compact
          backLabel={viewTrash ? "Trash" : "Briefings"}
          onBack={() => {
            autoReadRef.current = "";
            setOpenId(null);
          }}
          actions={actions}
        />
      </View>
    );
  }

  const sections = groupBriefingsByDay(items);
  const trashBusy = restoreMutation.isPending || purgeMutation.isPending || emptyTrashMutation.isPending;

  const list = (
    <ScrollView
      key={viewTrash ? "trash" : "list"}
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: twoPane ? 8 : 12, paddingTop: twoPane ? 8 : 16, paddingBottom: 24, flexGrow: 1 }}
    >
      <View style={{ width: "100%", maxWidth: 720, alignSelf: "center", flexGrow: 1 }}>
        {viewTrash ? (
          <>
            <View style={{ ...row, justifyContent: "space-between", minHeight: 32, paddingHorizontal: ROW_PAD_X }}>
              <View style={{ marginLeft: -4 }}>
                <TextAction
                  theme={theme}
                  icon="ChevronLeft"
                  label="Briefings"
                  color={theme.colors.foregroundMuted}
                  onPress={() => {
                    setConfirmEmpty(false);
                    setOpenId(null);
                    setViewTrash(false);
                  }}
                />
              </View>
              {trash.length > 0 && (
                <TextAction
                  theme={theme}
                  label={confirmEmpty ? `Empty ${trash.length} in Trash?` : "Empty Trash"}
                  color={confirmEmpty ? theme.colors.statusDanger : theme.colors.foregroundMuted}
                  busy={emptyTrashMutation.isPending}
                  onPress={() => {
                    if (!confirmEmpty) { setConfirmEmpty(true); return; }
                    setConfirmEmpty(false);
                    emptyTrashMutation.mutate();
                  }}
                />
              )}
            </View>

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingHorizontal: ROW_PAD_X, paddingTop: 4, paddingBottom: 10 }}>
              Deleted briefings are permanently removed after 30 days.
            </Text>

            {errorText !== "" && (
              <View style={{ paddingVertical: 8 }}>
                <StatusBanner theme={theme} text={errorText} />
              </View>
            )}

            {listQuery.isPending ? (
              <LoadingState theme={theme} label="Loading Trash…" />
            ) : trash.length === 0 ? (
              <EmptyState theme={theme} icon="Trash2" title="Trash is empty" hint="Deleted briefings stay here for 30 days." />
            ) : (
              trash.map((item) => (
                <TrashRow
                  key={item.id}
                  item={item}
                  theme={theme}
                  compact={layout.compact}
                  hoverable={hoverable}
                  hovered={hoverable && item.id === hoveredId}
                  selected={twoPane && item.id === openItem?.id}
                  busy={trashBusy}
                  actions={actions}
                />
              ))
            )}
          </>
        ) : (
          <>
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
                      hovered={hoverable && item.id === hoveredId}
                      selected={twoPane && item.id === openItem?.id}
                      actions={actions}
                    />
                  ))}
                </View>
              ))
            )}

            {!listQuery.isPending && (
              <View style={{ marginTop: "auto", paddingTop: items.length > 0 ? 16 : 8 }}>
                <View style={{ marginBottom: 8 }}>
                  <Hairline theme={theme} />
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={trash.length > 0 ? `Trash, ${trash.length}` : "Trash"}
                  onPress={() => {
                    setConfirmEmpty(false);
                    setOpenId(null);
                    setViewTrash(true);
                  }}
                  style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
                    ...row,
                    justifyContent: "space-between",
                    minHeight: layout.compact ? 44 : 36,
                    paddingHorizontal: ROW_PAD_X,
                    borderRadius: ROW_RADIUS,
                    backgroundColor: pressed ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
                  })}
                >
                  <View style={{ ...row, gap: 8 }}>
                    <Icon name="Trash2" size={15} color={theme.colors.foregroundMuted} />
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Trash</Text>
                  </View>
                  <View style={{ ...row, gap: 6 }}>
                    {trash.length > 0 && (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
                        {trash.length}
                      </Text>
                    )}
                    <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                  </View>
                </Pressable>
              </View>
            )}
          </>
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
      <View ref={listPaneRef} style={{ width: LIST_PANE_WIDTH, borderRightWidth: 1, borderRightColor: theme.colors.border }}>
        {list}
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        {openItem ? (
          <BriefingDetail item={openItem} theme={theme} compact={false} actions={actions} />
        ) : viewTrash ? (
          trash.length > 0 ? <EmptyState theme={theme} icon="Trash2" title="No deleted briefing selected" hint="Pick one from Trash to read, restore, or delete permanently." /> : null
        ) : items.length > 0 ? (
          <EmptyState theme={theme} icon="Inbox" title="No briefing selected" hint="Pick one from the list." />
        ) : null}
      </View>
    </View>
  );
}
