import { useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { Bot } from "../shared/bots";
import {
  WEEKDAY_OPTIONS,
  epochMsToZonedDateTime,
  formatCadence,
  formatScheduleError,
  formatScheduleTimestamp,
  newScheduleUuid,
  scheduleChanges,
  zonedDateTimeToEpochMs,
  botSchedulesRpc,
  type BotCadence,
  type BotSchedule,
  type BotScheduleRun,
} from "../shared/schedules";
import { NO_CANCEL, useLiveInvalidate } from "./live";
import { ActionBar, Button, EmptyState, Label, RowIconButton, StatusBanner, TextAction, row, wrapRow, type Theme } from "./ui";

export function botSchedulesQueryKey(hostId: string, botId: string) {
  return ["nexus-bots", "schedules", hostId, botId] as const;
}

export function botScheduleRunsQueryKey(hostId: string, botId: string, scheduleId: string) {
  return ["nexus-bots", "schedule-runs", hostId, botId, scheduleId] as const;
}

function defaultTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Seoul";
  } catch {
    return "Asia/Seoul";
  }
}

function Section({ theme, title, caption, children }: {
  theme: Theme;
  title?: string;
  caption?: string;
  children: ReactNode;
}) {
  return (
    <View style={{ gap: 6 }}>
      {title && (
        <View style={{ paddingHorizontal: 14 }}>
          <Label theme={theme} size="caption" muted strong>{title}</Label>
        </View>
      )}
      <View style={{ borderRadius: 12, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
        {children}
      </View>
      {caption && (
        <View style={{ paddingHorizontal: 14 }}>
          <Label theme={theme} size="caption" muted>{caption}</Label>
        </View>
      )}
    </View>
  );
}

function Divider({ theme }: { theme: Theme }) {
  return <View style={{ height: 1, backgroundColor: theme.colors.border, marginLeft: 14 }} />;
}

function StatusPill({ theme, label, tone }: {
  theme: Theme;
  label: string;
  tone: "accent" | "success" | "danger" | "muted";
}) {
  const color =
    tone === "accent" ? theme.colors.accent
      : tone === "success" ? theme.colors.statusSuccess
        : tone === "danger" ? theme.colors.statusDanger
          : theme.colors.foregroundMuted;
  return (
    <View style={{
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 999,
      backgroundColor: theme.colors.surface2,
    }}>
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function SchedulesLiveSync({ hostId, botId, historyScheduleId }: {
  hostId: string;
  botId: string;
  historyScheduleId: string | null;
}) {
  useLiveInvalidate(scheduleChanges, botSchedulesQueryKey(hostId, botId), 3_000);
  useLiveInvalidate(
    scheduleChanges,
    historyScheduleId ? botScheduleRunsQueryKey(hostId, botId, historyScheduleId) : ["nexus-bots", "schedule-runs", "idle"],
    historyScheduleId ? 3_000 : null,
  );
  return null;
}

type CadenceKind = BotCadence["kind"];

interface DraftState {
  name: string;
  prompt: string;
  kind: CadenceKind;
  timeZone: string;
  hour: string;
  minute: string;
  weekdays: number[];
  day: string;
  onceDate: string;
  onceTime: string;
}

function makeDraft(schedule?: BotSchedule): DraftState {
  const tz = schedule?.cadence.timeZone ?? defaultTimeZone();
  if (!schedule) {
    const tomorrow = epochMsToZonedDateTime(Date.now() + 24 * 60 * 60 * 1_000, tz);
    return {
      name: "",
      prompt: "",
      kind: "weekly",
      timeZone: tz,
      hour: "09",
      minute: "00",
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      day: "1",
      onceDate: tomorrow.date,
      onceTime: "09:00",
    };
  }
  const { cadence } = schedule;
  const fallback = epochMsToZonedDateTime(
    cadence.kind === "once" ? cadence.at : Date.now() + 24 * 60 * 60 * 1_000,
    cadence.timeZone,
  );
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    kind: cadence.kind,
    timeZone: cadence.timeZone,
    hour: cadence.kind === "once" ? fallback.time.slice(0, 2) : String(cadence.hour).padStart(2, "0"),
    minute: cadence.kind === "once" ? fallback.time.slice(3, 5) : String(cadence.minute).padStart(2, "0"),
    weekdays: cadence.kind === "weekly" ? [...cadence.weekdays].sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6, 7],
    day: cadence.kind === "monthly" ? String(cadence.day) : "1",
    onceDate: fallback.date,
    onceTime: fallback.time,
  };
}

function buildCadence(draft: DraftState): { cadence?: BotCadence; error?: string } {
  const timeZone = draft.timeZone.trim();
  if (!timeZone) return { error: "Enter an IANA time zone (for example Asia/Seoul or UTC)." };
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    return { error: `Unknown time zone "${timeZone}".` };
  }
  if (draft.kind === "once") {
    const at = zonedDateTimeToEpochMs(draft.onceDate, draft.onceTime, timeZone);
    if (at === undefined) return { error: "Enter date as YYYY-MM-DD and time as HH:MM." };
    if (at <= Date.now()) return { error: "Choose a future date and time." };
    return { cadence: { kind: "once", at, timeZone } };
  }
  const hour = Number(draft.hour.trim());
  const minute = Number(draft.minute.trim());
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return { error: "Hour must be 0–23 and minute must be 0–59." };
  }
  if (draft.kind === "monthly") {
    const day = Number(draft.day.trim());
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      return { error: "Day of month must be 1–31." };
    }
    return { cadence: { kind: "monthly", day, hour, minute, timeZone } };
  }
  const weekdays = [...new Set(draft.weekdays)].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b);
  if (weekdays.length === 0) return { error: "Select at least one day of the week." };
  return { cadence: { kind: "weekly", weekdays, hour, minute, timeZone } };
}

