import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { briefingsRpc } from "../shared/briefings";
import { EmptyState, LoadingState } from "./ui";

// Unaddressed notifications link directly to one item. Never fetch the inbox.
export function BriefingNotification({ theme, host, layout, params }: PluginScreenProps) {
  const call = useRpc(briefingsRpc);
  const id = params.id?.trim() ?? "";
  const item = useQuery({
    queryKey: ["nexus-bots", "notification", host.id, id],
    enabled: Boolean(id),
    gcTime: 0,
    queryFn: async () => {
      const result = await call({ op: "read", id });
      if (result.error || !result.item) throw new Error(result.error ?? "Briefing unavailable");
      return result.item;
    },
  });
  if (item.isLoading) return <LoadingState theme={theme} label="Loading briefing…" />;
  if (!item.data) return <EmptyState theme={theme} icon="Inbox" title="Briefing unavailable" />;
  return (
    <ScrollView contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 12 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "600" }}>{item.data.title}</Text>
      {item.data.body.trim() ? <Markdown>{item.data.body}</Markdown> : null}
    </ScrollView>
  );
}
