import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { formatBriefingClockKst } from "../shared/briefings";
import {
  USAGE_HISTORY_MS,
  USAGE_STALE_MS,
  usageChanges,
  usageRpc,
  type UsagePoint,
  type UsageProvider,
  type UsageWindow,
} from "../shared/usage";
import { useLiveInvalidate } from "./live";
import { Hairline, Label, LoadingState, StatusBanner, row, screenMetrics, type Theme } from "./ui";

const providerNames: Record<UsageProvider["sourceId"], string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Gemini / Antigravity",
};

function statusLabel(status: UsageProvider["status"]) {
  if (status === "available") return null;
  if (status === "unavailable") return "Usage unavailable";
  if (status === "not_fetched") return "No recent report";
  if (status === "unknown") return "Report status unknown";
  return "No usage recorded";
}

function resetLabel(resetsAt: string | null, now: number) {
  if (!resetsAt) return "Reset time unavailable";
  const remaining = Date.parse(resetsAt) - now;
  const clock = formatBriefingClockKst(resetsAt);
  if (remaining <= 0) return `Reset was due at ${clock} KST`;
  const minutes = Math.ceil(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const relative = days ? `${days}d ${hours % 24}h` : hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
  return `Resets in ${relative} · ${clock} KST`;
}

function Sparkline({ points, asOf, color }: { points: UsagePoint[]; asOf: number; color: string }) {
  const width = 68;
  const height = 22;
  const start = asOf - USAGE_HISTORY_MS;
  const positions = points.map((point) => ({
    x: 2 + (width - 4) * (point.ts - start) / USAGE_HISTORY_MS,
    y: height - 2 - (height - 4) * point.remainingPct / 100,
  }));

  return (
    <View accessible accessibilityRole="image" accessibilityLabel="7-day remaining quota trend" style={{ width, height }}>
      {positions.map(({ x, y }, i) => {
        const prev = positions[i - 1];
        if (!prev) return <View key={points[i].ts} style={{ position: "absolute", left: x - 1, top: y - 1, width: 2, height: 2, borderRadius: 1, backgroundColor: color }} />;
        const dx = x - prev.x;
        const dy = y - prev.y;
        const length = Math.hypot(dx, dy);
        return (
          <View key={points[i].ts} style={{
            position: "absolute",
            left: (x + prev.x - length) / 2,
            top: (y + prev.y - 1.5) / 2,
            width: length,
            height: 1.5,
            borderRadius: 1,
            backgroundColor: color,
            transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
          }} />
        );
      })}
    </View>
  );
}

function QuotaRow({ window: quota, theme, now, asOf }: {
  window: UsageWindow;
  theme: Theme;
  now: number;
  asOf: number;
}) {
  const { remainingPct, fetchedAt, history } = quota;
  const stale = fetchedAt === null || now - fetchedAt > USAGE_STALE_MS;
  const color = remainingPct !== null && remainingPct < 15 ? theme.colors.statusDanger : theme.colors.accent;
  const status = statusLabel(quota.status);
  return (
    <View style={{ padding: 14, gap: 5 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={{ flex: 1 }}><Label theme={theme}>{quota.label}</Label></View>
        <Label theme={theme} strong muted={remainingPct === null}>
          {remainingPct === null ? "Unavailable" : `${Math.round(remainingPct)}% left`}
        </Label>
      </View>
      <View style={{ ...row, minHeight: 22, gap: 12 }}>
        <View style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
          {remainingPct !== null && <View style={{ width: `${remainingPct}%`, height: 5, borderRadius: 3, backgroundColor: color }} />}
        </View>
        {history.length > 0 && <Sparkline points={history} asOf={asOf} color={theme.colors.foregroundMuted} />}
      </View>
      <Label theme={theme} size="caption" muted>
        {resetLabel(quota.resetsAt, now)}{stale ? " · Stale" : ""}{status ? ` · ${status}` : ""}
      </Label>
    </View>
  );
}

export function UsageScreen({ host, layout, theme }: PluginScreenProps) {
  const call = useRpc(usageRpc);
  const queryKey = ["nexus-bots", "usage", host.id] as const;
  const usage = useQuery({ queryKey, queryFn: () => call({}) });
  useLiveInvalidate(usageChanges, queryKey);

  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const metrics = screenMetrics(layout.compact);
  const asOf = usage.data?.asOf ?? now;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={{
        width: "100%", maxWidth: metrics.maxWidth, alignSelf: "center",
        paddingHorizontal: metrics.padX, paddingTop: metrics.padTop, paddingBottom: 24, gap: 12,
      }}>
        {usage.isPending && <LoadingState theme={theme} label="Loading usage" />}
        <StatusBanner theme={theme} text={usage.isError ? "Could not load usage" : undefined} />
        {usage.data?.providers.map((provider) => (
          <View key={provider.sourceId} style={{ backgroundColor: theme.colors.surface1, borderRadius: 12, borderWidth: 1, borderColor: theme.colors.border }}>
            <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 2 }}>
              <Label theme={theme} strong>{providerNames[provider.sourceId]}</Label>
              {statusLabel(provider.status) && <Label theme={theme} size="caption" muted>{statusLabel(provider.status)}</Label>}
            </View>
            {provider.windows.map((quota) => (
              <View key={quota.label}>
                <Hairline theme={theme} inset={14} />
                <QuotaRow window={quota} theme={theme} now={Math.max(now, asOf)} asOf={asOf} />
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}
