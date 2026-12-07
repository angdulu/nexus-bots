import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  addDaysKst,
  countUrgentTodos,
  formatDueChip,
  groupTodos,
  isValidDateString,
  kstDateString,
  todoChanges,
  todosRpc,
  weekendDateKst,
  type Todo,
  type TodoGroupKey,
} from "../shared/todos";
import { Button, Label, StatusBanner, row, wrapRow, type Theme } from "./ui";

export type TodosData = {
  todos: Todo[];
  done: Todo[];
  urgentCount: number;
};

export function todosQueryKey(hostId: string) {
  return ["paseo-pets", "todos", hostId] as const;
}

function formatTodoError(code: string | undefined): string {
  switch (code) {
    case "UNSUPPORTED_TODO_VERSION":
      return "지원하지 않는 to-do 파일 버전입니다. 안전을 위해 수정이 차단되었습니다.";
    case "INVALID_TODO_STORE":
      return "to-do 파일 형식이 올바르지 않습니다.";
    case "TODO_LOCK_TIMEOUT":
      return "다른 작업이 to-do 파일을 사용 중입니다. 잠시 후 다시 시도하세요.";
    case "TODO_NOT_FOUND":
      return "해당 할 일을 찾을 수 없습니다.";
    case "INVALID_TODO_INPUT":
      return "제목과 날짜(YYYY-MM-DD) 형식을 확인하세요.";
    default:
      return code || "할 일을 처리하지 못했습니다.";
  }
}

