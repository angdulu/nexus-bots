import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import type { RolloverTimelineData } from "../shared/pets";
import { Button, Label, row, wrapRow } from "./ui";

function formatCompactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}

function reasonBadge(reason: RolloverTimelineData["reason"]): string {
  switch (reason) {
    case "manual":
      return "Manual";
    case "overflow":
      return "Context full";
    default:
      return "Auto";
  }
}

export function RolloverTimelineCard({
  theme,
  layout,
  item,
  onOpenAgent,
}: PluginTimelineItemProps<RolloverTimelineData> & {
  onOpenAgent(agentId: string, serverId: string): void;
}) {
  const data = item.data;
  const isArchived = data.direction === "archived";
  const headline = isArchived
    ? "Rolled over to a fresh session"
    : "Session rolled over";

  const detailParts: string[] = [];
  if (data.handoffTurns > 0) {
    detailParts.push(`Carried over memory + ${data.handoffTurns} recent ${data.handoffTurns === 1 ? "turn" : "turns"}`);
  } else {
    detailParts.push("Carried over bot memory");
  }
  if (
    typeof data.usageUsedTokens === "number" &&
    data.usageUsedTokens > 0 &&
    typeof data.usageMaxTokens === "number" &&
    data.usageMaxTokens > 0
  ) {
    detailParts.push(`${formatCompactTokens(data.usageUsedTokens)} / ${formatCompactTokens(data.usageMaxTokens)} tokens`);
  }

  return (
    <View
      style={{
        marginVertical: 8,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      <View style={{ ...wrapRow, justifyContent: "space-between", alignItems: "center" }}>
        <View style={{ ...row, gap: 8, flexShrink: 1 }}>
          <Icon
            name={isArchived ? "ArrowRight" : "RotateCcw"}
            size={15}
            color={theme.colors.accent}
          />
          <Label theme={theme} strong size="caption">{headline}</Label>
        </View>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 999,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Label theme={theme} muted size="caption">{reasonBadge(data.reason)}</Label>
        </View>
      </View>

      <Label theme={theme} muted size="caption">{detailParts.join(" · ")}</Label>

      {data.wrapUpSummary ? (
        <Label theme={theme} size="caption">{data.wrapUpSummary}</Label>
      ) : null}

      {isArchived && data.nextAgentId ? (
        <View style={{ alignItems: "flex-start", paddingTop: 2 }}>
          <Button
            theme={theme}
            compact={layout.compact}
            primary
            icon="ArrowRight"
            label="Continue in new session"
            onPress={() => onOpenAgent(data.nextAgentId!, data.hostId)}
          />
        </View>
      ) : null}
    </View>
  );
}
