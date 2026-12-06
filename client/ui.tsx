import { useState, type ReactNode } from "react";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Image, Pressable, Text, View, type PressableStateCallbackType, type TextInputProps } from "react-native";
import type { Pet } from "../shared/pets";
import { avatarImageUris } from "./avatar-assets";

export type Theme = PluginHostProps["theme"];
export const row = { flexDirection: "row" as const, gap: 8, alignItems: "center" as const };
export const wrapRow = { ...row, flexWrap: "wrap" as const };

type PortraitGeometry = {
  body: { width: number; height: number; top: number; radius: number; bottomRadius?: number; rotation?: string };
  eyes: { x: number; top: number; width: number; height: number; rightWidth?: number };
};

const portraitGeometry: Record<Pet["portrait"], PortraitGeometry> = {
  bean: { body: { width: 0.82, height: 0.76, top: 0.12, radius: 0.39, rotation: "-9deg" }, eyes: { x: 0.42, top: 0.34, width: 0.085, height: 0.225 } },
  square: { body: { width: 0.76, height: 0.76, top: 0.12, radius: 0.235, rotation: "6deg" }, eyes: { x: 0.54, top: 0.39, width: 0.13, height: 0.21 } },
  cushion: { body: { width: 0.8, height: 0.78, top: 0.11, radius: 0.26 }, eyes: { x: 0.43, top: 0.32, width: 0.095, height: 0.22 } },
  bun: { body: { width: 0.86, height: 0.69, top: 0.16, radius: 0.39, bottomRadius: 0.21 }, eyes: { x: 0.59, top: 0.39, width: 0.205, height: 0.09 } },
  diamond: { body: { width: 0.62, height: 0.62, top: 0.19, radius: 0.185, rotation: "43deg" }, eyes: { x: 0.5, top: 0.47, width: 0.09, height: 0.15 } },
  arch: { body: { width: 0.68, height: 0.77, top: 0.09, radius: 0.33, bottomRadius: 0.165 }, eyes: { x: 0.51, top: 0.47, width: 0.075, height: 0.19 } },
  riverStone: { body: { width: 0.8, height: 0.73, top: 0.14, radius: 0.36, rotation: "-10deg" }, eyes: { x: 0.44, top: 0.31, width: 0.072, rightWidth: 0.13, height: 0.25 } },
  pudding: { body: { width: 0.84, height: 0.71, top: 0.16, radius: 0.24, bottomRadius: 0.36 }, eyes: { x: 0.47, top: 0.46, width: 0.19, rightWidth: 0.23, height: 0.12 } },
};

export function Portrait({ pet, size = 34 }: { pet: Pick<Pet, "portrait" | "color" | "avatar">; size?: number }) {
  const avatarUri = pet.avatar ? avatarImageUris[pet.avatar] : undefined;
  if (avatarUri) {
    return (
      <View accessible={false} style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <Image source={{ uri: avatarUri }} resizeMode="contain" accessible={false} style={{ width: size, height: size }} />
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
    <View style={{ padding: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface1 }}>
      <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{text}</Label>
    </View>
  );
}

export function Field({ theme, label, error, ...props }: TextInputProps & { theme: Theme; label: string; error?: string }) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Label theme={theme} strong size="caption">{label}</Label>
      <TextInput
        {...props}
        placeholderTextColor={theme.colors.foregroundMuted}
        onFocus={(event) => { setFocused(true); props.onFocus?.(event); }}
        onBlur={(event) => { setFocused(false); props.onBlur?.(event); }}
        style={{
          minHeight: 36,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: error ? theme.colors.statusDanger : focused ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          fontSize: 14,
        }}
      />
      {error && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
    </View>
  );
}

export function Button({ theme, label, onPress, icon, primary, danger, disabled, iconOnly, busy, outline }: {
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
}) {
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
        minHeight: 34,
        minWidth: 34,
        paddingHorizontal: iconOnly ? 0 : 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: danger && primary ? theme.colors.statusDanger : filled || iconOnly ? "transparent" : outline ? theme.colors.foregroundMuted : theme.colors.border,
        backgroundColor: filled ? theme.colors.accent : pressed || hovered ? theme.colors.surface2 : outline || iconOnly ? "transparent" : theme.colors.surface1,
        opacity: disabled && !busy ? 0.5 : 1,
      })}
    >
      {busy ? <ActivityIndicator size={14} color={tint} /> : icon && <Icon name={icon} size={16} color={tint} />}
      {!iconOnly && <Text style={{ color: tint, fontSize: 13, fontWeight: primary ? "600" : "500" }}>{label}</Text>}
    </Pressable>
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
