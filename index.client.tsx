import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { BriefingsScreen } from "./client/briefings";
import { BotsSidebar } from "./client/sidebar";
import { BRIEFINGS_SCREEN_ID } from "./shared/briefings";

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
  const queryClient = new QueryClient();

  function Sidebar(props: PluginSidebarItemProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <BotsSidebar key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  function Briefings(props: PluginScreenProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <BriefingsScreen key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  const removeSidebar = client.addSidebarHeaderItem({ id: "pets", title: "Bots", Component: Sidebar });
  const removeOpenChatScreen = client.addScreen({ id: "open-chat", title: "Bots", Component: OpenChat });
  const removeBriefingsScreen = client.addScreen({ id: BRIEFINGS_SCREEN_ID, title: "Briefings", Component: Briefings });

  return () => {
    removeSidebar();
    removeOpenChatScreen();
    removeBriefingsScreen();
    queryClient.clear();
  };
}
