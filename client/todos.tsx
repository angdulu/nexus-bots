import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import {
  addDaysKst,
  countUrgentTodos,
  formatDueLabel,
  groupTodos,
  isValidDateString,
  kstDateString,
  todoChanges,
  todosRpc,
  weekendDateKst,
  type Todo,
  type TodoGroupKey,
} from "../shared/todos";
import {
  Chip,
  EmptyState,
  Hairline,
  InlineInput,
  Label,
  LoadingState,
  RoundCheckbox,
  SectionHeader,
  StatusBanner,
  TextAction,
  row,
  screenMetrics,
  wrapRow,
  type Theme,
} from "./ui";
import { NO_CANCEL, useLiveInvalidate } from "./live";

export type TodosData = {
  todos: Todo[];
  done: Todo[];
  urgentCount: number;
};

export function todosQueryKey(hostId: string) {
  return ["paseo-pets", "todos", hostId] as const;
}

// Checkbox (20) + gap (12): where row text starts, so separators line up under titles.
const TEXT_INSET = 32;

function formatTodoError(code: string | undefined): string {
  switch (code) {
    case "UNSUPPORTED_TODO_VERSION":
      return "This to-do file uses an unsupported version. Editing is blocked to keep it safe.";
    case "INVALID_TODO_STORE":
      return "The to-do file is not in a valid format.";
    case "TODO_LOCK_TIMEOUT":
      return "The to-do file is busy. Try again in a moment.";
    case "TODO_NOT_FOUND":
      return "That to-do no longer exists.";
    case "INVALID_TODO_INPUT":
      return "Check the title and the date (YYYY-MM-DD).";
    default:
      return code || "Could not update to-dos.";
  }
}

