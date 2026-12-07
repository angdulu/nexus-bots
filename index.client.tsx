import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PluginAgentCommandContext,
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { BriefingsScreen } from "./client/briefings";
import { BotsSidebar } from "./client/sidebar";
import { TodosScreen } from "./client/todos";
import { BRIEFINGS_SCREEN_ID } from "./shared/briefings";
import { BOT_ID_LABEL_KEY, PET_ID_KEY, petRpc } from "./shared/pets";
import { TODOS_SCREEN_ID } from "./shared/todos";

function OpenChat({ navigation, params }: PluginScreenProps) {
  const { agentId, workspaceId, serverId } = params;
  useEffect(() => {
    if (!navigation || !serverId) return;
    if (agentId) navigation.openAgent({ agentId, serverId });
    else if (workspaceId) navigation.openWorkspace({ workspaceId, serverId });
  }, [navigation, agentId, workspaceId, serverId]);
  return null;
}

function resolveAgentBotId(agent: PluginAgentCommandContext["agent"]): string | undefined {
  const fromLabel = agent.labels?.[BOT_ID_LABEL_KEY];
  if (typeof fromLabel === "string" && fromLabel) return fromLabel;
  const fromMeta = agent.metadata?.[PET_ID_KEY];
  if (typeof fromMeta === "string" && fromMeta) return fromMeta;
  return undefined;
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

  function Todos(props: PluginScreenProps) {
    return (
      <QueryClientProvider client={queryClient}>
        <TodosScreen key={props.host.id} {...props} />
      </QueryClientProvider>
    );
  }

  async function triggerNewBotSession({ agent, rpc, openScreen }: PluginAgentCommandContext) {
    const botId = resolveAgentBotId(agent);
    const res = await rpc(petRpc, {
      op: "newSession",
      ...(botId ? { id: botId } : {}),
      agentId: agent.id,
    });
    if (res.agent) {
      void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list"] });
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
    }
  }

  const removeSidebar = client.addSidebarHeaderItem({ id: "pets", title: "Bots", Component: Sidebar });
  const removeOpenChatScreen = client.addScreen({ id: "open-chat", title: "Bots", Component: OpenChat });
  const removeBriefingsScreen = client.addScreen({ id: BRIEFINGS_SCREEN_ID, title: "Briefings", Component: Briefings });
  const removeTodosScreen = client.addScreen({ id: TODOS_SCREEN_ID, title: "To-dos", Component: Todos });
  const removeNewSessionCommand = client.addCommandCenterItem({
    id: "new-bot-session",
    title: "New bot session",
    icon: "RotateCcw",
    keywords: ["new", "reset", "bot", "session", "clear"],
    context: "agent",
    onSelect: triggerNewBotSession,
  });
  // Verified against live Claude (82 cmds) & Antigravity (27 cmds) agent.commands(): neither defines /new.
  const removeNewSlash = client.addSlashCommand({
    name: "new",
    description: "Start a fresh session for this native bot",
    argumentHint: "",
    context: "agent",
    onSubmit: triggerNewBotSession,
  });

  return () => {
    removeSidebar();
    removeOpenChatScreen();
    removeBriefingsScreen();
    removeTodosScreen();
    removeNewSessionCommand();
    removeNewSlash();
    queryClient.clear();
  };
}