function DueQuickChips({
  theme,
  value,
  onSelect,
}: {
  theme: Theme;
  value: string;
  onSelect(next: string): void;
}) {
  const today = kstDateString();
  const tomorrow = addDaysKst(today, 1);
  const weekend = weekendDateKst();
  const chips: Array<{ label: string; date: string }> = [
    { label: "오늘", date: today },
    { label: "내일", date: tomorrow },
    { label: "이번 주말", date: weekend },
    { label: "없음", date: "" },
  ];
  return (
    <View style={{ ...wrapRow, gap: 6 }}>
      {chips.map((chip) => {
        const active = chip.date === "" ? value.trim() === "" : value.trim() === chip.date;
        return (
          <Pressable
            key={chip.label}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onSelect(chip.date)}
            style={({ pressed }) => ({
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: active ? theme.colors.accent : theme.colors.border,
              backgroundColor: active
                ? theme.colors.accent
                : pressed
                  ? theme.colors.surface2
                  : theme.colors.surface0,
            })}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: active ? "600" : "500",
                color: active ? theme.colors.accentForeground : theme.colors.foreground,
              }}
            >
              {chip.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function TodoRow({
  item,
  groupKey,
  theme,
  compact,
  expanded,
  editing,
  busy,
  onDone,
  onToggleExpand,
  onStartEdit,
  onCancelEdit,
  onSaveEdit,
}: {
  item: Todo;
  groupKey: TodoGroupKey;
  theme: Theme;
  compact: boolean;
  expanded: boolean;
  editing: boolean;
  busy: boolean;
  onDone(): void;
  onToggleExpand(): void;
  onStartEdit(): void;
  onCancelEdit(): void;
  onSaveEdit(patch: { title: string; due: string | null; note: string | null }): void;
}) {
  const [editTitle, setEditTitle] = useState(item.title);
  const [editDue, setEditDue] = useState(item.due ?? "");
  const [editNote, setEditNote] = useState(item.note ?? "");
  const [editError, setEditError] = useState("");

  useEffect(() => {
    if (editing) {
      setEditTitle(item.title);
      setEditDue(item.due ?? "");
      setEditNote(item.note ?? "");
      setEditError("");
    }
  }, [editing, item.id, item.title, item.due, item.note]);

  function handleSave() {
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) {
      setEditError("제목을 입력하세요.");
      return;
    }
    const cleanDue = editDue.trim();
    if (cleanDue && !isValidDateString(cleanDue)) {
      setEditError("날짜는 YYYY-MM-DD 형식이어야 합니다.");
      return;
    }
    setEditError("");
    onSaveEdit({
      title: cleanTitle,
      due: cleanDue || null,
      note: editNote.trim() || null,
    });
  }

  const overdue = groupKey === "overdue";
  const isToday = groupKey === "today";
  const padX = compact ? 12 : 14;
  const padY = compact ? 10 : 12;
  const dueColor = overdue
    ? theme.colors.statusDanger
    : isToday
      ? theme.colors.accent
      : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: expanded || editing ? theme.colors.accent : theme.colors.border,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 10,
          paddingLeft: padX,
          paddingRight: padX,
          paddingVertical: padY,
        }}
      >
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: false }}
          accessibilityLabel={`${item.title} 완료`}
          disabled={busy}
          hitSlop={8}
          onPress={onDone}
          style={({ pressed }) => ({
            width: 22,
            height: 22,
            borderRadius: 6,
            borderWidth: 2,
            borderColor: overdue ? theme.colors.statusDanger : theme.colors.foregroundMuted,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            alignItems: "center",
            justifyContent: "center",
            marginTop: 1,
          })}
        />

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={item.title}
          onPress={onToggleExpand}
          onLongPress={onStartEdit}
          style={({ pressed }) => ({
            flex: 1,
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            borderRadius: 8,
            opacity: pressed ? 0.8 : 1,
          })}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text
              numberOfLines={expanded ? undefined : 2}
              style={{
                color: theme.colors.foreground,
                fontSize: 15,
                lineHeight: 21,
                fontWeight: "500",
              }}
            >
              {item.title}
            </Text>
            {!expanded && item.note ? (
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}
              >
                {item.note}
              </Text>
            ) : null}
          </View>

          {item.due ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                backgroundColor: theme.colors.surface2,
                flexShrink: 0,
              }}
            >
              <Text style={{ color: dueColor, fontSize: 12, fontWeight: "600" }}>
                {formatDueChip(item.due)}
              </Text>
            </View>
          ) : null}
        </Pressable>
      </View>

      {(expanded || editing) && (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingHorizontal: padX,
            paddingVertical: padY,
            gap: 10,
          }}
        >
          {editing ? (
            <>
              <TextInput
                value={editTitle}
                onChangeText={setEditTitle}
                placeholder="제목"
                placeholderTextColor={theme.colors.foregroundMuted}
                maxLength={100}
                style={{
                  minHeight: 38,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 14,
                }}
              />
              <DueQuickChips theme={theme} value={editDue} onSelect={setEditDue} />
              <TextInput
                value={editDue}
                onChangeText={setEditDue}
                placeholder="YYYY-MM-DD (비우면 마감 미정)"
                placeholderTextColor={theme.colors.foregroundMuted}
                maxLength={10}
                style={{
                  minHeight: 36,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 13,
                }}
              />
              <TextInput
                value={editNote}
                onChangeText={setEditNote}
                placeholder="메모 (선택)"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                maxLength={1000}
                style={{
                  minHeight: 64,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 13,
                  textAlignVertical: "top",
                }}
              />
              {editError !== "" && <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{editError}</Label>}
              <View style={{ ...wrapRow, justifyContent: "flex-end" }}>
                <Button theme={theme} label="취소" onPress={onCancelEdit} disabled={busy} />
                <Button theme={theme} label="저장" primary busy={busy} onPress={handleSave} />
              </View>
            </>
          ) : (
            <>
              {item.note ? (
                <Text style={{ color: theme.colors.foreground, fontSize: 13, lineHeight: 20 }}>
                  {item.note}
                </Text>
              ) : (
                <Label theme={theme} muted size="caption">메모 없음</Label>
              )}
              <View style={{ ...row, justifyContent: "space-between", flexWrap: "wrap" }}>
                <Label theme={theme} muted size="caption">
                  {item.due ? `마감: ${item.due}` : "마감 미정"}
                </Label>
                <Button theme={theme} label="수정" icon="Pencil" onPress={onStartEdit} />
              </View>
            </>
          )}
        </View>
      )}
    </View>
  );
}

