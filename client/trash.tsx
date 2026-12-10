import { memo, useEffect, useState } from "react";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { Hairline, RowIconButton, TextAction, row, type Theme } from "./ui";

// Trash pieces shared by the Briefings and To-dos screens, so both Trashes look and behave the same.
// Rows follow Paseo's History list: padded 8 / 12, hover fill surface1, pressed/selected surface2, radius 8.
export const TRASH_ROW_RADIUS = 8;
export const TRASH_ROW_PAD_X = 12;

/** "Trash  3 ›" entry at the bottom of a list. */
export function TrashEntry({ theme, compact, count, onPress, spacing = 16 }: {
  theme: Theme;
  compact: boolean;
  count: number;
  onPress(): void;
  /** Space above the hairline. */
  spacing?: number;
}) {
  return (
    <View style={{ marginTop: "auto", paddingTop: spacing }}>
      <View style={{ marginBottom: 8 }}>
        <Hairline theme={theme} />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={count > 0 ? `Trash, ${count}` : "Trash"}
        onPress={onPress}
        style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
          ...row,
          justifyContent: "space-between",
          minHeight: compact ? 44 : 36,
          paddingHorizontal: TRASH_ROW_PAD_X,
          borderRadius: TRASH_ROW_RADIUS,
          backgroundColor: pressed ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
        })}
      >
        <View style={{ ...row, gap: 8 }}>
          <Icon name="Trash2" size={15} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Trash</Text>
        </View>
        <View style={{ ...row, gap: 6 }}>
          {count > 0 && (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {count}
            </Text>
          )}
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        </View>
      </Pressable>
    </View>
  );
}

/** Back link plus "Empty Trash" (two taps: the first arms it for 3 s), then the retention note. */
export function TrashHeader({ theme, backLabel, count, busy, note, onBack, onEmpty }: {
  theme: Theme;
  backLabel: string;
  count: number;
  busy: boolean;
  note: string;
  onBack(): void;
  onEmpty(): void;
}) {
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const timer = setTimeout(() => setConfirm(false), 3000);
    return () => clearTimeout(timer);
  }, [confirm]);

  return (
    <>
      <View style={{ ...row, justifyContent: "space-between", minHeight: 32, paddingHorizontal: TRASH_ROW_PAD_X }}>
        <View style={{ marginLeft: -4 }}>
          <TextAction theme={theme} icon="ChevronLeft" label={backLabel} color={theme.colors.foregroundMuted} onPress={onBack} />
        </View>
        {count > 0 && (
          <TextAction
            theme={theme}
            label={confirm ? `Empty ${count} in Trash?` : "Empty Trash"}
            color={confirm ? theme.colors.statusDanger : theme.colors.foregroundMuted}
            busy={busy}
            onPress={() => {
              if (!confirm) { setConfirm(true); return; }
              setConfirm(false);
              onEmpty();
            }}
          />
        )}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, paddingHorizontal: TRASH_ROW_PAD_X, paddingTop: 4, paddingBottom: 10 }}>
        {note}
      </Text>
    </>
  );
}

/** One row in Trash: title, secondary line, deleted time; Restore and Delete permanently on hover (always on touch). */
export const TrashRow = memo(function TrashRow({ nativeID, title, secondary, deletedTime, theme, compact, hoverable, hovered, selected, busy, onOpen, onRestore, onPurge }: {
  nativeID: string;
  title: string;
  secondary: string;
  deletedTime: string;
  theme: Theme;
  compact: boolean;
  hoverable: boolean;
  hovered: boolean;
  selected: boolean;
  busy: boolean;
  onOpen(): void;
  onRestore(): void;
  onPurge(): void;
}) {
  const showActions = !hoverable || hovered;
  return (
    <View
      nativeID={nativeID}
      style={{
        borderRadius: TRASH_ROW_RADIUS,
        marginBottom: compact ? 4 : 2,
        backgroundColor: selected ? theme.colors.surface2 : hovered ? theme.colors.surface1 : "transparent",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected }}
        accessibilityLabel={`${title}${deletedTime ? `, deleted ${deletedTime}` : ""}`}
        onPress={onOpen}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 8,
          paddingVertical: 8,
          paddingHorizontal: TRASH_ROW_PAD_X,
          borderRadius: TRASH_ROW_RADIUS,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ ...row, gap: 8, paddingRight: showActions ? (compact ? 72 : 56) : 0 }}>
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: theme.colors.foreground, fontSize: 14, lineHeight: 20, fontWeight: "400" }}
            >
              {title}
            </Text>
            {deletedTime && !showActions ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{deletedTime}</Text>
            ) : null}
          </View>
          {secondary ? (
            <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 14, lineHeight: 20 }}>{secondary}</Text>
          ) : null}
        </View>
      </Pressable>
      {showActions && (
        <View style={{ ...row, gap: 2, position: "absolute", top: compact ? 4 : 6, right: 8 }}>
          <RowIconButton theme={theme} compact={compact} icon="RotateCcw" label={`Restore ${title}`} disabled={busy} onPress={onRestore} />
          <RowIconButton
            theme={theme}
            compact={compact}
            icon="Trash2"
            label={`Delete permanently ${title}`}
            color={theme.colors.statusDanger}
            disabled={busy}
            onPress={onPurge}
          />
        </View>
      )}
    </View>
  );
});
