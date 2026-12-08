import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { RolloverTimelineData } from "../shared/pets";
import { Label, wrapRow, type Theme } from "./ui";

function SessionLink({ theme, compact, label, onPress }: {
  theme: Theme;
  compact: boolean;
  label: string;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({
        justifyContent: "center",
        minHeight: compact ? 44 : 28,
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <Text style={{ color: theme.colors.accent, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

function bubbleStyle(theme: Theme, user = false) {
  return {
    alignSelf: user ? "flex-end" as const : "flex-start" as const,
    maxWidth: "90%" as const,
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 10,
    backgroundColor: user ? theme.colors.surface2 : theme.colors.surface1,
  };
}

function TurnBubble({ text, user = false, theme }: { text: string; user?: boolean; theme: Theme }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${user ? "You" : "Assistant"}. ${text}`}
      accessibilityHint={expanded ? "Collapse message" : "Expand message"}
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((value) => !value)}
      style={bubbleStyle(theme, user)}
    >
      <Text numberOfLines={expanded ? undefined : 3} style={{ color: theme.colors.foreground, fontSize: 13 }}>
        {text}
      </Text>
    </Pressable>
  );
}

function LatestAnswer({ text, theme }: { text: string; theme: Theme }) {
  return (
    <View style={bubbleStyle(theme)}>
      <Text selectable style={{ color: theme.colors.foreground, fontSize: 13 }}>{text}</Text>
    </View>
  );
}

function ArchivedAnswer({ agentId, seqs, preview, theme }: {
  agentId: string;
  seqs: number[];
  preview: string;
  theme: Theme;
}) {
  const paseo = usePaseo();
  const [answer, setAnswer] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true })
      .then(({ entries }) => {
        const replies = new Map<number, string>();
        for (const { seqStart, item } of entries) {
          if (item.type === "assistant_message") replies.set(seqStart, item.text.trim());
        }
        const texts = seqs.map((seq) => replies.get(seq));
        if (active && texts.every((text) => text)) setAnswer(texts.join("\n\n"));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [agentId, paseo, seqs]);

  return <LatestAnswer text={answer ?? preview} theme={theme} />;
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
          <SessionLink
            theme={theme}
            compact={layout.compact}
            label="Continued in a new session →"
            onPress={() => onOpenAgent(nextAgentId, hostId)}
          />
        ) : (
          <Label theme={theme} muted size="caption">Continued in a new session</Label>
        )}
      </View>
    );
  }

  return (
    <View style={{ marginVertical: 8, gap: 8 }}>
      <View style={{ ...wrapRow, justifyContent: "space-between" }}>
        <Label theme={theme} strong size="caption">Earlier in this chat</Label>
        {previousAgentId ? (
          <SessionLink
            theme={theme}
            compact={layout.compact}
            label="Open previous session"
            onPress={() => onOpenAgent(previousAgentId, hostId)}
          />
        ) : null}
      </View>

      {data.resumed ? (
        <Label theme={theme} muted size="caption">
          Context was full — your last message was re-run here.
        </Label>
      ) : null}

      {data.turns?.map((turn, index, turns) => (
        <View key={index} style={{ gap: 4 }}>
          <TurnBubble text={turn.user} user theme={theme} />
          {index < turns.length - 1 ? (
            <TurnBubble text={turn.assistant} theme={theme} />
          ) : data.latestAnswerSeqs && previousAgentId ? (
            <ArchivedAnswer agentId={previousAgentId} seqs={data.latestAnswerSeqs} preview={turn.assistant} theme={theme} />
          ) : (
            <LatestAnswer text={turn.assistant} theme={theme} />
          )}
        </View>
      ))}
    </View>
  );
}
