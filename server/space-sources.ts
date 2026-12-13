import { briefingPreview, formatBriefingTimeKst, type Briefing } from "../shared/briefings.ts";
import { isTodoTrashed, sortOpenTodos, type Todo } from "../shared/todos.ts";
import type { UsageProvider, UsageWindow } from "../shared/usage.ts";
import type { CardInput } from "./cards.ts";
import type { SpaceDetail } from "./space-pages.ts";

export type SpaceSourceKey = "todos" | "briefings" | "usage" | "bot_usage" | "primary_usage" | "claude" | "codex" | "antigravity";

export type SpaceSourceResult = {
  card: CardInput;
  detail?: SpaceDetail;
};

const PROVIDER_DISPLAY: Record<UsageProvider["sourceId"], string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

function roundPct(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

function shortModelName(sourceId: UsageProvider["sourceId"], windowLabel: string): { model: string; bucket: "5-hour" | "Weekly" | "Other" } {
  const parts = windowLabel.split("·").map((part) => part.trim()).filter(Boolean);
  const tail = (parts.at(-1) ?? windowLabel).toLowerCase();
  let bucket: "5-hour" | "Weekly" | "Other" = "Other";
  if (tail === "session" || tail === "5h" || tail === "5-hour") bucket = "5-hour";
  else if (tail === "weekly") bucket = "Weekly";

  let model = PROVIDER_DISPLAY[sourceId];
  if (parts.length >= 2) {
    model = parts.slice(0, -1).join(" · ")
      .replace(/\bClaude and GPT\b/i, "Claude/GPT");
  }
  return { model, bucket };
}

function formatReset(resetsAt: string | null): string {
  if (!resetsAt) return "—";
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) return "—";
  return new Date(ms).toISOString().slice(5, 16).replace("T", " ") + " UTC";
}

function usageDetailTable(providers: readonly UsageProvider[]): SpaceDetail["table"] {
  const rows: string[][] = [];
  for (const provider of providers) {
    for (const window of provider.windows) {
      const { model, bucket } = shortModelName(provider.sourceId, window.label);
      rows.push([
        model,
        bucket === "Other" ? window.label : bucket,
        window.remainingPct == null ? "—" : `${roundPct(window.remainingPct)}%`,
        formatReset(window.resetsAt),
        window.status,
      ]);
    }
  }
  return {
    columns: ["Model", "Window", "Remaining", "Resets", "Status"],
    rows: rows.slice(0, 50),
  };
}

export function buildPrimaryUsageSpace(title: string, providers: readonly UsageProvider[]): SpaceSourceResult {
  return buildBotUsageSpace(title, providers.map((provider) => ({
    ...provider,
    windows: provider.windows.filter(({ label }) => {
      const { model, bucket } = shortModelName(provider.sourceId, label);
      const expected = provider.sourceId === "antigravity" ? "Gemini" : PROVIDER_DISPLAY[provider.sourceId];
      return model === expected && bucket !== "Other";
    }),
  })));
}

export function buildBotUsageSpace(title: string, providers: readonly UsageProvider[]): SpaceSourceResult {
  const groups = new Map<string, { short?: number; weekly?: number; other?: number }>();
  for (const provider of providers) {
    for (const window of provider.windows) {
      if (window.remainingPct == null) continue;
      const { model, bucket } = shortModelName(provider.sourceId, window.label);
      const entry = groups.get(model) ?? {};
      if (bucket === "5-hour") entry.short = roundPct(window.remainingPct);
      else if (bucket === "Weekly") entry.weekly = roundPct(window.remainingPct);
      else entry.other = roundPct(window.remainingPct);
      groups.set(model, entry);
    }
  }

  const shortPoints: { label: string; value: number }[] = [];
  const weeklyPoints: { label: string; value: number }[] = [];
  const fallbackPoints: { label: string; value: number }[] = [];
  for (const [model, values] of groups) {
    if (values.short !== undefined) shortPoints.push({ label: model, value: values.short });
    if (values.weekly !== undefined) weeklyPoints.push({ label: model, value: values.weekly });
    if (values.short === undefined && values.weekly === undefined && values.other !== undefined) {
      fallbackPoints.push({ label: model, value: values.other });
    }
  }

  const datasets: Array<{ label: string; semantic: "accent" | "positive" | "warning"; points: { label: string; value: number }[] }> = [];
  if (shortPoints.length > 0) datasets.push({ label: "5-hour", semantic: "accent", points: shortPoints });
  if (weeklyPoints.length > 0) datasets.push({ label: "Weekly", semantic: "positive", points: weeklyPoints });
  if (datasets.length === 0 && fallbackPoints.length > 0) {
    datasets.push({ label: "Remaining", semantic: "accent", points: fallbackPoints });
  }

  const detail: SpaceDetail = {
    summary: datasets.length > 0
      ? "Current remaining quota by model across 5-hour and weekly windows."
      : "No provider usage readings are available yet.",
    table: usageDetailTable(providers),
  };

  if (datasets.length === 0) {
    return {
      card: { kind: "summary", title, spoken_summary: "No usage data yet.", highlights: ["No usage data yet"] },
      detail,
    };
  }

  const spokenParts = [...groups.entries()].map(([model, v]) => {
    const bits: string[] = [];
    if (v.short !== undefined) bits.push(`5-hour ${v.short}%`);
    if (v.weekly !== undefined) bits.push(`weekly ${v.weekly}%`);
    if (bits.length === 0 && v.other !== undefined) bits.push(`${v.other}%`);
    return `${model}: ${bits.join(", ")}`;
  });

  return {
    card: {
      kind: "chart",
      title,
      spoken_summary: spokenParts.join(". ").slice(0, 500),
      chart_kind: "bar",
      datasets,
      y_title: "Remaining",
      y_unit: "%",
      y_format: "percent",
      y_min: 0,
      y_max: 100,
    },
    detail,
  };
}

