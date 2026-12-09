import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  PluginAgentCommandContext,
  PluginClientContext,
  PluginGlobalCommandContext,
  PluginScreenProps,
  PluginSidebarItemProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { BriefingsScreen } from "./client/briefings";
import { RolloverTimelineCard } from "./client/rollover-timeline";
import { BotsSidebar } from "./client/sidebar";
import { TodosScreen } from "./client/todos";
import { BRIEFINGS_SCREEN_ID } from "./shared/briefings";
import {
  BOT_ID_LABEL_KEY,
  BOT_ID_METADATA_KEY,
  ROLLOVER_TIMELINE_KIND,
  ROLLOVER_TIMELINE_VERSION,
  botChanges,
  botRpc,
  type ClosedBot,
  rolloverTimelineDataSchema,
  type RolloverTimelineData,
} from "./shared/bots";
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
  const fromMeta = agent.metadata?.[BOT_ID_METADATA_KEY];
  if (typeof fromMeta === "string" && fromMeta) return fromMeta;
  return undefined;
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

  async function triggerBotSessionRotation(
    { agent, rpc, openScreen }: PluginAgentCommandContext,
    wrapUp: boolean,
  ) {
    const botId = resolveAgentBotId(agent);
    const res = await rpc(botRpc, {
      op: "newSession",
      ...(botId ? { id: botId } : {}),
      agentId: agent.id,
      ...(wrapUp ? { wrapUp: true } : {}),
    });
    if (res.agent) {
      void queryClient.invalidateQueries({ queryKey: ["nexus-bots", "list"] });
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
    }
  }

  let closedBot: ClosedBot | undefined;
  let reopening = false;
  const removeClosedBotSubscription = client.subscribe(botChanges, {}, (event) => {
    closedBot = event.closedBot;
  });

  // The v0.20.2 dispatcher honors a synchronous decline from a plugin action.
  // Keep the host's New terminal binding available when there is no bot to reopen.
  const reopenClosedBot: (ctx: PluginGlobalCommandContext) => void = ({ rpc, openScreen }) => {
    if (reopening) return;
    if (!closedBot || closedBot.expiresAt <= Date.now()) return { handled: false } as const;
    const agentId = closedBot.agentId;
    reopening = true;
    return rpc(botRpc, { op: "reopenRecent", agentId })
      .then((res) => {
        if (res.error) throw new Error(res.error);
        if (closedBot?.agentId === agentId) closedBot = undefined;
        if (res.agent) {
          openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
        }
      })
      .finally(() => { reopening = false; });
  };

  const removeReopenAction = client.addAction({
    id: "reopen-closed-bot",
    title: "Reopen closed bot",
    context: "global",
    run: reopenClosedBot,
  });
  const removeReopenBinding = client.addKeybinding({ action: "reopen-closed-bot", combo: "Cmd+Shift+T" });

  const removeSidebar = client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: Sidebar });
  const removeOpenChatScreen = client.addScreen({ id: "open-chat", title: "Bots", Component: OpenChat });
  const removeBriefingsScreen = client.addScreen({ id: BRIEFINGS_SCREEN_ID, title: "Briefings", Component: Briefings });
  const removeTodosScreen = client.addScreen({ id: TODOS_SCREEN_ID, title: "To-dos", Component: Todos });
  const removeRolloverRenderer = client.addTimelineRenderer({
    kind: ROLLOVER_TIMELINE_KIND,
    version: ROLLOVER_TIMELINE_VERSION,
    schema: rolloverTimelineDataSchema,
    Component: RolloverItem,
  });
  const removeNewSessionCommand = client.addCommandCenterItem({
    id: "new-bot-session",
    title: "New bot session",
    icon: "RotateCcw",
    keywords: ["new", "reset", "bot", "session", "clear"],
    context: "agent",
    onSelect: (ctx) => triggerBotSessionRotation(ctx, false),
  });
  const removeRolloverCommand = client.addCommandCenterItem({
    id: "wrap-up-rollover-bot-session",
    title: "Wrap up & roll over bot session",
    icon: "ArrowRight",
    keywords: ["wrap", "rollover", "memory", "bot", "session"],
    context: "agent",
    onSelect: (ctx) => triggerBotSessionRotation(ctx, true),
  });
  // Verified against live Claude (82 cmds) & Antigravity (27 cmds) agent.commands(): neither defines /new.
  const removeNewSlash = client.addSlashCommand({
    name: "new",
    description: "Start a fresh session for this native bot",
    argumentHint: "",
    context: "agent",
    onSubmit: (ctx) => triggerBotSessionRotation(ctx, false),
  });
  const removeRolloverSlash = client.addSlashCommand({
    name: "rollover",
    description: "Save memory and roll over this native bot to a fresh session",
    argumentHint: "",
    context: "agent",
    onSubmit: (ctx) => triggerBotSessionRotation(ctx, true),
  });

  return () => {
    removeClosedBotSubscription();
    removeReopenBinding();
    removeReopenAction();
    removeSidebar();
    removeOpenChatScreen();
    removeBriefingsScreen();
    removeTodosScreen();
    removeRolloverRenderer();
    removeNewSessionCommand();
    removeRolloverCommand();
    removeNewSlash();
    removeRolloverSlash();
    queryClient.clear();
  };
}