function SegmentButton({ theme, label, selected, onPress }: {
  theme: Theme;
  label: string;
  selected: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        flex: 1,
        minHeight: 34,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        paddingHorizontal: 10,
        backgroundColor: selected ? theme.colors.accent : pressed ? theme.colors.surface2 : "transparent",
      })}
    >
      <Text style={{
        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
        fontSize: 13,
        fontWeight: selected ? "600" : "500",
      }}>{label}</Text>
    </Pressable>
  );
}

function DayChip({ theme, label, selected, onPress }: {
  theme: Theme;
  label: string;
  selected: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        minWidth: 42,
        minHeight: 32,
        paddingHorizontal: 10,
        borderRadius: 8,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.accent : pressed ? theme.colors.surface2 : theme.colors.surface0,
      })}
    >
      <Text style={{
        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
        fontSize: 12,
        fontWeight: "600",
      }}>{label}</Text>
    </Pressable>
  );
}

function ScheduleEditor({ theme, bot, initial, onCancel, onSaved }: {
  theme: Theme;
  bot: Bot;
  initial?: BotSchedule;
  onCancel(): void;
  onSaved(): void;
}) {
  const callSchedules = useRpc(botSchedulesRpc);
  const [draft, setDraft] = useState<DraftState>(() => makeDraft(initial));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Keep one idempotency UUID per create draft so retries never create duplicates.
  const createIdRef = useRef<{ signature: string; id: string } | null>(null);

  function update<K extends keyof DraftState>(key: K, value: DraftState[K]) {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setError("");
  }

  function toggleWeekday(day: number) {
    const exists = draft.weekdays.includes(day);
    const next = exists ? draft.weekdays.filter((d) => d !== day) : [...draft.weekdays, day].sort((a, b) => a - b);
    update("weekdays", next);
  }

  async function submit() {
    const name = draft.name.trim();
    const prompt = draft.prompt.trim();
    if (!name) { setError("Enter a short name for this schedule."); return; }
    if (!prompt) { setError("Enter the prompt to deliver to the bot."); return; }
    const built = buildCadence(draft);
    if (!built.cadence) { setError(built.error ?? "Invalid schedule."); return; }

    setSaving(true);
    setError("");
    try {
      if (initial) {
        const res = await callSchedules({
          op: "update",
          id: initial.id,
          botId: bot.id,
          name,
          prompt,
          cadence: built.cadence,
        });
        if (res.error) { setError(formatScheduleError(res.error)); return; }
      } else {
        const signature = JSON.stringify({ name, prompt, cadence: built.cadence });
        if (!createIdRef.current || createIdRef.current.signature !== signature) {
          createIdRef.current = { signature, id: newScheduleUuid() };
        }
        const res = await callSchedules({
          op: "create",
          id: createIdRef.current.id,
          botId: bot.id,
          name,
          prompt,
          cadence: built.cadence,
        });
        if (res.error) { setError(formatScheduleError(res.error)); return; }
        createIdRef.current = null;
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save schedule.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={{ gap: 16 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <TextAction theme={theme} icon="ChevronLeft" label="Schedules" color={theme.colors.foregroundMuted} onPress={onCancel} />
        <Label theme={theme} strong>{initial ? "Edit schedule" : "New schedule"}</Label>
      </View>

      {error !== "" && <StatusBanner theme={theme} text={error} />}

      <Section theme={theme} title="Details">
        <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
          <Label theme={theme}>Name</Label>
          <TextInput
            value={draft.name}
            onChangeText={(text) => update("name", text)}
            placeholder="Morning check-in"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Schedule name"
            style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 14, paddingVertical: 6, textAlign: "right" }}
          />
        </View>
        <Divider theme={theme} />
        <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 6 }}>
          <Label theme={theme} size="caption" muted>Prompt delivered to {bot.name}</Label>
          <TextInput
            value={draft.prompt}
            onChangeText={(text) => update("prompt", text)}
            placeholder="Summarize today's priorities and flag anything urgent."
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Schedule prompt"
            multiline
            style={{
              minHeight: 88,
              color: theme.colors.foreground,
              fontSize: 14,
              lineHeight: 20,
              textAlignVertical: "top",
              paddingVertical: 4,
            }}
          />
        </View>
      </Section>

      <Section theme={theme} title="Cadence">
        <View style={{ padding: 8 }}>
          <View style={{ ...row, gap: 4, padding: 3, borderRadius: 10, backgroundColor: theme.colors.surface0 }}>
            <SegmentButton theme={theme} label="Weekly" selected={draft.kind === "weekly"} onPress={() => update("kind", "weekly")} />
            <SegmentButton theme={theme} label="Monthly" selected={draft.kind === "monthly"} onPress={() => update("kind", "monthly")} />
            <SegmentButton theme={theme} label="Once" selected={draft.kind === "once"} onPress={() => update("kind", "once")} />
          </View>
        </View>
        <Divider theme={theme} />

        {draft.kind === "weekly" && (
          <>
            <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
              <View style={{ ...wrapRow, justifyContent: "space-between" }}>
                <Label theme={theme} size="caption" muted>Days</Label>
                <View style={row}>
                  <TextAction theme={theme} label="Daily" onPress={() => update("weekdays", [1, 2, 3, 4, 5, 6, 7])} />
                  <TextAction theme={theme} label="Weekdays" onPress={() => update("weekdays", [2, 3, 4, 5, 6])} />
                </View>
              </View>
              <View style={wrapRow}>
                {WEEKDAY_OPTIONS.map((day) => (
                  <DayChip
                    key={day.value}
                    theme={theme}
                    label={day.short}
                    selected={draft.weekdays.includes(day.value)}
                    onPress={() => toggleWeekday(day.value)}
                  />
                ))}
              </View>
            </View>
            <Divider theme={theme} />
          </>
        )}

        {draft.kind === "monthly" && (
          <>
            <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
              <Label theme={theme}>Day of month (1–31)</Label>
              <TextInput
                value={draft.day}
                onChangeText={(text) => update("day", text)}
                placeholder="15"
                keyboardType="number-pad"
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel="Day of month"
                style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 14, paddingVertical: 6, textAlign: "right" }}
              />
            </View>
            <Divider theme={theme} />
          </>
        )}

        {draft.kind === "once" ? (
          <>
            <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
              <Label theme={theme}>Date (YYYY-MM-DD)</Label>
              <TextInput
                value={draft.onceDate}
                onChangeText={(text) => update("onceDate", text)}
                placeholder="2026-12-15"
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel="Run date"
                style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 14, paddingVertical: 6, textAlign: "right" }}
              />
            </View>
            <Divider theme={theme} />
            <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
              <Label theme={theme}>Time (HH:MM)</Label>
              <TextInput
                value={draft.onceTime}
                onChangeText={(text) => update("onceTime", text)}
                placeholder="09:00"
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel="Run time"
                style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 14, paddingVertical: 6, textAlign: "right" }}
              />
            </View>
          </>
        ) : (
          <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
            <Label theme={theme}>Time (24h)</Label>
            <View style={{ ...row, marginLeft: "auto", gap: 6 }}>
              <TextInput
                value={draft.hour}
                onChangeText={(text) => update("hour", text)}
                placeholder="09"
                keyboardType="number-pad"
                accessibilityLabel="Hour"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  width: 44,
                  color: theme.colors.foreground,
                  fontSize: 14,
                  textAlign: "center",
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface0,
                }}
              />
              <Label theme={theme} muted>:</Label>
              <TextInput
                value={draft.minute}
                onChangeText={(text) => update("minute", text)}
                placeholder="00"
                keyboardType="number-pad"
                accessibilityLabel="Minute"
                placeholderTextColor={theme.colors.foregroundMuted}
                style={{
                  width: 44,
                  color: theme.colors.foreground,
                  fontSize: 14,
                  textAlign: "center",
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface0,
                }}
              />
            </View>
          </View>
        )}

        <Divider theme={theme} />
        <View style={{ ...row, minHeight: 44, paddingHorizontal: 14, gap: 12 }}>
          <Label theme={theme}>Time zone</Label>
          <TextInput
            value={draft.timeZone}
            onChangeText={(text) => update("timeZone", text)}
            placeholder="Asia/Seoul"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Time zone"
            style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: 14, paddingVertical: 6, textAlign: "right" }}
          />
        </View>
      </Section>

      <ActionBar>
        <Button theme={theme} label="Cancel" disabled={saving} onPress={onCancel} />
        <Button theme={theme} primary label={initial ? "Save changes" : "Create schedule"} busy={saving} onPress={() => void submit()} />
      </ActionBar>
    </View>
  );
}

