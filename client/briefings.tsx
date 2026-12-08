import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  briefingChanges,
  briefingDayKst,
  briefingPreview,
  briefingsRpc,
  formatBriefingClockKst,
  formatBriefingDayLabel,
  groupBriefingsByDay,
  type Briefing,
} from "../shared/briefings";
import {
  EmptyState,
  Hairline,
  LoadingState,
  SectionHeader,
  StatusBanner,
  TextAction,
  row,
  screenMetrics,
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

// Unread dot column (8) + gap (10).
const TEXT_INSET = 18;

const BriefingRow = memo(function BriefingRow({ item, theme, compact, onOpen }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  onOpen(id: string): void;
}) {
  const m = screenMetrics(compact);
  const time = formatBriefingClockKst(item.ts);
  const preview = briefingPreview(item.body);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.read ? "" : "Unread. "}${item.title}${time ? `, ${time}` : ""}`}
      onPress={() => onOpen(item.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 10,
        minHeight: m.rowMinHeight,
        paddingVertical: 10,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <View style={{ width: 8, paddingTop: Math.round(m.title * 0.45) }}>
        {!item.read && <View accessible={false} style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.colors.accent }} />}
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ ...row, gap: 12, alignItems: "baseline" }}>
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: theme.colors.foreground, fontSize: m.title, fontWeight: item.read ? "400" : "600" }}
          >
            {item.title}
          </Text>
          {time ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{time}</Text> : null}
        </View>
        {preview || item.channel ? (
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: m.secondary }}>
            {item.channel ? `#${item.channel}${preview ? " · " : ""}` : ""}{preview}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
});

function BriefingDetail({ item, theme, compact, onBack }: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  onBack(): void;
}) {
  const m = screenMetrics(compact);
  const day = formatBriefingDayLabel(briefingDayKst(item.ts));
  const time = formatBriefingClockKst(item.ts);
  const meta = [day, time, item.channel ? `#${item.channel}` : ""].filter(Boolean).join(" · ");
  return (
    <ScrollView
      key={`detail-${item.id}`}
      style={{ flex: 1 }}
      contentContainerStyle={{ paddingHorizontal: m.padX, paddingTop: m.padTop, paddingBottom: 48, flexGrow: 1 }}
    >
      <View style={{ width: "100%", maxWidth: 680, alignSelf: "center", gap: 6 }}>
        <View style={{ flexDirection: "row", marginLeft: -4, marginBottom: 8 }}>
          <TextAction theme={theme} icon="ChevronLeft" label="Briefings" color={theme.colors.foregroundMuted} onPress={onBack} />
        </View>
        <Text selectable style={{ color: theme.colors.foreground, fontSize: compact ? 22 : 20, lineHeight: compact ? 28 : 26, fontWeight: "700" }}>
          {item.title}
        </Text>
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
  const m = screenMetrics(layout.compact);

  const targetId = params.id?.trim() || "";
  const [openId, setOpenId] = useState<string | null>(targetId || null);
  const [actionError, setActionError] = useState("");
  const autoReadRef = useRef("");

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

  const onOpen = useCallback((id: string) => setOpenId(id), []);

  const queryError = listQuery.error instanceof Error ? listQuery.error.message : "";
  const errorText = actionError || queryError;

  if (openItem) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <BriefingsLiveSync queryKey={queryKey} />
        <BriefingDetail item={openItem} theme={theme} compact={layout.compact} onBack={() => setOpenId(null)} />
      </View>
    );
  }

  const sections = groupBriefingsByDay(items);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <BriefingsLiveSync queryKey={queryKey} />
      <ScrollView
        key="list"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: m.padX, paddingTop: m.padTop, paddingBottom: 48, flexGrow: 1 }}
      >
        <View style={{ width: "100%", maxWidth: m.maxWidth, alignSelf: "center" }}>
          {items.length > 0 && (
            <View style={{ ...row, justifyContent: "space-between", minHeight: 32 }}>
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
                <SectionHeader theme={theme} first={sectionIndex === 0} label={section.label} />
                {section.items.map((item, index) => (
                  <View key={item.id}>
                    {index > 0 && <Hairline theme={theme} inset={TEXT_INSET} />}
                    <BriefingRow item={item} theme={theme} compact={layout.compact} onOpen={onOpen} />
                  </View>
                ))}
              </View>
            ))
          )}
        </View>
      </ScrollView>
    </View>
  );
}