function formatHistoryLabel(ts: number): string {
  return new Date(ts).toISOString().slice(5, 16).replace("T", " ");
}

export function buildProviderUsageSpace(
  title: string,
  provider: UsageProvider | undefined,
): SpaceSourceResult {
  if (!provider || provider.windows.length === 0) {
    return {
      card: { kind: "summary", title, spoken_summary: "No usage data yet.", highlights: ["No usage data yet"] },
      detail: { summary: "No usage history has been recorded for this provider yet." },
    };
  }

  const seriesSemantics: readonly ("accent" | "positive" | "warning" | "secondary" | "negative" | "primary")[] = [
    "accent", "positive", "warning", "secondary", "negative", "primary",
  ];
  const datasets = provider.windows
    .map((window: UsageWindow, index: number) => ({
      label: window.label.slice(0, 80),
      semantic: seriesSemantics[index % seriesSemantics.length],
      points: window.history.slice(-30).map((point) => ({
        label: formatHistoryLabel(point.ts),
        value: roundPct(point.remainingPct),
      })),
    }))
    .filter((ds) => ds.points.length >= 2)
    .slice(0, 6);

  const detail: SpaceDetail = {
    summary: `Usage windows and recent remaining-quota history for ${PROVIDER_DISPLAY[provider.sourceId]}.`,
    table: usageDetailTable([provider]),
  };

  if (datasets.length > 0) {
    const latestSummary = provider.windows
      .filter((w) => w.remainingPct != null)
      .map((w) => `${w.label} ${roundPct(w.remainingPct!)}%`)
      .join(", ");
    return {
      card: {
        kind: "chart",
        title,
        spoken_summary: (latestSummary ? `${title}: ${latestSummary}` : title).slice(0, 500),
        chart_kind: "line",
        datasets,
        y_title: "Remaining",
        y_unit: "%",
        y_format: "percent",
        y_min: 0,
        y_max: 100,
      },
      detail,
    };
  }

  const progressItems = provider.windows
    .filter((w) => w.remainingPct != null)
    .slice(0, 8)
    .map((w) => ({
      label: w.label.slice(0, 80),
      value: roundPct(w.remainingPct!),
      maximum: 100,
      format: "percent" as const,
      semantic: (w.remainingPct! <= 20 ? "negative" : w.remainingPct! <= 50 ? "warning" : "positive") as
        "negative" | "warning" | "positive",
    }));

  if (progressItems.length > 0) {
    return {
      card: {
        kind: "progress",
        title,
        spoken_summary: progressItems.map((i) => `${i.label} ${i.value}%`).join(", ").slice(0, 500),
        items: progressItems,
      },
      detail,
    };
  }

  return {
    card: { kind: "summary", title, spoken_summary: "No usage data yet.", highlights: ["No usage data yet"] },
    detail,
  };
}

export function buildTodosSpace(title: string, todos: readonly Todo[]): SpaceSourceResult {
  const open = sortOpenTodos(todos.filter((item) => !isTodoTrashed(item)));
  return {
    card: {
      kind: "list",
      title,
      spoken_summary: open.length === 0 ? "No open to-dos." : `${open.length} open to-dos. Next: ${open[0].title}`.slice(0, 500),
      items: open.slice(0, 8).map((item) => ({
        title: item.title.slice(0, 500),
        ...(item.note?.trim() ? { subtitle: item.note.trim().slice(0, 200) } : {}),
        ...(item.due ? { badge: item.due } : {}),
      })),
      empty_text: "No open to-dos",
      shows_dividers: true,
    },
    detail: {
      summary: open.length === 0 ? "All caught up." : `${open.length} open to-dos ordered by due date.`,
      sections: [{
        heading: "Open To-dos",
        items: open.slice(0, 25).map((item) => ({
          title: item.title.slice(0, 160),
          ...(item.note?.trim() ? { subtitle: item.note.trim().slice(0, 500) } : {}),
          ...(item.due ? { meta: `Due ${item.due}` } : {}),
        })),
      }],
    },
  };
}

export function buildBriefingsSpace(title: string, items: readonly Briefing[]): SpaceSourceResult {
  return {
    card: {
      kind: "list",
      title,
      spoken_summary: items.length === 0 ? "No briefings yet." : `${items.length} briefings. Latest: ${items[0].title}`.slice(0, 500),
      items: items.slice(0, 8).map((item) => {
        const preview = briefingPreview(item.body, 140);
        const time = formatBriefingTimeKst(item.ts);
        return {
          title: item.title.slice(0, 500),
          ...(preview ? { subtitle: preview } : {}),
          ...(time ? { badge: time } : {}),
        };
      }),
      empty_text: "No briefings yet",
      shows_dividers: true,
    },
    detail: {
      summary: items.length === 0 ? "No briefings received yet." : `${items.length} briefings in inbox.`,
      sections: [{
        heading: "Recent Briefings",
        items: items.slice(0, 25).map((item) => {
          const preview = briefingPreview(item.body, 400);
          const time = formatBriefingTimeKst(item.ts);
          return {
            title: item.title.slice(0, 160),
            ...(preview ? { subtitle: preview } : {}),
            ...(time ? { meta: time } : {}),
          };
        }),
      }],
    },
  };
}