function DuePicker({ theme, value, onChange }: { theme: Theme; value: string; onChange(next: string): void }) {
  const today = kstDateString();
  const presets = [
    { label: "Today", date: today },
    { label: "Tomorrow", date: addDaysKst(today, 1) },
    { label: "Weekend", date: weekendDateKst() },
  ];
  const trimmed = value.trim();
  const custom = trimmed !== "" && !presets.some((preset) => preset.date === trimmed);
  const [picking, setPicking] = useState(custom);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ ...wrapRow, gap: 6 }}>
        {presets.map((preset) => (
          <Chip
            key={preset.label}
            theme={theme}
            label={preset.label}
            active={trimmed === preset.date}
            onPress={() => { setPicking(false); onChange(trimmed === preset.date ? "" : preset.date); }}
          />
        ))}
        <Chip
          theme={theme}
          icon="Calendar"
          label={custom && isValidDateString(trimmed) ? formatDueLabel(trimmed) : "Pick date…"}
          active={custom || picking}
          onPress={() => setPicking((open) => !open)}
        />
      </View>
      {picking && (
        <View style={{ ...row, gap: 8 }}>
          <InlineInput
            theme={theme}
            size={14}
            value={value}
            onChangeText={onChange}
            placeholder="YYYY-MM-DD"
            maxLength={10}
            autoFocus
            keyboardType="numbers-and-punctuation"
            style={{ flex: 1, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}
          />
          {trimmed !== "" && <TextAction theme={theme} label="Clear" color={theme.colors.foregroundMuted} onPress={() => onChange("")} />}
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
  const [noteOpen, setNoteOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState("");
  const expanded = focused || title !== "" || due !== "" || noteOpen;

  function reset() {
    setTitle("");
    setDue("");
    setNote("");
    setNoteOpen(false);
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
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder="Add a to-do"
          maxLength={100}
          returnKeyType="done"
          blurOnSubmit={false}
          onSubmitEditing={submit}
          style={{ flex: 1 }}
        />
        {title.trim() !== "" && <TextAction theme={theme} label="Add" busy={busy} onPress={submit} />}
      </View>
      {expanded && (
        <View style={{ paddingLeft: TEXT_INSET, gap: 10, paddingBottom: 8 }}>
          <DuePicker theme={theme} value={due} onChange={(next) => { setDue(next); if (error) setError(""); }} />
          {noteOpen ? (
            <InlineInput
              theme={theme}
              size={m.secondary}
              value={note}
              onChangeText={setNote}
              placeholder="Note"
              multiline
              maxLength={1000}
              style={{ borderBottomWidth: 1, borderBottomColor: theme.colors.border, textAlignVertical: "top" }}
            />
          ) : (
            <View style={{ flexDirection: "row" }}>
              <TextAction theme={theme} label="+ Note" color={theme.colors.foregroundMuted} onPress={() => setNoteOpen(true)} />
            </View>
          )}
          {error !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
        </View>
      )}
    </View>
  );
}

function TodoEditor({ theme, compact, item, busy, onCancel, onSave }: {
  theme: Theme;
  compact: boolean;
  item: Todo;
  busy: boolean;
  onCancel(): void;
  onSave(patch: { title: string; due: string | null; note: string | null }): void;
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
    <View style={{ flex: 1, gap: 10, paddingVertical: 4 }}>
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
        style={{ fontWeight: "500" }}
      />
      <InlineInput
        theme={theme}
        size={m.secondary}
        value={note}
        onChangeText={setNote}
        placeholder="Note"
        multiline
        maxLength={1000}
        style={{ color: theme.colors.foregroundMuted, textAlignVertical: "top" }}
      />
      <DuePicker theme={theme} value={due} onChange={setDue} />
      {error !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{error}</Label>}
      <View style={{ ...row, justifyContent: "flex-end", gap: 16, paddingBottom: 4 }}>
        <TextAction theme={theme} label="Cancel" color={theme.colors.foregroundMuted} disabled={busy} onPress={onCancel} />
        <TextAction theme={theme} label="Save" busy={busy} onPress={save} />
      </View>
    </View>
  );
}

const TodoRow = memo(function TodoRow({ item, groupKey, theme, compact, editing, busy, onDone, onEdit, onCancelEdit, onSaveEdit }: {
  item: Todo;
  groupKey: TodoGroupKey;
  theme: Theme;
  compact: boolean;
  editing: boolean;
  busy: boolean;
  onDone(item: Todo): void;
  onEdit(id: string): void;
  onCancelEdit(): void;
  onSaveEdit(id: string, patch: { title: string; due: string | null; note: string | null }): void;
}) {
  const m = screenMetrics(compact);
  const overdue = groupKey === "overdue";
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, minHeight: m.rowMinHeight, paddingVertical: 10 }}>
      <View style={{ paddingTop: compact ? 1 : 0 }}>
        <RoundCheckbox theme={theme} checked={false} danger={overdue} disabled={busy} label={`Complete ${item.title}`} onPress={() => onDone(item)} />
      </View>
      {editing ? (
        <TodoEditor
          theme={theme}
          compact={compact}
          item={item}
          busy={busy}
          onCancel={onCancelEdit}
          onSave={(patch) => onSaveEdit(item.id, patch)}
        />
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.title}${item.due ? `, due ${formatDueLabel(item.due)}` : ""}`}
          accessibilityHint="Opens the editor"
          onPress={() => onEdit(item.id)}
          style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "flex-start", gap: 12, opacity: pressed ? 0.6 : 1 })}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: m.title, lineHeight: Math.round(m.title * 1.35) }}>
              {item.title}
            </Text>
            {item.note ? (
              <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: m.secondary }}>
                {item.note}
              </Text>
            ) : null}
          </View>
          {item.due ? (
            <Text style={{ color: overdue ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: m.secondary, paddingTop: 1 }}>
              {formatDueLabel(item.due)}
            </Text>
          ) : null}
        </Pressable>
      )}
    </View>
  );
});

function DoneRow({ item, theme, compact, busy, onRestore }: {
  item: Todo;
  theme: Theme;
  compact: boolean;
  busy: boolean;
  onRestore(): void;
}) {
  const m = screenMetrics(compact);
  return (
    <View style={{ ...row, gap: 12, minHeight: m.rowMinHeight, paddingVertical: 8 }}>
      <RoundCheckbox theme={theme} checked disabled={busy} label={`Restore ${item.title}`} onPress={onRestore} />
      <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: m.title, textDecorationLine: "line-through" }}>
        {item.title}
      </Text>
      {item.due ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: m.secondary }}>{formatDueLabel(item.due)}</Text> : null}
    </View>
  );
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
  const [showDone, setShowDone] = useState(false);
  const [actionError, setActionError] = useState("");
  const [undo, setUndo] = useState<{ id: string; title: string } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
  }, []);

  const listQuery = useQuery<TodosData>({
    queryKey,
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      const todos = res.todos ?? [];
      return { todos, done: res.done ?? [], urgentCount: res.urgentCount ?? countUrgentTodos(todos) };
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

  const doneMutation = useMutation({
    mutationFn: async (item: Todo) => {
      const res = await call({ op: "done", id: item.id });
      if (res.error) throw new Error(res.error);
      return item;
    },
    onMutate: (item) => {
      setActionError("");
      setEditingId((current) => (current === item.id ? null : current));
      queryClient.setQueryData<TodosData>(queryKey, (current) => {
        if (!current) return current;
        const todos = current.todos.filter((entry) => entry.id !== item.id);
        return { todos, done: [{ ...item, doneAt: new Date().toISOString() }, ...current.done], urgentCount: countUrgentTodos(todos) };
      });
    },
    onSuccess: (item) => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndo({ id: item.id, title: item.title });
      undoTimerRef.current = setTimeout(() => { setUndo(null); undoTimerRef.current = null; }, 5000);
      refresh();
    },
    onError: (err) => { fail(err); refresh(); },
  });

  const undoMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "undo", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onSuccess: () => {
      if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
      setUndo(null);
      setActionError("");
      refresh();
    },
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
  const mutationsRef = useRef({ done: doneMutation.mutate, update: updateMutation.mutate });
  mutationsRef.current = { done: doneMutation.mutate, update: updateMutation.mutate };
  const onDone = useCallback((item: Todo) => mutationsRef.current.done(item), []);
  const onEdit = useCallback((id: string) => setEditingId(id), []);
  const onCancelEdit = useCallback(() => setEditingId(null), []);
  const onSaveEdit = useCallback(
    (id: string, patch: { title: string; due: string | null; note: string | null }) => mutationsRef.current.update({ id, ...patch }),
    [],
  );

  const todos = listQuery.data?.todos ?? [];
  const done = listQuery.data?.done ?? [];
  const groups = groupTodos(todos);
  const queryError = listQuery.error instanceof Error ? formatTodoError(listQuery.error.message) : "";
  const bannerError = actionError || queryError;
  const rowBusy = doneMutation.isPending || updateMutation.isPending;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <TodosLiveSync queryKey={queryKey} />
      <ScrollView
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: m.padX, paddingTop: m.padTop, paddingBottom: 96, flexGrow: 1 }}
      >
        <View style={{ width: "100%", maxWidth: m.maxWidth, alignSelf: "center" }}>
          <AddRow
            theme={theme}
            compact={layout.compact}
            busy={addMutation.isPending}
            onAdd={(input, reset) => addMutation.mutate({ ...input, reset })}
          />
          <Hairline theme={theme} />

          {bannerError !== "" && (
            <View style={{ paddingTop: 12 }}>
              <StatusBanner theme={theme} text={bannerError} />
            </View>
          )}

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
                      busy={rowBusy}
                      onDone={onDone}
                      onEdit={onEdit}
                      onCancelEdit={onCancelEdit}
                      onSaveEdit={onSaveEdit}
                    />
                  </View>
                ))}
              </View>
            ))
          )}

          {done.length > 0 && (
            <View style={{ paddingTop: 12 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: showDone }}
                onPress={() => setShowDone((open) => !open)}
                style={({ pressed }) => ({ ...row, gap: 6, paddingVertical: 8, opacity: pressed ? 0.6 : 1 })}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, fontWeight: "600" }}>Completed</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{done.length}</Text>
                <Icon name={showDone ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              {showDone && done.map((item, index) => (
                <View key={item.id}>
                  {index > 0 && <Hairline theme={theme} inset={TEXT_INSET} />}
                  <DoneRow
                    item={item}
                    theme={theme}
                    compact={layout.compact}
                    busy={undoMutation.isPending}
                    onRestore={() => undoMutation.mutate(item.id)}
                  />
                </View>
              ))}
            </View>
          )}
        </View>
      </ScrollView>

      {undo && (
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
              Completed “{undo.title}”
            </Text>
            <TextAction theme={theme} label="Undo" busy={undoMutation.isPending} onPress={() => undoMutation.mutate(undo.id)} />
          </View>
        </View>
      )}
    </View>
  );
}