function runStatusPresentation(run: BotScheduleRun): { label: string; tone: "accent" | "success" | "danger" | "muted" } {
  if (run.status === "delivered") return { label: "Delivered to bot", tone: "success" };
  if (run.status === "pending") {
    return run.error
      ? { label: "Delivery unconfirmed · retrying", tone: "danger" }
      : { label: "Delivering", tone: "accent" };
  }
  return { label: "Delivery unconfirmed", tone: "danger" };
}

function ScheduleHistory({ theme, hostId, bot, schedule, running, onRunNow, onBack }: {
  theme: Theme;
  hostId: string;
  bot: Bot;
  schedule: BotSchedule;
  running: boolean;
  onRunNow(): void;
  onBack(): void;
}) {
  const callSchedules = useRpc(botSchedulesRpc);
  const runsQuery = useQuery({
    queryKey: botScheduleRunsQueryKey(hostId, bot.id, schedule.id),
    queryFn: async () => {
      const res = await callSchedules({ op: "runs", id: schedule.id, botId: bot.id, limit: 30 });
      if (res.error) throw new Error(formatScheduleError(res.error));
      return res.runs ?? [];
    },
  });
  const runs = runsQuery.data ?? [];

  return (
    <View style={{ gap: 16 }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <TextAction theme={theme} icon="ChevronLeft" label="Schedules" color={theme.colors.foregroundMuted} onPress={onBack} />
        <View style={row}>
          <TextAction
            theme={theme}
            icon="RotateCcw"
            label="Refresh"
            color={theme.colors.foregroundMuted}
            busy={runsQuery.isFetching}
            onPress={() => void runsQuery.refetch()}
          />
          <TextAction theme={theme} icon="Play" label="Run now" busy={running} onPress={onRunNow} />
        </View>
      </View>

      <Section
        theme={theme}
        title={schedule.name}
        caption="Delivery confirms the prompt reached this bot's chat. Bot reply completion happens in chat."
      >
        <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 4 }}>
          <Label theme={theme} size="caption" muted>{formatCadence(schedule.cadence)}</Label>
          <Text numberOfLines={3} style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 18 }}>
            {schedule.prompt}
          </Text>
        </View>
      </Section>

      {runsQuery.isError && (
        <StatusBanner
          theme={theme}
          text={runsQuery.error instanceof Error ? runsQuery.error.message : "Could not load delivery history."}
        />
      )}

      {runsQuery.isPending ? (
        <View style={{ ...row, justifyContent: "center", paddingVertical: 20 }}>
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          <Label theme={theme} muted size="caption">Loading delivery history…</Label>
        </View>
      ) : runs.length === 0 ? (
        <EmptyState
          theme={theme}
          icon="Clock"
          title="No deliveries yet"
          hint="Each scheduled or manual delivery for this prompt will appear here."
        />
      ) : (
        <Section theme={theme} title={`Recent deliveries (${runs.length})`}>
          {runs.map((entry, index) => {
            const status = runStatusPresentation(entry);
            const at = entry.deliveredAt ?? entry.endedAt ?? entry.lastAttemptAt ?? entry.startedAt;
            return (
              <View key={entry.id}>
                {index > 0 && <Divider theme={theme} />}
                <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 4 }}>
                  <View style={{ ...wrapRow, justifyContent: "space-between" }}>
                    <StatusPill theme={theme} label={status.label} tone={status.tone} />
                    <Label theme={theme} size="caption" muted>
                      {entry.trigger === "manual" ? "Manual" : "Scheduled"} · {formatScheduleTimestamp(at, schedule.cadence.timeZone)}
                    </Label>
                  </View>
                  <Label theme={theme} size="caption" muted>
                    Started {formatScheduleTimestamp(entry.startedAt, schedule.cadence.timeZone)}
                    {entry.attempts > 1 ? ` · ${entry.attempts} attempts` : ""}
                  </Label>
                  {entry.error && (
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                      {formatScheduleError(entry.error)}
                    </Text>
                  )}
                </View>
              </View>
            );
          })}
        </Section>
      )}
    </View>
  );
}

