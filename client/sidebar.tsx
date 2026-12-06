import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAgent, useComposers, useRpc, useSubscription, type PluginComposer, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { petChanges, petRpc, type Pet } from "../shared/pets";
import { BotSettings } from "./settings";
import { Label, Portrait, StatusBanner, row, type Theme } from "./ui";

const COLUMN_GAP = 6;
const MIN_TILE_WIDTH = 80;

function formatOpenError(code: string | undefined, bot: Pet): string {
  const ch = bot.discordChannelName ? `#${bot.discordChannelName}` : "channel";
  switch (code) {
    case "CHANNEL_NOT_CONFIGURED":
      return `Set a Discord channel in ${bot.name}'s settings first.`;
    case "CHANNEL_NOT_FOUND":
      return `No Paseo workspace found for ${ch}. Send a message in Discord first.`;
    case "CHANNEL_NO_MAIN_TAB":
      return `No active main chat in ${ch}. Send a message or run /new in Discord.`;
    case "BOT_NOT_FOUND":
      return "Bot not found.";
    default:
      return code || "Could not open bot chat.";
  }
}

function BotAvatarWithStatus({ bot, hostId, theme, backdrop }: {
  bot: Pet;
  hostId: string;
  theme: Theme;
  backdrop: string;
}) {
  const agentId = bot.resolvedAgentId ?? "";
  const state = useAgent({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }, (agent) => ({
    status: agent.status,
    attentionReason: agent.attentionReason,
    requiresAttention: !agent.background && agent.requiresAttention,
  }));
  const running = Boolean(agentId) && (state?.status === "running" || state?.status === "initializing");
  const badgeColor = !agentId
    ? null
    : state?.attentionReason === "permission"
      ? theme.colors.statusWarning
      : state?.requiresAttention && state.attentionReason === "error"
        ? theme.colors.statusDanger
        : running
          ? theme.colors.accent
          : state?.requiresAttention && state.attentionReason === "finished"
            ? theme.colors.statusSuccess
            : null;

  return (
    <View>
      <Portrait pet={bot} size={30} />
      {badgeColor && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            right: 0,
            bottom: 1,
            width: 9,
            height: 9,
            borderRadius: 5,
            backgroundColor: backdrop,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badgeColor }} />
        </View>
      )}
    </View>
  );
}

