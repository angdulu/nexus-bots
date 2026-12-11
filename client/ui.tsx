import { memo, useMemo, useState, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Image, Pressable, Text, View, type PressableStateCallbackType, type TextInputProps } from "react-native";
import type { Bot } from "../shared/bots";
import { avatarSvg } from "./avatar-svg";

export type Theme = PluginHostProps["theme"];
export const row = { flexDirection: "row" as const, gap: 8, alignItems: "center" as const };
export const wrapRow = { ...row, flexWrap: "wrap" as const };

type PortraitGeometry = {
  body: { width: number; height: number; top: number; radius: number; bottomRadius?: number; rotation?: string };
  eyes: { x: number; top: number; width: number; height: number; rightWidth?: number };
};

const portraitGeometry: Record<Bot["portrait"], PortraitGeometry> = {
  bean: { body: { width: 0.82, height: 0.76, top: 0.12, radius: 0.39, rotation: "-9deg" }, eyes: { x: 0.42, top: 0.34, width: 0.085, height: 0.225 } },
  square: { body: { width: 0.76, height: 0.76, top: 0.12, radius: 0.235, rotation: "6deg" }, eyes: { x: 0.54, top: 0.39, width: 0.13, height: 0.21 } },
  cushion: { body: { width: 0.8, height: 0.78, top: 0.11, radius: 0.26 }, eyes: { x: 0.43, top: 0.32, width: 0.095, height: 0.22 } },
  bun: { body: { width: 0.86, height: 0.69, top: 0.16, radius: 0.39, bottomRadius: 0.21 }, eyes: { x: 0.59, top: 0.39, width: 0.205, height: 0.09 } },
  diamond: { body: { width: 0.62, height: 0.62, top: 0.19, radius: 0.185, rotation: "43deg" }, eyes: { x: 0.5, top: 0.47, width: 0.09, height: 0.15 } },
  arch: { body: { width: 0.68, height: 0.77, top: 0.09, radius: 0.33, bottomRadius: 0.165 }, eyes: { x: 0.51, top: 0.47, width: 0.075, height: 0.19 } },
  riverStone: { body: { width: 0.8, height: 0.73, top: 0.14, radius: 0.36, rotation: "-10deg" }, eyes: { x: 0.44, top: 0.31, width: 0.072, rightWidth: 0.13, height: 0.25 } },
  pudding: { body: { width: 0.84, height: 0.71, top: 0.16, radius: 0.24, bottomRadius: 0.36 }, eyes: { x: 0.47, top: 0.46, width: 0.19, rightWidth: 0.23, height: 0.12 } },
};

type PortraitProps = { pet: Pick<Bot, "portrait" | "color" | "avatar" | "avatarColor" | "look">; size?: number };

// Memoized on the fields that affect the drawing so list re-renders never re-parse avatar SVGs.
export const Portrait = memo(PortraitImpl, (a, b) =>
  a.size === b.size &&
  a.pet.avatar === b.pet.avatar &&
  a.pet.avatarColor === b.pet.avatarColor &&
  a.pet.look?.png === b.pet.look?.png &&
  a.pet.portrait === b.pet.portrait &&
  a.pet.color === b.pet.color);

function PortraitImpl({ pet, size = 34 }: PortraitProps) {
  const png = pet.look?.png;
  const svgIcon = useMemo(
    () => (!png && pet.avatar ? { svg: avatarSvg(pet.avatar, pet.avatarColor) } : null),
    [png, pet.avatar, pet.avatarColor],
  );
  if (png) {
    return (
      <Image accessible={false} source={{ uri: "data:image/png;base64," + png }}
        style={{ width: size, height: size }} resizeMode="contain" />
    );
  }
  if (svgIcon) {
    return (
      <View accessible={false} style={{ width: size, height: size }}>
        <Icon icon={svgIcon} size={size} />
      </View>
    );
  }
  const rgb = [1, 3, 5].map((part) => parseInt(pet.color.slice(part, part + 2), 16) / 255);
  const light = rgb.map((value) => (value < 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  const eyeColor = 0.2126 * light[0] + 0.7152 * light[1] + 0.0722 * light[2] > 0.18 ? "#15231D" : "#FFFAF3";
  const { body, eyes } = portraitGeometry[pet.portrait];
  const leftEye = Math.max(2, size * eyes.width);
  const rightEye = Math.max(2, size * (eyes.rightWidth ?? eyes.width));
  const eyeGap = size * 0.09;
  const eyeStyle = { height: Math.max(2, size * eyes.height), borderRadius: 999, backgroundColor: eyeColor };
  return (
    <View accessible={false} style={{ width: size, height: size }}>
      <View
        style={{
          position: "absolute",
          top: size * body.top,
          left: (size * (1 - body.width)) / 2,
          width: size * body.width,
          height: size * body.height,
          borderRadius: size * body.radius,
          borderBottomLeftRadius: size * (body.bottomRadius ?? body.radius),
          borderBottomRightRadius: size * (body.bottomRadius ?? body.radius),
          backgroundColor: pet.color,
          transform: body.rotation ? [{ rotate: body.rotation }] : undefined,
        }}
      />
      <View style={{ position: "absolute", top: size * eyes.top, left: size * eyes.x - (leftEye + eyeGap + rightEye) / 2, flexDirection: "row", gap: eyeGap }}>
        <View style={{ ...eyeStyle, width: leftEye }} />
        <View style={{ ...eyeStyle, width: rightEye }} />
      </View>
    </View>
  );
}

export function Label({ theme, children, muted, strong, size = "body", numberOfLines, color }: {
  theme: Theme;
  children: ReactNode;
  muted?: boolean;
  strong?: boolean;
  size?: "body" | "caption";
  numberOfLines?: number;
  color?: string;
}) {
  const fontSize = size === "caption" ? 12 : 14;
  return (
    <Text
      numberOfLines={numberOfLines}
      style={{
        color: color ?? (muted ? theme.colors.foregroundMuted : theme.colors.foreground),
        fontSize,
        lineHeight: Math.ceil(fontSize * 1.45),
        fontWeight: strong ? "600" : "400",
      }}
    >
      {children}
    </Text>
  );
}

export function StatusBanner({ theme, text }: { theme: Theme; text?: string }) {
  if (!text) return null;
  return (
    <View style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }}>
      <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{text}</Label>
    </View>
  );
}

