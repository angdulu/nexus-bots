import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { PetsSidebar } from "./client/sidebar";

function OpenChat({ navigation, params }: PluginScreenProps) {
  const { agentId, serverId } = params;
  useEffect(() => {
    if (navigation && agentId && serverId) {
      navigation.openAgent({ agentId, serverId });
    }
  }, [navigation, agentId, serverId]);
  return null;
}

export default function contribute(client: PluginClientContext) {
  const queryClient = new QueryClient();

  function Sidebar(props: PluginSidebarItemProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <PetsSidebar key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  const removeSidebar = client.addSidebarHeaderItem({ id: "pets", title: "Pets", Component: Sidebar });
  const removeScreen = client.addScreen({ id: "open-chat", title: "Pets", Component: OpenChat });

  return () => {
    removeSidebar();
    removeScreen();
    queryClient.clear();
  };
}