function BotTile({ bot, hostId, theme, focusedComposer, width, touchLayout, onOpen, onSettings }: {
  bot: Pet;
  hostId: string;
  theme: Theme;
  focusedComposer?: PluginComposer;
  width: number | "100%";
  touchLayout: boolean;
  onOpen(): void;
  onSettings(): void;
}) {
  const [botComposer] = useComposers({ agentId: bot.resolvedAgentId ?? "" });
  const active = Boolean(bot.resolvedAgentId && focusedComposer && botComposer === focusedComposer);
  const [hovered, setHovered] = useState(false);
  const bg = active || hovered ? theme.colors.surface1 : "transparent";
  const backdrop = bg === "transparent" ? theme.colors.surface0 : bg;
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ width, borderRadius: 8, backgroundColor: bg }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={bot.name}
        onPress={onOpen}
        style={({ pressed }) => ({
          minHeight: 52,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: active ? theme.colors.border : "transparent",
          paddingHorizontal: 4,
          paddingVertical: 4,
          alignItems: "center",
          justifyContent: "center",
          gap: 2,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <BotAvatarWithStatus bot={bot} hostId={hostId} theme={theme} backdrop={backdrop} />
        <Text
          numberOfLines={1}
          style={{
            alignSelf: "stretch",
            textAlign: "center",
            color: theme.colors.foreground,
            fontSize: 12,
            fontWeight: active ? "600" : "400",
          }}
        >
          {bot.name}
        </Text>
      </Pressable>
      {(touchLayout || hovered) && (
        <View pointerEvents="box-none" style={{ position: "absolute", top: 0, right: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${bot.name} settings`}
            hitSlop={8}
            onPress={onSettings}
            style={({ pressed }) => ({
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Settings2" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      )}
    </View>
  );
}

export function BotsSidebar({ theme, host, layout, openScreen }: PluginSidebarItemProps) {
  const call = useRpc(petRpc);
  const queryClient = useQueryClient();
  const [focusedComposer] = useComposers({ focused: true });
  const [gridWidth, setGridWidth] = useState(0);
  const [modal, setModal] = useState<{ bot?: Pet } | null>(null);
  const [error, setError] = useState("");
  const latestOpen = useRef(0);

  const listQuery = useQuery({
    queryKey: ["paseo-pets", "list", host.id],
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return res.pets ?? [];
    },
  });

  useSubscription(petChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
  });

  const bots = listQuery.data ?? [];
  const touchLayout = layout.compact || layout.platform !== "web";
  const columns = Math.max(1, Math.floor((gridWidth + COLUMN_GAP) / (MIN_TILE_WIDTH + COLUMN_GAP)));
  const tileWidth = gridWidth ? Math.floor((gridWidth - (columns - 1) * COLUMN_GAP) / columns) : "100%";

  async function handleOpen(bot: Pet) {
    const seq = ++latestOpen.current;
    setError("");
    try {
      const res = await call({ op: "open", id: bot.id });
      if (seq !== latestOpen.current) return;
      if (!res.error && !res.agent && res.workspace) {
        openScreen({ screenId: "open-chat", params: { workspaceId: res.workspace.id, serverId: res.workspace.hostId } });
        return;
      }
      if (res.error || !res.agent) {
        setError(formatOpenError(res.error, bot));
        return;
      }
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
      if (res.agent.id !== bot.resolvedAgentId) {
        void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
      }
    } catch (err) {
      if (seq === latestOpen.current) setError(err instanceof Error ? err.message : "Could not open bot chat.");
    }
  }

  return (
    <>
      <View style={{ marginTop: 8, paddingTop: 4, paddingBottom: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
        <View style={{ ...row, justifyContent: "space-between", marginHorizontal: 8, minHeight: 34, paddingLeft: 8, paddingRight: 4, marginBottom: 4 }}>
          <Label theme={theme} muted size="caption">Bots</Label>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add bot"
            hitSlop={8}
            onPress={() => setModal({})}
            style={({ pressed }) => ({
              width: 28,
              height: 28,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {error !== "" && (
          <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>
            <StatusBanner theme={theme} text={error} />
          </View>
        )}

        {listQuery.isPending && (
          <View style={{ ...row, paddingHorizontal: 16, minHeight: 32 }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            <Label theme={theme} muted size="caption">Loading…</Label>
          </View>
        )}

        <View
          onLayout={({ nativeEvent }) => setGridWidth(nativeEvent.layout.width)}
          style={{ marginHorizontal: 8, flexDirection: "row", flexWrap: "wrap", columnGap: COLUMN_GAP, rowGap: 4 }}
        >
          {bots.map((bot) => (
            <BotTile
              key={bot.id}
              bot={bot}
              hostId={host.id}
              theme={theme}
              focusedComposer={focusedComposer}
              width={tileWidth}
              touchLayout={touchLayout}
              onOpen={() => void handleOpen(bot)}
              onSettings={() => setModal({ bot })}
            />
          ))}
        </View>
      </View>

      {modal && (
        <Modal
          open
          title={modal.bot ? modal.bot.name : "Add bot"}
          icon={modal.bot ? <Portrait pet={modal.bot} size={22} /> : undefined}
          onOpenChange={(open) => { if (!open) setModal(null); }}
        >
          <Modal.Content contentContainerStyle={{ paddingHorizontal: layout.compact ? 16 : 24, paddingVertical: 20 }}>
            <BotSettings
              key={modal.bot?.id ?? "new"}
              theme={theme}
              bot={modal.bot}
              onSaved={() => void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] })}
              onClose={() => setModal(null)}
            />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