/** Paseo's form label (components/ui/form-field.tsx): 14 regular, muted. Sits 8 above its control. */
export function FormLabel({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, fontWeight: "400" }}>{children}</Text>;
}

export function Field({ theme, label, error, ...props }: TextInputProps & { theme: Theme; label: string; error?: string }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      <FormLabel theme={theme}>{label}</FormLabel>
      <TextInput
        {...props}
        placeholderTextColor={theme.colors.foregroundMuted}
        onFocus={(event) => { setFocused(true); props.onFocus?.(event); }}
        onBlur={(event) => { setFocused(false); props.onBlur?.(event); }}
        style={{
          minHeight: 32,
          paddingHorizontal: 12,
          paddingVertical: 5,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: error ? theme.colors.statusDanger : focused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface2,
          color: theme.colors.foreground,
          fontSize: 14,
          lineHeight: 20,
          // Focus shows on the border; drop the browser's focus rectangle on web.
          outlineWidth: 0,
          outlineColor: "transparent",
        }}
      />
      {error && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
    </View>
  );
}

export function Button({ theme, label, onPress, icon, primary, danger, disabled, iconOnly, busy, outline, compact }: {
  theme: Theme;
  label: string;
  onPress(): void;
  icon?: string;
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  iconOnly?: boolean;
  busy?: boolean;
  outline?: boolean;
  /** Touch layout: Paseo's md button takes its touch size, 44 tall with 24 padding. */
  compact?: boolean;
}) {
  const height = compact ? 44 : 32;
  const filled = primary && !danger;
  const tint = filled ? theme.colors.accentForeground : danger && primary ? theme.colors.statusDanger : iconOnly ? theme.colors.foregroundMuted : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed, hovered }: PressableStateCallbackType & { hovered?: boolean }) => ({
        ...row,
        justifyContent: "center",
        minHeight: height,
        minWidth: height,
        paddingHorizontal: iconOnly ? 0 : compact ? 24 : 16,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: danger && primary ? theme.colors.statusDanger : filled || iconOnly ? "transparent" : outline ? theme.colors.foregroundMuted : theme.colors.border,
        backgroundColor: filled ? theme.colors.accent : pressed || hovered ? theme.colors.surface2 : outline || iconOnly ? "transparent" : theme.colors.surface1,
        opacity: disabled && !busy ? 0.5 : 1,
      })}
    >
      {busy ? <ActivityIndicator size={14} color={tint} /> : icon && <Icon name={icon} size={16} color={tint} />}
      {!iconOnly && <Text style={{ color: tint, fontSize: 14, fontWeight: "500" }}>{label}</Text>}
    </Pressable>
  );
}

// ---- List-style primitives shared by the To-dos and Briefings screens ----

/** Screen content metrics matching Paseo's own screens. */
export function screenMetrics(compact: boolean) {
  return {
    padX: compact ? 16 : 24,
    padTop: compact ? 8 : 16,
    maxWidth: 720,
    rowMinHeight: compact ? 48 : 44,
    title: compact ? 16 : 14,
    secondary: 14,
  };
}

export function SectionHeader({ theme, label, count, color, first }: {
  theme: Theme;
  label: string;
  count?: number;
  color?: string;
  first?: boolean;
}) {
  return (
    <View style={{ ...row, gap: 6, paddingTop: first ? 8 : 20, paddingBottom: 6 }}>
      <Text style={{ color: color ?? theme.colors.foregroundMuted, fontSize: 14, fontWeight: "500" }}>{label}</Text>
      {count !== undefined && <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{count}</Text>}
    </View>
  );
}

