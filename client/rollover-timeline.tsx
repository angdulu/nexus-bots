import { Fragment, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown, StreamedText } from "@getpaseo/plugin/client/ui";
import type { RolloverTimelineData } from "../shared/pets";
import { extractCompletedTurnsFromTimeline } from "../shared/rollover-turns";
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

function MessageBubble({ text, theme, user = false }: { text: string; theme: Theme; user?: boolean }) {
  return (
    <View
      style={{
        alignSelf: user ? "flex-end" : "flex-start",
        maxWidth: "90%",
        paddingVertical: 6,
        paddingHorizontal: 10,
        borderRadius: 10,
        backgroundColor: user ? theme.colors.surface2 : theme.colors.surface1,
      }}
    >
      {user ? (
        <StreamedText text={text} phase="complete" selectable />
      ) : (
        <Markdown>{text}</Markdown>
      )}
    </View>
  );
}

function ArchivedAnswer({ agentId, seqs, preview, theme }: {
  agentId: string;
  seqs?: number[];
  preview?: string;
  theme: Theme;
}) {
  const paseo = usePaseo();
  const [answer, setAnswer] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 32, wholeTurns: true })
      .then(({ entries }) => {
        if (!active) return;
        if (!seqs) {
          setAnswer(extractCompletedTurnsFromTimeline(entries, 1)[0]?.assistant ?? null);
          return;
        }
        const replies = new Map<number, string>();
        for (const { seqStart, item } of entries) {
          if (item.type === "assistant_message") replies.set(seqStart, item.text.trim());
        }
        const texts = seqs.map((seq) => replies.get(seq));
        if (texts.every((text) => text)) setAnswer(texts.join("\n\n"));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [agentId, paseo, seqs]);

  const text = answer ?? preview;
  return text ? <MessageBubble text={text} theme={theme} /> : null;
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
        <Label theme={theme} strong size="caption">
          {data.reason === "closed" ? "From your previous session" : "Earlier in this chat"}
        </Label>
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

      {data.turns?.length ? (
        <View style={{ gap: 16 }}>
          {data.turns.map((turn, index, turns) => (
            <Fragment key={index}>
              {turn.user ? <MessageBubble text={turn.user} theme={theme} user /> : null}
              {index === turns.length - 1 && data.latestAnswerSeqs && previousAgentId ? (
                <ArchivedAnswer agentId={previousAgentId} seqs={data.latestAnswerSeqs} preview={turn.assistant} theme={theme} />
              ) : (
                <MessageBubble text={turn.assistant} theme={theme} />
              )}
            </Fragment>
          ))}
        </View>
      ) : previousAgentId ? (
        <ArchivedAnswer agentId={previousAgentId} theme={theme} />
      ) : null}
    </View>
  );
}
