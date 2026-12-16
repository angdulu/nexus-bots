import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { BriefingNotification } from "./client/briefings";
import { RolloverTimelineCard } from "./client/rollover-timeline";
import { BotsSidebar } from "./client/sidebar";
import { BRIEFINGS_SCREEN_ID } from "./shared/briefings";
import {
  ROLLOVER_TIMELINE_KIND,
  ROLLOVER_TIMELINE_VERSION,
  rolloverTimelineDataSchema,
  type RolloverTimelineData,
} from "./shared/bots";

function OpenChat({ navigation, params }: PluginScreenProps) {
  const { agentId, workspaceId, serverId } = params;
  useEffect(() => {
    if (!navigation || !serverId) return;
    if (agentId) navigation.openAgent({ agentId, serverId });
    else if (workspaceId) navigation.openWorkspace({ workspaceId, serverId });
  }, [navigation, agentId, workspaceId, serverId]);
  return null;
}

export default function contribute(client: PluginClientContext) {
  // Plugin data is pushed through change subscriptions, so cached lists stay valid between
  // events: no refetch on every sidebar mount/drawer open, no focus refetch, one retry.
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { staleTime: 60_000, gcTime: 10 * 60_000, refetchOnWindowFocus: false, refetchOnReconnect: true, retry: 1 },
    },
  });

  function Sidebar(props: PluginSidebarItemProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <BotsSidebar key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  function NotificationDetail(props: PluginScreenProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <BriefingNotification key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  async function openRolloverChat(agentId: string, serverId: string) {
    const target = await client.paseo.agents.ref(agentId).refresh().catch(() => null);
    const workspaceId = target?.agent.workspaceId;
    if (workspaceId) {
      try {
        // The built-in panel pins the tab so Paseo keeps archived chats visible.
        client.workspaceLayout(workspaceId).open({ panelId: "paseo/agent", params: { agentId } });
        client.openScreen({ screenId: "open-chat", params: { workspaceId, serverId } });
        return;
      } catch {
        // Navigation can still load the target if the workspace layout is not ready.
      }
    }
    client.openScreen({ screenId: "open-chat", params: { agentId, serverId } });
  }

  function RolloverItem(props: PluginTimelineItemProps<RolloverTimelineData>) {
    return <RolloverTimelineCard {...props} onOpenAgent={(id, serverId) => void openRolloverChat(id, serverId)} />;
  }

  const removeSidebar = client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: Sidebar });
  const removeOpenChatScreen = client.addScreen({ id: "open-chat", title: "Bots", Component: OpenChat });
  const removeBriefingNotification = client.addScreen({ id: BRIEFINGS_SCREEN_ID, title: "Briefing", Component: NotificationDetail });
  const removeRolloverRenderer = client.addTimelineRenderer({
    kind: ROLLOVER_TIMELINE_KIND,
    version: ROLLOVER_TIMELINE_VERSION,
    schema: rolloverTimelineDataSchema,
    Component: RolloverItem,
  });
  return () => {
    removeSidebar();
    removeOpenChatScreen();
    removeBriefingNotification();
    removeRolloverRenderer();
    queryClient.clear();
  };
}
