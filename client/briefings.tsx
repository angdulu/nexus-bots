import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  ActivityIndicator,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  briefingChanges,
  briefingsRpc,
  formatBriefingTimeKst,
  type Briefing,
} from "../shared/briefings";
import { Button, Label, StatusBanner, row, type Theme } from "./ui";

export type BriefingsData = {
  items: Briefing[];
  unread: number;
};

export function briefingsQueryKey(hostId: string) {
  return ["paseo-pets", "briefings", hostId] as const;
}

function BriefingRow({
  item,
  theme,
  compact,
  expanded,
  onToggle,
  onLayout,
}: {
  item: Briefing;
  theme: Theme;
  compact: boolean;
  expanded: boolean;
  onToggle(): void;
  onLayout(event: LayoutChangeEvent): void;
}) {
  const time = formatBriefingTimeKst(item.ts);
  const padX = compact ? 12 : 16;
  const padY = compact ? 12 : 14;
  return (
    <View
      onLayout={onLayout}
      style={{
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: expanded ? theme.colors.accent : theme.colors.border,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${item.title}${time ? `, ${time}` : ""}${item.read ? "" : ", unread"}`}
        onPress={onToggle}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingHorizontal: padX,
          paddingVertical: padY,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        {!item.read && (
          <View
            accessible={false}
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              marginTop: 7,
              backgroundColor: theme.colors.accent,
            }}
          />
        )}
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            numberOfLines={expanded ? undefined : 2}
            style={{
              color: theme.colors.foreground,
              fontSize: 15,
              lineHeight: 21,
              fontWeight: item.read ? "500" : "700",
            }}
          >
            {item.title}
          </Text>
          {item.channel ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              #{item.channel}
            </Text>
          ) : null}
        </View>
        <View style={{ ...row, gap: 6, flexShrink: 0, marginTop: 2 }}>
          {time ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {time}
            </Text>
          ) : null}
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={16}
            color={theme.colors.foregroundMuted}
          />
        </View>
      </Pressable>
      {expanded && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingHorizontal: padX,
            paddingVertical: padY,
          }}
        >
          {item.body.trim() ? (
            <Markdown>{item.body}</Markdown>
          ) : (
            <Label theme={theme} muted size="caption">No additional details.</Label>
          )}
        </View>
      )}
    </View>
  );
}

export function BriefingsScreen({ theme, host, layout, params }: PluginScreenProps) {
  const call = useRpc(briefingsRpc);
  const queryClient = useQueryClient();
  const queryKey = briefingsQueryKey(host.id);

  const targetId = params.id?.trim() || "";
  const [expandedId, setExpandedId] = useState<string | null>(targetId || null);
  const [actionError, setActionError] = useState("");

  const scrollRef = useRef<NativeScrollView | null>(null);
  const listTopRef = useRef(0);
  const itemOffsetsRef = useRef<Record<string, number>>({});
  const scrolledTargetRef = useRef("");
  const autoReadTargetRef = useRef("");

  const listQuery = useQuery<BriefingsData>({
    queryKey,
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return { items: res.items ?? [], unread: res.unread ?? 0 };
    },
  });

  useSubscription(briefingChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey });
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
        let decremented = false;
        const items = current.items.map((item) => {
          if (item.id !== id || item.read) return item;
          decremented = true;
          return { ...item, read: true };
        });
        if (!decremented) return current;
        return { items, unread: Math.max(0, current.unread - 1) };
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark briefing read.");
      void queryClient.invalidateQueries({ queryKey });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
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
      queryClient.setQueryData<BriefingsData>(queryKey, (current) => {
        if (!current) return current;
        return {
          items: current.items.map((item) => (item.read ? item : { ...item, read: true })),
          unread: 0,
        };
      });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "Could not mark all briefings read.");
      void queryClient.invalidateQueries({ queryKey });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const items = listQuery.data?.items ?? [];
  const unread = listQuery.data?.unread ?? 0;

  function tryScrollTo(id: string) {
    if (!id || scrolledTargetRef.current === id) return;
    const itemY = itemOffsetsRef.current[id];
    if (itemY === undefined) return;
    scrolledTargetRef.current = id;
    scrollRef.current?.scrollTo({
      y: Math.max(0, listTopRef.current + itemY - 12),
      animated: true,
    });
  }

  useEffect(() => {
    if (!targetId) return;
    setExpandedId(targetId);
    scrolledTargetRef.current = "";
    autoReadTargetRef.current = "";
    void queryClient.invalidateQueries({ queryKey });
  }, [targetId]);

  useEffect(() => {
    if (!targetId) return;
    const match = items.find((item) => item.id === targetId);
    if (!match) return;
    tryScrollTo(targetId);
    if (!match.read && autoReadTargetRef.current !== targetId) {
      autoReadTargetRef.current = targetId;
      readMutation.mutate(targetId);
    }
  }, [targetId, items]);

  function handleToggle(item: Briefing) {
    const opening = expandedId !== item.id;
    setExpandedId(opening ? item.id : null);
    if (opening && !item.read) {
      readMutation.mutate(item.id);
    }
  }

  const queryError = listQuery.error instanceof Error ? listQuery.error.message : "";
  const errorText = actionError || queryError;
  const summaryText = unread > 0
    ? `${unread} unread · ${items.length} total`
    : `${items.length} ${items.length === 1 ? "briefing" : "briefings"}`;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: layout.compact ? 12 : 24,
          paddingVertical: layout.compact ? 12 : 20,
          flexGrow: 1,
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: layout.compact ? undefined : 780,
            alignSelf: "center",
            gap: 12,
          }}
        >
          <View style={{ ...row, justifyContent: "space-between", flexWrap: "wrap" }}>
            <Label theme={theme} muted size="caption">
              {listQuery.isPending ? "Loading briefings…" : summaryText}
            </Label>
            <Button
              theme={theme}
              label="Mark all read"
              icon="Check"
              disabled={unread === 0}
              busy={readAllMutation.isPending}
              onPress={() => readAllMutation.mutate()}
            />
          </View>

          {errorText !== "" && <StatusBanner theme={theme} text={errorText} />}

          {listQuery.isPending ? (
            <View style={{ ...row, justifyContent: "center", paddingVertical: 32 }}>
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
              <Label theme={theme} muted>Loading briefings…</Label>
            </View>
          ) : items.length === 0 ? (
            <View
              style={{
                backgroundColor: theme.colors.surface1,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                paddingHorizontal: 20,
                paddingVertical: 28,
                alignItems: "center",
                gap: 8,
              }}
            >
              <Icon name="Inbox" size={24} color={theme.colors.foregroundMuted} />
              <Label theme={theme} strong>No briefings yet</Label>
              <Label theme={theme} muted size="caption">
                Summaries and alerts sent to Paseo will appear here.
              </Label>
            </View>
          ) : (
            <View
              onLayout={(event) => {
                listTopRef.current = event.nativeEvent.layout.y;
                if (targetId) tryScrollTo(targetId);
              }}
              style={{ gap: 8 }}
            >
              {items.map((item) => (
                <BriefingRow
                  key={item.id}
                  item={item}
                  theme={theme}
                  compact={layout.compact}
                  expanded={expandedId === item.id}
                  onToggle={() => handleToggle(item)}
                  onLayout={(event) => {
                    itemOffsetsRef.current[item.id] = event.nativeEvent.layout.y;
                    if (item.id === targetId) tryScrollTo(targetId);
                  }}
                />
              ))}
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
