import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { BotsSidebar } from "./client/sidebar";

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

  const removeSidebar = client.addSidebarHeaderItem({ id: "pets", title: "Bots", Component: Sidebar });
  const removeScreen = client.addScreen({ id: "open-chat", title: "Bots", Component: OpenChat });

  return () => {
    removeSidebar();
    removeScreen();
    queryClient.clear();
  };
}