type ViewMode =
  | { kind: "list" }
  | { kind: "create" }
  | { kind: "edit"; scheduleId: string }
  | { kind: "history"; scheduleId: string };

export function BotSchedules({ theme, hostId, bot, compact }: {
  theme: Theme;
  hostId: string;
  bot: Bot;
  compact: boolean;
}) {
  const callSchedules = useRpc(botSchedulesRpc);
  const queryClient = useQueryClient();
  const [view, setView] = useState<ViewMode>({ kind: "list" });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  // Retain the same delivery UUID per schedule when retrying an unconfirmed Run now.
  const runTokensRef = useRef(new Map<string, string>());

  const listQuery = useQuery({
    queryKey: botSchedulesQueryKey(hostId, bot.id),
    queryFn: async () => {
      const res = await callSchedules({ op: "list", botId: bot.id });
      if (res.error) throw new Error(formatScheduleError(res.error));
      return res.schedules ?? [];
    },
  });

  const schedules = useMemo(() => {
    const items = listQuery.data ?? [];
    return [...items].sort((a, b) => {
      if (a.paused !== b.paused) return a.paused ? 1 : -1;
      const aNext = a.nextAt ?? Infinity;
      const bNext = b.nextAt ?? Infinity;
      if (aNext !== bNext) return aNext - bNext;
      return a.name.localeCompare(b.name);
    });
  }, [listQuery.data]);

  function invalidate(scheduleId?: string) {
    void queryClient.invalidateQueries({ queryKey: botSchedulesQueryKey(hostId, bot.id) }, NO_CANCEL);
    if (scheduleId) {
      void queryClient.invalidateQueries({ queryKey: botScheduleRunsQueryKey(hostId, bot.id, scheduleId) }, NO_CANCEL);
    }
  }

  async function togglePause(schedule: BotSchedule) {
    setError("");
    setNotice("");
    setBusyId(schedule.id);
    try {
      const res = await callSchedules({ op: "pause", id: schedule.id, botId: bot.id, paused: !schedule.paused });
      if (res.error) { setError(formatScheduleError(res.error)); return; }
      invalidate(schedule.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update schedule.");
    } finally {
      setBusyId((current) => (current === schedule.id ? null : current));
    }
  }

  async function triggerRunNow(schedule: BotSchedule) {
    setError("");
    setNotice("");
    setBusyId(schedule.id);
    const messageId = runTokensRef.current.get(schedule.id) ?? newScheduleUuid();
    runTokensRef.current.set(schedule.id, messageId);
    try {
      const res = await callSchedules({ op: "run", id: schedule.id, botId: bot.id, messageId });
      if (res.error) {
        if (res.error === "SCHEDULE_DELIVERY_PENDING") {
          runTokensRef.current.delete(schedule.id);
        }
        setError(formatScheduleError(res.error));
        return;
      }
      runTokensRef.current.delete(schedule.id);
      setNotice(`Delivered "${schedule.name}" to ${bot.name}. Reply completion happens in chat.`);
      invalidate(schedule.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not deliver scheduled prompt.");
    } finally {
      setBusyId((current) => (current === schedule.id ? null : current));
    }
  }

  async function removeSchedule(schedule: BotSchedule) {
    setError("");
    setNotice("");
    setBusyId(schedule.id);
    try {
      const res = await callSchedules({ op: "delete", id: schedule.id, botId: bot.id });
      if (res.error) { setError(formatScheduleError(res.error)); return; }
      runTokensRef.current.delete(schedule.id);
      setConfirmDeleteId(null);
      if (view.kind !== "list" && "scheduleId" in view && view.scheduleId === schedule.id) {
        setView({ kind: "list" });
      }
      invalidate(schedule.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete schedule.");
    } finally {
      setBusyId((current) => (current === schedule.id ? null : current));
    }
  }

  const activeHistorySchedule = view.kind === "history"
    ? schedules.find((s) => s.id === view.scheduleId)
    : undefined;
  const activeEditSchedule = view.kind === "edit"
    ? schedules.find((s) => s.id === view.scheduleId)
    : undefined;

  return (
    <View style={{ gap: 14 }}>
      <SchedulesLiveSync
        hostId={hostId}
        botId={bot.id}
        historyScheduleId={view.kind === "history" ? view.scheduleId : null}
      />

      {view.kind === "create" || (view.kind === "edit" && activeEditSchedule) ? (
        <ScheduleEditor
          theme={theme}
          bot={bot}
          initial={view.kind === "edit" ? activeEditSchedule : undefined}
          onCancel={() => setView({ kind: "list" })}
          onSaved={() => {
            invalidate(view.kind === "edit" ? view.scheduleId : undefined);
            setView({ kind: "list" });
          }}
        />
      ) : view.kind === "history" && activeHistorySchedule ? (
        <ScheduleHistory
          theme={theme}
          hostId={hostId}
          bot={bot}
          schedule={activeHistorySchedule}
          running={busyId === activeHistorySchedule.id}
          onRunNow={() => void triggerRunNow(activeHistorySchedule)}
          onBack={() => setView({ kind: "list" })}
        />
      ) : (
        <>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Label theme={theme} size="caption" muted>
              {schedules.length === 0 ? "No schedules" : `${schedules.length} schedule${schedules.length === 1 ? "" : "s"}`}
            </Label>
            <TextAction theme={theme} icon="Plus" label="New schedule" onPress={() => { setError(""); setNotice(""); setView({ kind: "create" }); }} />
          </View>

          {error !== "" && <StatusBanner theme={theme} text={error} />}
          {notice !== "" && (
            <View style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
              <Label theme={theme} size="caption" muted>{notice}</Label>
            </View>
          )}
          {listQuery.isError && (
            <StatusBanner
              theme={theme}
              text={listQuery.error instanceof Error ? listQuery.error.message : "Could not load schedules."}
            />
          )}

          {listQuery.isPending ? (
            <View style={{ ...row, justifyContent: "center", paddingVertical: 20 }}>
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
              <Label theme={theme} muted size="caption">Loading schedules…</Label>
            </View>
          ) : schedules.length === 0 ? (
            <View style={{ alignItems: "center", gap: 4 }}>
              <EmptyState
                theme={theme}
                icon="CalendarClock"
                title="No schedules yet"
                hint={`Create a schedule for ${bot.name} or ask ${bot.name} in chat to set one up.`}
              />
              <Button theme={theme} primary label="New schedule" onPress={() => setView({ kind: "create" })} />
            </View>
          ) : (
            <Section
              theme={theme}
              caption="Scheduled prompts are delivered to this bot's chat. Native Paseo daemon schedules and Today Spaces stay separate."
            >
              {schedules.map((schedule, index) => {
                const busy = busyId === schedule.id;
                const confirming = confirmDeleteId === schedule.id;
                const statusBadge = schedule.paused
                  ? { label: "Paused", tone: "muted" as const }
                  : schedule.nextAt !== undefined
                    ? { label: "Active", tone: "accent" as const }
                    : schedule.lastError
                      ? { label: "Unconfirmed", tone: "danger" as const }
                      : { label: "Finished", tone: "muted" as const };
                return (
                  <View key={schedule.id}>
                    {index > 0 && <Divider theme={theme} />}
                    <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 6 }}>
                      <View style={{ ...wrapRow, justifyContent: "space-between" }}>
                        <View style={{ ...row, flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", flexShrink: 1 }}>
                            {schedule.name}
                          </Text>
                          <StatusPill theme={theme} label={statusBadge.label} tone={statusBadge.tone} />
                        </View>
                        <View style={row}>
                          <RowIconButton
                            theme={theme}
                            compact={compact}
                            icon="Play"
                            label={`Run ${schedule.name} now`}
                            disabled={busy}
                            onPress={() => void triggerRunNow(schedule)}
                          />
                          <RowIconButton
                            theme={theme}
                            compact={compact}
                            icon={schedule.paused ? "RotateCcw" : "Pause"}
                            label={schedule.paused ? `Resume ${schedule.name}` : `Pause ${schedule.name}`}
                            disabled={busy}
                            onPress={() => void togglePause(schedule)}
                          />
                          <RowIconButton
                            theme={theme}
                            compact={compact}
                            icon="Clock"
                            label={`History for ${schedule.name}`}
                            disabled={busy}
                            onPress={() => { setError(""); setNotice(""); setView({ kind: "history", scheduleId: schedule.id }); }}
                          />
                          <RowIconButton
                            theme={theme}
                            compact={compact}
                            icon="Pencil"
                            label={`Edit ${schedule.name}`}
                            disabled={busy}
                            onPress={() => { setError(""); setNotice(""); setView({ kind: "edit", scheduleId: schedule.id }); }}
                          />
                          <RowIconButton
                            theme={theme}
                            compact={compact}
                            icon="Trash2"
                            label={`Delete ${schedule.name}`}
                            disabled={busy}
                            color={theme.colors.statusDanger}
                            onPress={() => setConfirmDeleteId(confirming ? null : schedule.id)}
                          />
                        </View>
                      </View>

                      <Label theme={theme} size="caption" muted>{formatCadence(schedule.cadence)}</Label>
                      <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 }}>
                        {schedule.prompt}
                      </Text>

                      <View style={wrapRow}>
                        {schedule.nextAt !== undefined && !schedule.paused && (
                          <Label theme={theme} size="caption" muted>
                            Next: {formatScheduleTimestamp(schedule.nextAt, schedule.cadence.timeZone)}
                          </Label>
                        )}
                        {schedule.lastAt !== undefined && (
                          <Label theme={theme} size="caption" muted>
                            Delivered: {formatScheduleTimestamp(schedule.lastAt, schedule.cadence.timeZone)}
                          </Label>
                        )}
                        {schedule.lastError && (
                          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
                            {formatScheduleError(schedule.lastError)}
                          </Text>
                        )}
                        {busy && <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />}
                      </View>

                      {confirming && (
                        <View style={{ ...wrapRow, justifyContent: "space-between", paddingTop: 6 }}>
                          <Label theme={theme} size="caption">Delete this schedule and its delivery history?</Label>
                          <View style={row}>
                            <Button theme={theme} label="Cancel" disabled={busy} onPress={() => setConfirmDeleteId(null)} />
                            <Button theme={theme} primary danger label="Delete" busy={busy} onPress={() => void removeSchedule(schedule)} />
                          </View>
                        </View>
                      )}
                    </View>
                  </View>
                );
              })}
            </Section>
          )}
        </>
      )}
    </View>
  );
}