export function TodosScreen({ theme, host, layout }: PluginScreenProps) {
  const call = useRpc(todosRpc);
  const queryClient = useQueryClient();
  const queryKey = todosQueryKey(host.id);

  const [newTitle, setNewTitle] = useState("");
  const [newDue, setNewDue] = useState("");
  const [newNote, setNewNote] = useState("");
  const [showNoteInput, setShowNoteInput] = useState(false);
  const [formError, setFormError] = useState("");

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const [actionError, setActionError] = useState("");
  const [undoBanner, setUndoBanner] = useState<{ id: string; title: string } | null>(null);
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
      return {
        todos,
        done: res.done ?? [],
        urgentCount: res.urgentCount ?? countUrgentTodos(todos),
      };
    },
  });

  useSubscription(todoChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey });
  });

  const addMutation = useMutation({
    mutationFn: async (input: { title: string; due: string | null; note: string | null }) => {
      const res = await call({ op: "add", title: input.title, due: input.due, note: input.note });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onSuccess: () => {
      setNewTitle("");
      setNewDue("");
      setNewNote("");
      setShowNoteInput(false);
      setFormError("");
      setActionError("");
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setActionError(formatTodoError(err instanceof Error ? err.message : undefined));
    },
  });

  const doneMutation = useMutation({
    mutationFn: async (item: Todo) => {
      const res = await call({ op: "done", id: item.id });
      if (res.error) throw new Error(res.error);
      return { res, item };
    },
    onMutate: (item) => {
      setActionError("");
      if (expandedId === item.id) setExpandedId(null);
      if (editingId === item.id) setEditingId(null);
      queryClient.setQueryData<TodosData>(queryKey, (current) => {
        if (!current) return current;
        const todos = current.todos.filter((entry) => entry.id !== item.id);
        const completed: Todo = { ...item, doneAt: new Date().toISOString() };
        return {
          todos,
          done: [completed, ...current.done],
          urgentCount: countUrgentTodos(todos),
        };
      });
    },
    onSuccess: ({ item }) => {
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
      setUndoBanner({ id: item.id, title: item.title });
      undoTimerRef.current = setTimeout(() => {
        setUndoBanner(null);
        undoTimerRef.current = null;
      }, 6000);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setActionError(formatTodoError(err instanceof Error ? err.message : undefined));
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const undoMutation = useMutation({
    mutationFn: async (id: string) => {
      const res = await call({ op: "undo", id });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onSuccess: () => {
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setUndoBanner(null);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setActionError(formatTodoError(err instanceof Error ? err.message : undefined));
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  const updateMutation = useMutation({
    mutationFn: async (input: { id: string; title: string; due: string | null; note: string | null }) => {
      const res = await call({ op: "update", id: input.id, title: input.title, due: input.due, note: input.note });
      if (res.error) throw new Error(res.error);
      return res;
    },
    onSuccess: () => {
      setEditingId(null);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (err) => {
      setActionError(formatTodoError(err instanceof Error ? err.message : undefined));
    },
  });

  function handleAdd() {
    const cleanTitle = newTitle.trim();
    if (!cleanTitle) {
      setFormError("할 일 제목을 입력하세요.");
      return;
    }
    const cleanDue = newDue.trim();
    if (cleanDue && !isValidDateString(cleanDue)) {
      setFormError("날짜는 YYYY-MM-DD 형식이어야 합니다.");
      return;
    }
    setFormError("");
    addMutation.mutate({
      title: cleanTitle,
      due: cleanDue || null,
      note: newNote.trim() || null,
    });
  }

  const todos = listQuery.data?.todos ?? [];
  const done = listQuery.data?.done ?? [];
  const groups = groupTodos(todos);
  const queryError = listQuery.error instanceof Error ? formatTodoError(listQuery.error.message) : "";
  const bannerError = actionError || queryError;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: layout.compact ? 12 : 24,
          paddingVertical: layout.compact ? 12 : 20,
          flexGrow: 1,
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: layout.compact ? undefined : 780,
            alignSelf: "center",
            gap: 14,
          }}
        >
          {/* Compact add bar */}
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: theme.colors.border,
              padding: layout.compact ? 12 : 14,
              gap: 10,
            }}
          >
            <View style={{ ...row, gap: 8 }}>
              <TextInput
                value={newTitle}
                onChangeText={(text) => {
                  setNewTitle(text);
                  if (formError) setFormError("");
                }}
                placeholder="할 일 추가…"
                placeholderTextColor={theme.colors.foregroundMuted}
                maxLength={100}
                returnKeyType="done"
                onSubmitEditing={handleAdd}
                style={{
                  flex: 1,
                  minHeight: 38,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 14,
                }}
              />
              <Button
                theme={theme}
                label="추가"
                icon="Plus"
                primary
                busy={addMutation.isPending}
                disabled={!newTitle.trim()}
                onPress={handleAdd}
              />
            </View>

            <View style={{ ...wrapRow, justifyContent: "space-between", gap: 8 }}>
              <DueQuickChips
                theme={theme}
                value={newDue}
                onSelect={(next) => {
                  setNewDue(next);
                  if (formError) setFormError("");
                }}
              />
              <View style={{ ...row, gap: 6 }}>
                <TextInput
                  value={newDue}
                  onChangeText={(text) => {
                    setNewDue(text);
                    if (formError) setFormError("");
                  }}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  maxLength={10}
                  style={{
                    width: 112,
                    minHeight: 32,
                    paddingHorizontal: 8,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    color: theme.colors.foreground,
                    fontSize: 12,
                  }}
                />
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setShowNoteInput((v) => !v)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                  })}
                >
                  <Label theme={theme} muted size="caption">
                    {showNoteInput ? "메모 닫기" : "+ 메모"}
                  </Label>
                </Pressable>
              </View>
            </View>

            {showNoteInput && (
              <TextInput
                value={newNote}
                onChangeText={setNewNote}
                placeholder="메모 (선택)"
                placeholderTextColor={theme.colors.foregroundMuted}
                multiline
                maxLength={1000}
                style={{
                  minHeight: 56,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  color: theme.colors.foreground,
                  fontSize: 13,
                  textAlignVertical: "top",
                }}
              />
            )}

            {formError !== "" && (
              <Label theme={theme} size="caption" color={theme.colors.statusDanger}>{formError}</Label>
            )}
          </View>

          {bannerError !== "" && <StatusBanner theme={theme} text={bannerError} />}

          {/* Brief undo banner */}
          {undoBanner && (
            <View
              style={{
                ...row,
                justifyContent: "space-between",
                backgroundColor: theme.colors.surface1,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                paddingHorizontal: 12,
                paddingVertical: 8,
              }}
            >
              <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>
                완료됨: {undoBanner.title}
              </Text>
              <Button
                theme={theme}
                label="되돌리기"
                busy={undoMutation.isPending}
                onPress={() => undoMutation.mutate(undoBanner.id)}
              />
            </View>
          )}

          {/* Grouped open to-dos */}
          {listQuery.isPending ? (
            <View style={{ ...row, justifyContent: "center", paddingVertical: 32 }}>
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
              <Label theme={theme} muted>할 일 불러오는 중…</Label>
            </View>
          ) : groups.length === 0 ? (
            <View
              style={{
                backgroundColor: theme.colors.surface1,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: theme.colors.border,
                paddingHorizontal: 20,
                paddingVertical: 28,
                alignItems: "center",
                gap: 8,
              }}
            >
              <Icon name="ListChecks" size={24} color={theme.colors.foregroundMuted} />
              <Label theme={theme} strong>남은 할 일이 없습니다</Label>
              <Label theme={theme} muted size="caption">
                위 입력창에서 새 할 일을 추가할 수 있습니다.
              </Label>
            </View>
          ) : (
            <View style={{ gap: 16 }}>
              {groups.map((group) => {
                const headingColor = group.key === "overdue"
                  ? theme.colors.statusDanger
                  : group.key === "today"
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted;
                return (
                  <View key={group.key} style={{ gap: 8 }}>
                    <View style={{ ...row, paddingHorizontal: 4 }}>
                      <Text style={{ color: headingColor, fontSize: 13, fontWeight: "700" }}>
                        {group.label}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {group.items.length}
                      </Text>
                    </View>
                    <View style={{ gap: 6 }}>
                      {group.items.map((item) => (
                        <TodoRow
                          key={item.id}
                          item={item}
                          groupKey={group.key}
                          theme={theme}
                          compact={layout.compact}
                          expanded={expandedId === item.id}
                          editing={editingId === item.id}
                          busy={doneMutation.isPending || updateMutation.isPending}
                          onDone={() => doneMutation.mutate(item)}
                          onToggleExpand={() => {
                            if (editingId === item.id) return;
                            setExpandedId((curr) => (curr === item.id ? null : item.id));
                          }}
                          onStartEdit={() => {
                            setExpandedId(item.id);
                            setEditingId(item.id);
                          }}
                          onCancelEdit={() => setEditingId(null)}
                          onSaveEdit={(patch) => updateMutation.mutate({ id: item.id, ...patch })}
                        />
                      ))}
                    </View>
                  </View>
                );
              })}
            </View>
          )}

          {/* Collapsible recently done section */}
          {done.length > 0 && (
            <View style={{ gap: 8, paddingTop: 4 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: showDone }}
                onPress={() => setShowDone((v) => !v)}
                style={({ pressed }) => ({
                  ...row,
                  justifyContent: "space-between",
                  paddingHorizontal: 6,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                })}
              >
                <Label theme={theme} muted size="caption">
                  최근 완료 ({done.length})
                </Label>
                <Icon
                  name={showDone ? "ChevronUp" : "ChevronDown"}
                  size={15}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>

              {showDone && (
                <View style={{ gap: 6 }}>
                  {done.map((item) => (
                    <View
                      key={item.id}
                      style={{
                        ...row,
                        justifyContent: "space-between",
                        backgroundColor: theme.colors.surface1,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        paddingHorizontal: layout.compact ? 12 : 14,
                        paddingVertical: 10,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: theme.colors.foregroundMuted,
                            fontSize: 14,
                            textDecorationLine: "line-through",
                          }}
                        >
                          {item.title}
                        </Text>
                        {item.due ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                            {formatDueChip(item.due)}
                          </Text>
                        ) : null}
                      </View>
                      <Button
                        theme={theme}
                        label="복구"
                        busy={undoMutation.isPending}
                        onPress={() => undoMutation.mutate(item.id)}
                      />
                    </View>
                  ))}
                </View>
              )}
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
