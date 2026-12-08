import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { RolloverTimelineData } from "../shared/pets";
import { Button, Label, wrapRow, type Theme } from "./ui";

function TurnBubble({ text, user = false, theme }: { text: string; user?: boolean; theme: Theme }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${user ? "사용자" : "봇"}. ${text}`}
      accessibilityHint={expanded ? "메시지 접기" : "메시지 펼치기"}
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((value) => !value)}
      style={{
        alignSelf: user ? "flex-end" : "flex-start",
        maxWidth: "90%",
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 10,
        backgroundColor: user ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <Text numberOfLines={expanded ? undefined : 3} style={{ color: theme.colors.foreground, fontSize: 13 }}>
        {text}
      </Text>
    </Pressable>
  );
}

export function RolloverTimelineCard({
  item,
  theme,
  layout,
  onOpenAgent,
}: PluginTimelineItemProps<RolloverTimelineData> & {
  onOpenAgent(agentId: string, serverId: string): void;
}) {
  const { data } = item;
  const { previousAgentId, nextAgentId, hostId } = data;

  if (data.direction === "archived") {
    return (
      <View style={{ alignItems: "center", marginVertical: 8 }}>
        {nextAgentId ? (
          <Button
            theme={theme}
            compact={layout.compact}
            label="새 세션으로 이어져요 →"
            onPress={() => onOpenAgent(nextAgentId, hostId)}
          />
        ) : (
          <Label theme={theme} muted size="caption">새 세션으로 이어져요</Label>
        )}
      </View>
    );
  }

  return (
    <View
      style={{
        marginVertical: 8,
        padding: layout.compact ? 10 : 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      <View style={{ ...wrapRow, justifyContent: "space-between" }}>
        <View style={wrapRow}>
          <Icon name="RotateCcw" size={15} color={theme.colors.accent} />
          <Label theme={theme} strong size="caption">이어지는 대화</Label>
        </View>
        {previousAgentId ? (
          <Button
            theme={theme}
            compact={layout.compact}
            icon="ArrowLeft"
            label="이전 세션 열기"
            onPress={() => onOpenAgent(previousAgentId, hostId)}
          />
        ) : null}
      </View>

      {data.turns?.map((turn, index) => (
        <View key={index} style={{ gap: 4 }}>
          <TurnBubble text={turn.user} user theme={theme} />
          <TurnBubble text={turn.assistant} theme={theme} />
        </View>
      ))}
    </View>
  );
}