export function Hairline({ theme, inset = 0 }: { theme: Theme; inset?: number }) {
  return <View style={{ height: 1, marginLeft: inset, backgroundColor: theme.colors.border, opacity: 0.7 }} />;
}

export function EmptyState({ theme, icon, title, hint }: { theme: Theme; icon: string; title: string; hint?: string }) {
  return (
    <View style={{ alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 56, paddingHorizontal: 24 }}>
      <Icon name={icon} size={20} color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500" }}>{title}</Text>
      {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, textAlign: "center", maxWidth: 420 }}>{hint}</Text> : null}
    </View>
  );
}

export function LoadingState({ theme, label }: { theme: Theme; label: string }) {
  return (
    <View style={{ ...row, justifyContent: "center", paddingVertical: 48 }}>
      <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>{label}</Text>
    </View>
  );
}

/** Plain text action ("Mark all read", "Undo"): no border, accent colored. */
export function TextAction({ theme, label, onPress, disabled, busy, color, icon }: {
  theme: Theme;
  label: string;
  onPress(): void;
  disabled?: boolean;
  busy?: boolean;
  color?: string;
  icon?: string;
}) {
  const tint = color ?? theme.colors.accent;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => ({ ...row, gap: 4, paddingVertical: 4, paddingHorizontal: 2, opacity: disabled ? 0.4 : pressed ? 0.6 : 1 })}
    >
      {busy ? <ActivityIndicator size={12} color={tint} /> : icon ? <Icon name={icon} size={14} color={tint} /> : null}
      <Text style={{ color: tint, fontSize: 14, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

/**
 * Small icon button for row actions, Paseo's row icon button (sidebar-workspace-list.tsx
 * `projectIconActionButton`): 24pt square on pointer layouts, 32 on touch, radius 6, filled on
 * hover / press.
 */
export function RowIconButton({ theme, icon, label, onPress, compact, disabled, color }: {
  theme: Theme;
  icon: string;
  label: string;
  onPress(): void;
  compact?: boolean;
  disabled?: boolean;
  color?: string;
}) {
  const size = compact ? 32 : 24;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={compact ? 6 : 4}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        width: size,
        height: size,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
        opacity: disabled ? 0.4 : 1,
      })}
    >
      <Icon name={icon} size={compact ? 16 : 14} color={color ?? theme.colors.foregroundMuted} />
    </Pressable>
  );
}

/** Pointer hover for a row (web, wide layouts); touch layouts report false and show actions always. */
export function useRowHover(enabled: boolean) {
  const [hovered, setHovered] = useState(false);
  const props = enabled
    ? { onPointerEnter: () => setHovered(true), onPointerLeave: () => setHovered(false) }
    : {};
  return { hovered: enabled && hovered, hoverProps: props };
}

/** Round Reminders-style checkbox. */
export function RoundCheckbox({ theme, checked, onPress, label, disabled, danger }: {
  theme: Theme;
  checked: boolean;
  onPress(): void;
  label: string;
  disabled?: boolean;
  danger?: boolean;
}) {
  const ring = checked ? theme.colors.accent : danger ? theme.colors.statusDanger : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={label}
      disabled={disabled}
      hitSlop={10}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 20,
        height: 20,
        borderRadius: 10,
        borderWidth: 1.5,
        borderColor: ring,
        backgroundColor: checked ? theme.colors.accent : "transparent",
        alignItems: "center",
        justifyContent: "center",
        opacity: pressed ? 0.6 : 1,
      })}
    >
      {checked ? <Icon name="Check" size={12} color={theme.colors.accentForeground} /> : null}
    </Pressable>
  );
}

/** Borderless inline input used inside list rows. */
export function InlineInput(props: TextInputProps & { theme: Theme; size?: number }) {
  const { theme, size = 15, style, ...rest } = props;
  return (
    <TextInput
      {...rest}
      placeholderTextColor={theme.colors.foregroundMuted}
      // outlineWidth 0: no browser focus rectangle on web, like Paseo's own inputs (form-field.tsx).
      style={[{ color: theme.colors.foreground, fontSize: size, paddingVertical: 4, paddingHorizontal: 0, minHeight: 28, outlineWidth: 0, outlineColor: "transparent" }, style]}
    />
  );
}

export function ActionBar({ leading, children }: { leading?: ReactNode; children: ReactNode }) {
  return (
    <View style={{ ...wrapRow, justifyContent: leading ? "space-between" : "flex-end", paddingTop: 8 }}>
      {leading && <View style={wrapRow}>{leading}</View>}
      <View style={{ ...wrapRow, justifyContent: "flex-end", marginLeft: "auto" }}>{children}</View>
    </View>
  );
}
