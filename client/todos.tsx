import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Animated, Platform, Pressable, Text, View } from "react-native";
import { formatBriefingTimeKst } from "../shared/briefings";
import {
  addDaysKst,
  countUrgentTodos,
  formatDateInput,
  formatDueLabel,
  formatShortDate,
  groupTodos,
  isValidDateString,
  kstDateString,
  monthGrid,
  nextWeekDateKst,
  parseDueInput,
  thisWeekendDateKst,
  todoChanges,
  todosRpc,
  withEmptyTodoTrash,
  withoutTrashedTodo,
  withTodoRestored,
  withTodoTrashed,
  type Todo,
  type TodoGroupKey,
} from "../shared/todos";
import {
  EmptyState,
  Hairline,
  InlineInput,
  Label,
  LoadingState,
  RoundCheckbox,
  RowIconButton,
  SectionHeader,
  StatusBanner,
  TextAction,
  row,
  screenMetrics,
  wrapRow,
  type Theme,
} from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";
import { TRASH_ROW_PAD_X, TrashEntry, TrashHeader, TrashRow } from "./trash";
import { trackRowUnderPointer } from "./web";

export type TodosData = {
  todos: Todo[];
  trash: Todo[];
  urgentCount: number;
};

export function todosQueryKey(hostId: string) {
  return ["nexus-bots", "todos", hostId] as const;
}

/** Shapes a list response; older servers only send `done`, which then stands in for Trash. */
export function todosDataFromList(res: { todos?: Todo[]; trash?: Todo[]; done?: Todo[]; urgentCount?: number }): TodosData {
  const todos = res.todos ?? [];
  return { todos, trash: res.trash ?? res.done ?? [], urgentCount: res.urgentCount ?? countUrgentTodos(todos) };
}

// Checkbox (20) + gap (12): where row text starts, so separators line up under titles.
const TEXT_INSET = 32;
const ROW_ID_PREFIX = "nexus-bots-todo-row-";
// Completing: the check shows for a beat, then the row fades out and moves to Trash.
const COMPLETE_HOLD_MS = 120;
const COMPLETE_FADE_MS = 160;

// react-native-web renders a multiline input as a 2-row textarea; start the notes line at one row.
const SINGLE_LINE_ON_WEB = Platform.OS === "web" ? { numberOfLines: 1 } : {};

function formatTodoError(code: string | undefined): string {
  switch (code) {
    case "UNSUPPORTED_TODO_VERSION":
      return "This to-do file uses an unsupported version. Editing is blocked to keep it safe.";
    case "INVALID_TODO_STORE":
      return "The to-do file is not in a valid format.";
    case "TODO_LOCK_TIMEOUT":
      return "The to-do file is busy. Try again in a moment.";
    case "TODO_NOT_DONE":
      return "Only completed to-dos can be deleted.";
    case "TODO_NOT_FOUND":
      return "That to-do no longer exists.";
    case "INVALID_TODO_INPUT":
      return "Check the title and the date (YYYY-MM-DD).";
    default:
      return code || "Could not update to-dos.";
  }
}

/** One line per option, Paseo menu-row geometry (28pt, 44 touch); the date sits on the right. */
function DateMenuItem({ theme, compact, icon, title, detail, selected, onPress }: {
  theme: Theme;
  compact: boolean;
  icon?: string;
  title: string;
  detail?: string;
  selected?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityState={{ selected: Boolean(selected) }}
      accessibilityLabel={detail ? `${title}, ${detail}` : title}
      onPress={onPress}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => ({
        ...row,
        gap: 8,
        minHeight: compact ? 44 : 28,
        marginHorizontal: 4,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
      })}
    >
      <View style={{ width: 16, alignItems: "center" }}>
        {icon ? <Icon name={icon} size={14} color={theme.colors.foregroundMuted} /> : null}
      </View>
      <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 14, lineHeight: 18 }}>{title}</Text>
      {detail ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{detail}</Text> : null}
      <View style={{ width: 14, alignItems: "center" }}>
        {selected ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
      </View>
    </Pressable>
  );
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAY_HEADERS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
// Small calendar on wide layouts; touch-sized cells on compact ones.
const CALENDAR_SIZES = {
  wide: { cellWidth: 28, cellHeight: 26, day: 12, header: 11, month: 14, nav: 24, input: 12 },
  compact: { cellWidth: 36, cellHeight: 32, day: 14, header: 12, month: 15, nav: 32, input: 15 },
} as const;

function CalendarPicker({ theme, compact, value, onPick }: { theme: Theme; compact: boolean; value: string; onPick(date: string): void }) {
  const s = CALENDAR_SIZES[compact ? "compact" : "wide"];
  const today = kstDateString();
  const initial = isValidDateString(value) ? value : today;
  const [text, setText] = useState(formatDateInput(initial));
  const [view, setView] = useState({ year: Number(initial.slice(0, 4)), month: Number(initial.slice(5, 7)) });
  const [error, setError] = useState("");
  const typed = parseDueInput(text);

  function shiftMonth(delta: number) {
    setView(({ year, month }) => {
      const index = year * 12 + (month - 1) + delta;
      return { year: Math.floor(index / 12), month: (index % 12) + 1 };
    });
  }

  function changeText(next: string) {
    setText(next);
    if (error) setError("");
    const parsed = parseDueInput(next);
    if (parsed) setView({ year: Number(parsed.slice(0, 4)), month: Number(parsed.slice(5, 7)) });
  }

  function submitText() {
    if (typed) onPick(typed);
    else setError("Use a date like 12/31/2026.");
  }

  const navButton = (icon: string, label: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      onPress={onPress}
      style={({ pressed }) => ({ width: s.nav, height: s.nav, alignItems: "center", justifyContent: "center", borderRadius: 6, opacity: pressed ? 0.5 : 1 })}
    >
      <Icon name={icon} size={icon === "Dot" ? 20 : 14} color={theme.colors.foregroundMuted} />
    </Pressable>
  );

  return (
    <View style={{ gap: 6, padding: 8 }}>
      <View style={{ ...row, gap: 8 }}>
        <InlineInput
          theme={theme}
          size={s.input}
          value={text}
          onChangeText={changeText}
          placeholder="MM/DD/YYYY"
          maxLength={10}
          keyboardType="numbers-and-punctuation"
          returnKeyType="done"
          onSubmitEditing={submitText}
          style={{ flex: 1, borderBottomWidth: 1, borderBottomColor: error ? theme.colors.statusDanger : theme.colors.border }}
        />
        <TextAction theme={theme} label="Set" disabled={!typed} onPress={submitText} />
      </View>
      {error !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: s.month, fontWeight: "600", paddingLeft: 4 }}>
          {MONTH_NAMES[view.month - 1]} {view.year}
        </Text>
        <View style={{ ...row, gap: 2 }}>
          {navButton("ChevronLeft", "Previous month", () => shiftMonth(-1))}
          {navButton("Dot", "This month", () => setView({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) }))}
          {navButton("ChevronRight", "Next month", () => shiftMonth(1))}
        </View>
      </View>
      <View style={{ alignSelf: "center" }}>
        <View style={{ flexDirection: "row" }}>
          {WEEKDAY_HEADERS.map((day) => (
            <Text key={day} style={{ width: s.cellWidth, textAlign: "center", color: theme.colors.foregroundMuted, fontSize: s.header, fontWeight: "500", paddingBottom: 2 }}>
              {day}
            </Text>
          ))}
        </View>
        {monthGrid(view.year, view.month).map((week) => (
          <View key={week[0]} style={{ flexDirection: "row" }}>
            {week.map((date) => {
              const inMonth = Number(date.slice(5, 7)) === view.month;
              const selected = date === value;
              const isToday = date === today;
              return (
                <Pressable
                  key={date}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={formatShortDate(date)}
                  onPress={() => onPick(date)}
                  style={({ pressed }) => ({
                    width: s.cellWidth,
                    height: s.cellHeight,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: selected ? theme.colors.accent : pressed || isToday ? theme.colors.surface2 : "transparent",
                  })}
                >
                  <Text
                    style={{
                      fontSize: s.day,
                      fontWeight: selected || isToday ? "600" : "400",
                      color: selected
                        ? theme.colors.accentForeground
                        : isToday
                          ? theme.colors.accent
                          : inMonth
                            ? theme.colors.foreground
                            : theme.colors.foregroundMuted,
                      opacity: inMonth || selected ? 1 : 0.5,
                    }}
                  >
                    {Number(date.slice(8, 10))}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}

/** Reminders-style date control: an "Add Date" pill that opens a menu; Custom… opens a calendar. */
function DuePicker({ theme, compact, value, onChange }: {
  theme: Theme;
  compact: boolean;
  value: string;
  onChange(next: string): void;
}) {
  const [panel, setPanel] = useState<"closed" | "menu" | "custom">("closed");
  const trimmed = value.trim();
  const hasDate = isValidDateString(trimmed);
  const today = kstDateString();
  const presets = [
    { label: "Today", date: today },
    { label: "Tomorrow", date: addDaysKst(today, 1) },
    { label: "This Weekend", date: thisWeekendDateKst() },
    { label: "Next Week", date: nextWeekDateKst() },
  ];
  const presetMatch = presets.some((preset) => preset.date === trimmed);

  function pick(next: string) {
    onChange(next);
    setPanel("closed");
  }

  // Paseo's small pill button: 28pt tall (32 touch), 12pt text.
  const pillHeight = compact ? 32 : 28;
  const pillStyle = (pressed: boolean) => ({
    ...row,
    gap: 6,
    height: pillHeight,
    paddingHorizontal: 12,
    borderRadius: pillHeight / 2,
    backgroundColor: pressed || panel !== "closed" ? theme.colors.surface2 : theme.colors.surface1,
  });

  return (
    <View style={{ gap: 6 }}>
      <View style={{ ...wrapRow, gap: 8 }}>
        <View style={{ ...row, gap: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: panel !== "closed" }}
            accessibilityLabel={hasDate ? `Due ${formatDueLabel(trimmed)}, change date` : "Add date"}
            onPress={() => setPanel((open) => (open === "closed" ? "menu" : "closed"))}
            style={({ pressed }) => pillStyle(pressed)}
          >
            <Icon name="Calendar" size={compact ? 14 : 12} color={hasDate ? theme.colors.accent : theme.colors.foregroundMuted} />
            <Text style={{ fontSize: compact ? 14 : 12, fontWeight: "500", color: hasDate ? theme.colors.accent : theme.colors.foreground }}>
              {hasDate ? `${formatDueLabel(trimmed)} · ${formatShortDate(trimmed)}` : "Add Date"}
            </Text>
          </Pressable>
          {hasDate && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Remove date"
              hitSlop={8}
              onPress={() => pick("")}
              style={({ pressed }) => ({ width: 24, height: pillHeight, alignItems: "center", justifyContent: "center", opacity: pressed ? 0.5 : 1 })}
            >
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
      </View>
      {panel !== "closed" && (
        <View
          style={{
            width: "100%",
            maxWidth: compact ? 300 : 240,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            paddingVertical: panel === "menu" ? 4 : 0,
          }}
        >
          {panel === "menu" ? (
            <View>
              <DateMenuItem theme={theme} compact={compact} title="None" selected={!hasDate} onPress={() => pick("")} />
              {presets.map((preset) => (
                <DateMenuItem
                  key={preset.label}
                  theme={theme}
                  compact={compact}
                  icon="Calendar"
                  title={preset.label}
                  detail={formatShortDate(preset.date)}
                  selected={trimmed === preset.date}
                  onPress={() => pick(preset.date)}
                />
              ))}
              <View style={{ height: 1, backgroundColor: theme.colors.border, marginVertical: 4 }} />
              <DateMenuItem
                theme={theme}
                compact={compact}
                icon="CalendarDays"
                title="Custom…"
                detail={hasDate && !presetMatch ? formatShortDate(trimmed) : undefined}
                selected={hasDate && !presetMatch}
                onPress={() => setPanel("custom")}
              />
            </View>
          ) : (
            <CalendarPicker theme={theme} compact={compact} value={trimmed} onPick={pick} />
          )}
        </View>
      )}
    </View>
  );
}

function validateDraft(title: string, due: string): string {
  if (!title.trim()) return "Enter a title.";
  if (due.trim() && !isValidDateString(due.trim())) return "Use a date like 2026-12-31.";
  return "";
}

function AddRow({ theme, compact, busy, onAdd }: {
  theme: Theme;
  compact: boolean;
  busy: boolean;
  onAdd(input: { title: string; due: string | null; note: string | null }, reset: () => void): void;
}) {
  const m = screenMetrics(compact);
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  function reset() {
    setTitle("");
    setDue("");
    setNote("");
    setError("");
  }

  function submit() {
    const problem = validateDraft(title, due);
    if (problem) { setError(problem); return; }
    setError("");
    onAdd({ title: title.trim(), due: due.trim() || null, note: note.trim() || null }, reset);
  }

  return (
    <View style={{ paddingVertical: 6 }}>
      <View style={{ ...row, gap: 12, minHeight: m.rowMinHeight }}>
        <View style={{ width: 20, alignItems: "center" }}>
          <Icon name="Plus" size={18} color={theme.colors.accent} />
        </View>
        <InlineInput
          theme={theme}
          size={m.title}
          value={title}
          onChangeText={(text) => { setTitle(text); if (error) setError(""); }}
          placeholder="Add a to-do"
          maxLength={100}
          returnKeyType="done"
          blurOnSubmit={false}
          onSubmitEditing={submit}
          style={{ flex: 1 }}
        />
        {title.trim() !== "" && <TextAction theme={theme} label="Add" busy={busy} onPress={submit} />}
      </View>
      <View style={{ paddingLeft: TEXT_INSET, gap: 8, paddingBottom: 8 }}>
        {/* Reminders-style notes line: always there, a muted placeholder, no box. */}
        <InlineInput
          theme={theme}
          size={m.secondary}
          value={note}
          onChangeText={setNote}
          placeholder="Notes"
          accessibilityLabel="Notes"
          multiline
          {...SINGLE_LINE_ON_WEB}
          maxLength={1000}
          style={{ color: theme.colors.foregroundMuted, textAlignVertical: "top", minHeight: 20, paddingVertical: 0, marginTop: -6 }}
        />
        <DuePicker
          theme={theme}
          compact={compact}
          value={due}
          onChange={(next) => { setDue(next); if (error) setError(""); }}
        />
        {error !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
      </View>
    </View>
  );
}

function TodoEditor({ theme, compact, item, busy, onCancel, onSave, onDelete }: {
  theme: Theme;
  compact: boolean;
  item: Todo;
  busy: boolean;
  onCancel(): void;
  onSave(patch: { title: string; due: string | null; note: string | null }): void;
  onDelete(): void;
}) {
  const m = screenMetrics(compact);
  const [title, setTitle] = useState(item.title);
  const [due, setDue] = useState(item.due ?? "");
  const [note, setNote] = useState(item.note ?? "");
  const [error, setError] = useState("");

  function save() {
    const problem = validateDraft(title, due);
    if (problem) { setError(problem); return; }
    onSave({ title: title.trim(), due: due.trim() || null, note: note.trim() || null });
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <InlineInput
        theme={theme}
        size={m.title}
        value={title}
        onChangeText={setTitle}
        placeholder="Title"
        maxLength={100}
        autoFocus
        returnKeyType="done"
        onSubmitEditing={save}
        style={{ paddingVertical: 0, minHeight: Math.round(m.title * 1.35) }}
      />
      <InlineInput
        theme={theme}
        size={m.secondary}
        value={note}
        onChangeText={setNote}
        placeholder="Notes"
        multiline
        maxLength={1000}
        style={{ color: theme.colors.foregroundMuted, textAlignVertical: "top" }}
      />
      <DuePicker theme={theme} compact={compact} value={due} onChange={setDue} />
      {error !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
      <View style={{ ...row, gap: 16, paddingBottom: 4 }}>
        {/* Delete lives in the editor too, like the Briefings detail, so touch layouts have it. */}
        <View style={{ marginLeft: -4 }}>
          <RowIconButton theme={theme} compact={compact} icon="Trash2" label="Delete" disabled={busy} onPress={onDelete} />
        </View>
        <View style={{ flex: 1 }} />
        <TextAction theme={theme} label="Cancel" color={theme.colors.foregroundMuted} disabled={busy} onPress={onCancel} />
        <TextAction theme={theme} label="Save" busy={busy} onPress={save} />
      </View>
    </View>
  );
}

type TodoRowActions = {
  onDone(item: Todo): void;
  onDelete(item: Todo): void;
  onEdit(id: string): void;
  onCancelEdit(): void;
  onSaveEdit(id: string, patch: { title: string; due: string | null; note: string | null }): void;
};

const TodoRow = memo(function TodoRow({ item, groupKey, theme, compact, editing, hoverable, hovered, busy, actions }: {
  item: Todo;
  groupKey: TodoGroupKey;
  theme: Theme;
  compact: boolean;
  editing: boolean;
  hoverable: boolean;
  /** Mac/web: show the delete button under the pointer. */
  hovered: boolean;
  busy: boolean;
  actions: TodoRowActions;
}) {
  const m = screenMetrics(compact);
  const overdue = groupKey === "overdue";
  const [completing, setCompleting] = useState(false);
  const fade = useRef(new Animated.Value(1)).current;

  useEffect(() => () => fade.stopAnimation(), [fade]);

  function complete() {
    if (completing) return;
    setCompleting(true);
    Animated.sequence([
      Animated.delay(COMPLETE_HOLD_MS),
      Animated.timing(fade, { toValue: 0, duration: COMPLETE_FADE_MS, useNativeDriver: Platform.OS !== "web" }),
    ]).start(({ finished }) => {
      if (finished) actions.onDone(item);
    });
  }

  const showDelete = (!hoverable || hovered) && !editing && !completing;
  return (
    <Animated.View
      nativeID={ROW_ID_PREFIX + item.id}
      style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, minHeight: m.rowMinHeight, paddingVertical: 10, opacity: fade }}
    >
      <View style={{ paddingTop: compact ? 1 : 0 }}>
        <RoundCheckbox
          theme={theme}
          checked={completing}
          danger={overdue}
          disabled={busy || completing}
          label={`Complete ${item.title}`}
          onPress={complete}
        />
      </View>
      {editing ? (
        <TodoEditor
          theme={theme}
          compact={compact}
          item={item}
          busy={busy}
          onCancel={actions.onCancelEdit}
          onSave={(patch) => actions.onSaveEdit(item.id, patch)}
          onDelete={() => actions.onDelete(item)}
        />
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.title}${item.due ? `, due ${formatDueLabel(item.due)}` : ""}`}
            accessibilityHint="Opens the editor"
            disabled={completing}
            onPress={() => actions.onEdit(item.id)}
            style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 12, opacity: pressed ? 0.6 : 1 })}
          >
            <View style={{ flex: 1, gap: 2 }}>
              <Text
                style={{
                  color: completing ? theme.colors.foregroundMuted : theme.colors.foreground,
                  fontSize: m.title,
                  lineHeight: Math.round(m.title * 1.35),
                  textDecorationLine: completing ? "line-through" : "none",
                }}
              >
                {item.title}
              </Text>
              {item.note ? (
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: m.secondary }}>
                  {item.note}
                </Text>
              ) : null}
            </View>
            {item.due && (!showDelete || !hoverable) ? (
              <Text style={{ color: overdue ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: m.secondary, paddingTop: 1 }}>
                {formatDueLabel(item.due)}
              </Text>
            ) : null}
          </Pressable>
          {/* Sibling of the row's button (web cannot nest buttons), level with the title line. */}
          {showDelete && (
            <View style={{ marginTop: -2, marginBottom: -4 }}>
              <RowIconButton theme={theme} compact={compact} icon="Trash2" label={`Delete ${item.title}`} disabled={busy} onPress={() => actions.onDelete(item)} />
            </View>
          )}
        </>
      )}
    </Animated.View>
  );
});

function trashSecondary(item: Todo): string {
  return [
    item.doneAt ? "Completed" : "",
    item.due ? formatDueLabel(item.due) : "",
    item.note ?? "",
  ].filter(Boolean).join(" · ");
}

function TodosLiveSync({ queryKey }: { queryKey: readonly unknown[] }) {
  useLiveInvalidate(todoChanges, queryKey);
  return null;
}

export function TodosScreen({ theme, host, layout }: PluginScreenProps) {
  const call = useRpc(todosRpc);
  const queryClient = useQueryClient();
  const queryKey = todosQueryKey(host.id);
  const m = screenMetrics(layout.compact);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [viewTrash, setViewTrash] = useState(false);
  const [openTrashId, setOpenTrashId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const paneRef = useRef<View>(null);
  const refreshHoveredRow = useRef<(() => void) | null>(null);

  // Give a short Undo after deleting a to-do.
  const [undo, setUndo] = useState<{ label: string; id: string } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showUndo = (label: string, id: string) => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    setUndo({ label, id });
    undoTimerRef.current = setTimeout(() => { setUndo(null); undoTimerRef.current = null; }, 5000);
  };
  const clearUndo = () => {
    if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    setUndo(null);
  };

  useEffect(() => () => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  const listQuery = useQuery<TodosData>({
    queryKey,
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return todosDataFromList(res);
    },
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
  const fail = (err: unknown) => setActionError(formatTodoError(err instanceof Error ? err.message : undefined));

  const addMutation = useMutation({
    mutationFn: async (input: { title: string; due: string | null; note: string | null; reset: () => void }) => {
      const res = await call({ op: "add", title: input.title, due: input.due, note: input.note });
      if (res.error) throw new Error(res.error);
      return input;
    },
    onSuccess: ({ reset }) => { reset(); setActionError(""); refresh(); },
    onError: fail,
  });

  // Checkbox: completes the to-do, which moves it to Trash.
  const doneMutation = useMutation({
    mutationFn: async (item: Todo) => {
      const res = await call({ op: "done", id: item.id });
      if (res.error) throw new Error(res.error);
      return item;
    },
    onMutate: (item) => {
      setActionError("");
      setEditingId((current) => (current === item.id ? null : current));
      queryClient.setQueryData<TodosData>(queryKey, (current) => current && withTodoTrashed(current, item.id, { completed: true }));
    },
    onSuccess: refresh,
    onError: (err) => { fail(err); refresh(); },
  });

  const deleteMutation = useMutation({
    mutationFn: async (item: Todo) => {
      const res = await call({ op: "trash", id: item.id });
      if (res.error) throw new Error(res.error);
      return item;
    },
    onMutate: (item) => {
      setActionError("");
      setEditingId((current) => (current === item.id ? null : current));
      queryClient.setQueryData<TodosData>(queryKey, (current) => current && withTodoTrashed(current, item.id));
    },
    onSuccess: (item) => {
      showUndo(`Deleted “${item.title}”`, item.id);
      refresh();
    },
    onError: (err) => { fail(err); refresh(); },
  });

  const restoreMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "restore", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      clearUndo();
      setActionError("");
      queryClient.setQueryData<TodosData>(queryKey, (current) => current && withTodoRestored(current, id));
    },
    onSuccess: refresh,
    onError: (err) => { fail(err); refresh(); },
  });

  const purgeMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "purge", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: (id) => {
      setActionError("");
      queryClient.setQueryData<TodosData>(queryKey, (current) => current && withoutTrashedTodo(current, id));
    },
    onSuccess: refresh,
    onError: (err) => { fail(err); refresh(); },
  });

  const emptyTrashMutation = useMutation({
    mutationFn: async () => {
      const res = await call({ op: "emptyTrash" });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onMutate: () => {
      setActionError("");
      queryClient.setQueryData<TodosData>(queryKey, (current) => current && withEmptyTodoTrash(current));
    },
    onSuccess: refresh,
    onError: (err) => { fail(err); refresh(); },
  });

  const updateMutation = useMutation({
    mutationFn: async (input: { id: string; title: string; due: string | null; note: string | null }) => {
      const res = await call({ op: "update", id: input.id, title: input.title, due: input.due, note: input.note });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onSuccess: () => { setEditingId(null); setActionError(""); refresh(); },
    onError: fail,
  });

  // Stable row callbacks so memoized rows skip re-rendering on unrelated state changes.
  const mutationsRef = useRef({ done: doneMutation.mutate, remove: deleteMutation.mutate, update: updateMutation.mutate });
  mutationsRef.current = { done: doneMutation.mutate, remove: deleteMutation.mutate, update: updateMutation.mutate };
  const rowActions = useMemo<TodoRowActions>(() => ({
    onDone: (item) => mutationsRef.current.done(item),
    onDelete: (item) => mutationsRef.current.remove(item),
    onEdit: (id) => setEditingId(id),
    onCancelEdit: () => setEditingId(null),
    onSaveEdit: (id, patch) => mutationsRef.current.update({ id, ...patch }),
  }), []);
  const restoreRef = useRef(restoreMutation.mutate);
  restoreRef.current = restoreMutation.mutate;
  const purgeRef = useRef(purgeMutation.mutate);
  purgeRef.current = purgeMutation.mutate;
  const onRestore = useCallback((id: string) => restoreRef.current(id), []);
  const onPurge = useCallback((id: string) => purgeRef.current(id), []);

  const todos = listQuery.data?.todos ?? [];
  const trash = listQuery.data?.trash ?? [];
  const groups = groupTodos(todos);
  const queryError = listQuery.error instanceof Error ? formatTodoError(listQuery.error.message) : "";
  const bannerError = actionError || queryError;
  const rowBusy = updateMutation.isPending;
  const trashBusy = restoreMutation.isPending || purgeMutation.isPending || emptyTrashMutation.isPending;
  const hoverable = !layout.compact && Platform.OS === "web";

  useLayoutEffect(() => {
    if (!hoverable) {
      setHoveredId(null);
      return;
    }
    const tracker = trackRowUnderPointer(paneRef.current, ROW_ID_PREFIX, setHoveredId);
    refreshHoveredRow.current = tracker?.refresh ?? null;
    return () => {
      tracker?.dispose();
      refreshHoveredRow.current = null;
    };
  }, [hoverable]);

  useLayoutEffect(() => {
    refreshHoveredRow.current?.();
  }, [listQuery.data, viewTrash, bannerError, editingId, openTrashId]);

  const banner = bannerError !== "" && (
    <View style={{ paddingTop: 12 }}>
      <StatusBanner theme={theme} text={bannerError} />
    </View>
  );

  return (
    <View ref={paneRef} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <TodosLiveSync queryKey={queryKey} />
      <ScrollView
        key={viewTrash ? "trash" : "list"}
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: m.padX, paddingTop: m.padTop, paddingBottom: viewTrash ? 24 : 96, flexGrow: 1 }}
      >
        <View style={{ width: "100%", maxWidth: m.maxWidth, alignSelf: "center", flexGrow: 1 }}>
          {viewTrash ? (
            // Same layout as the Briefings Trash; rows carry their own 12pt inset.
            <View style={{ marginHorizontal: -TRASH_ROW_PAD_X, flexGrow: 1 }}>
              <TrashHeader
                theme={theme}
                backLabel="To-dos"
                count={trash.length}
                busy={emptyTrashMutation.isPending}
                note="Deleted and completed to-dos are permanently removed after 30 days."
                onBack={() => {
                  setOpenTrashId(null);
                  setViewTrash(false);
                }}
                onEmpty={() => emptyTrashMutation.mutate()}
              />
              {bannerError !== "" && (
                <View style={{ paddingVertical: 8, paddingHorizontal: TRASH_ROW_PAD_X }}>
                  <StatusBanner theme={theme} text={bannerError} />
                </View>
              )}
              {listQuery.isPending ? (
                <LoadingState theme={theme} label="Loading Trash…" />
              ) : trash.length === 0 ? (
                <EmptyState theme={theme} icon="Trash2" title="Trash is empty" hint="Deleted and completed to-dos stay here for 30 days." />
              ) : (
                trash.map((item) => (
                  <View key={item.id}>
                    <TrashRow
                      nativeID={ROW_ID_PREFIX + item.id}
                      title={item.title}
                      secondary={trashSecondary(item)}
                      deletedTime={formatBriefingTimeKst(item.trashedAt ?? item.doneAt ?? "")}
                      theme={theme}
                      compact={layout.compact}
                      hoverable={hoverable}
                      hovered={hoverable && item.id === hoveredId}
                      selected={openTrashId === item.id}
                      busy={trashBusy}
                      onOpen={() => setOpenTrashId((current) => current === item.id ? null : item.id)}
                      onRestore={() => onRestore(item.id)}
                      onPurge={() => onPurge(item.id)}
                    />
                    {openTrashId === item.id && (
                      <View style={{ gap: 6, padding: TRASH_ROW_PAD_X }}>
                        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "600" }}>{item.title}</Text>
                        {item.note && <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{item.note}</Text>}
                        {(item.due || item.doneAt) && (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                            {trashSecondary({ ...item, note: null })}
                          </Text>
                        )}
                      </View>
                    )}
                  </View>
                ))
              )}
            </View>
          ) : (
            <>
              <AddRow
                theme={theme}
                compact={layout.compact}
                busy={addMutation.isPending}
                onAdd={(input, reset) => addMutation.mutate({ ...input, reset })}
              />
              <Hairline theme={theme} />

              {banner}

              {listQuery.isPending ? (
                <LoadingState theme={theme} label="Loading to-dos…" />
              ) : groups.length === 0 ? (
                <EmptyState theme={theme} icon="CircleCheck" title="All done" hint="Nothing left on your list." />
              ) : (
                groups.map((group, groupIndex) => (
                  <View key={group.key}>
                    <SectionHeader
                      theme={theme}
                      first={groupIndex === 0}
                      label={group.label}
                      count={group.items.length}
                      color={group.key === "overdue" ? theme.colors.statusDanger : undefined}
                    />
                    {group.items.map((item, index) => (
                      <View key={item.id}>
                        {index > 0 && <Hairline theme={theme} inset={TEXT_INSET} />}
                        <TodoRow
                          item={item}
                          groupKey={group.key}
                          theme={theme}
                          compact={layout.compact}
                          editing={editingId === item.id}
                          hoverable={hoverable}
                          hovered={hoverable && item.id === hoveredId}
                          busy={rowBusy}
                          actions={rowActions}
                        />
                      </View>
                    ))}
                  </View>
                ))
              )}

              {!listQuery.isPending && (
                <View style={{ marginTop: "auto", marginHorizontal: -TRASH_ROW_PAD_X }}>
                  <TrashEntry
                    theme={theme}
                    compact={layout.compact}
                    count={trash.length}
                    spacing={groups.length > 0 ? 16 : 8}
                    onPress={() => {
                      clearUndo();
                      setEditingId(null);
                      setViewTrash(true);
                    }}
                  />
                </View>
              )}
            </>
          )}
        </View>
      </ScrollView>

      {undo && !viewTrash && (
        <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: layout.compact ? 16 : 24, alignItems: "center", paddingHorizontal: m.padX }}>
          <View
            style={{
              ...row,
              gap: 16,
              maxWidth: 480,
              width: "100%",
              paddingLeft: 16,
              paddingRight: 12,
              minHeight: 44,
              borderRadius: 12,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 14 }}>
              {undo.label}
            </Text>
            <TextAction theme={theme} label="Undo" busy={restoreMutation.isPending} onPress={() => restoreMutation.mutate(undo.id)} />
          </View>
        </View>
      )}
    </View>
  );
}
