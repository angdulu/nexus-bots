import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAgent, useComposers, useRpc, useSubscription, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { PET_ID_KEY, petChanges, petRpc, type Pet } from "../shared/pets";
import { PetSettings } from "./settings";
import { Label, Portrait, StatusBanner, row, type Theme } from "./ui";

const COLUMN_GAP = 6;
const MIN_TILE_WIDTH = 80;

function PetAvatarWithStatus({ pet, hostId, theme, backdrop }: {
  pet: Pet;
  hostId: string;
  theme: Theme;
  backdrop: string;
}) {
  const agentId = pet.agentId ?? "";
  const state = useAgent({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }, (agent) => ({
    status: agent.status,
    attentionReason: agent.attentionReason,
    requiresAttention: !agent.background && agent.requiresAttention,
  }));
  const running = state?.status === "running" || state?.status === "initializing";
  const badgeColor = state?.attentionReason === "permission"
    ? theme.colors.statusWarning
    : state?.requiresAttention && state.attentionReason === "error"
      ? theme.colors.statusDanger
      : running
        ? theme.colors.accent
        : state?.requiresAttention && state.attentionReason === "finished"
          ? theme.colors.statusSuccess
          : null;

  return (
    <View>
      <Portrait pet={pet} size={30} />
      {badgeColor && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            right: 0,
            bottom: 1,
            width: 9,
            height: 9,
            borderRadius: 5,
            backgroundColor: backdrop,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badgeColor }} />
        </View>
      )}
    </View>
  );
}

function PetTile({ pet, hostId, theme, active, width, touchLayout, onOpen, onSettings }: {
  pet: Pet;
  hostId: string;
  theme: Theme;
  active: boolean;
  width: number | "100%";
  touchLayout: boolean;
  onOpen(): void;
  onSettings(): void;
}) {
  const [hovered, setHovered] = useState(false);
  const bg = active || hovered ? theme.colors.surface1 : "transparent";
  const backdrop = bg === "transparent" ? theme.colors.surface0 : bg;
  return (
    <View
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      style={{ width, borderRadius: 8, backgroundColor: bg }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={pet.name}
        onPress={onOpen}
        style={({ pressed }) => ({
          minHeight: 52,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: active ? theme.colors.border : "transparent",
          paddingHorizontal: 4,
          paddingVertical: 4,
          alignItems: "center",
          justifyContent: "center",
          gap: 2,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <PetAvatarWithStatus pet={pet} hostId={hostId} theme={theme} backdrop={backdrop} />
        <Text
          numberOfLines={1}
          style={{
            alignSelf: "stretch",
            textAlign: "center",
            color: theme.colors.foreground,
            fontSize: 12,
            fontWeight: active ? "600" : "400",
          }}
        >
          {pet.name}
        </Text>
      </Pressable>
      {(touchLayout || hovered) && (
        <View pointerEvents="box-none" style={{ position: "absolute", top: 0, right: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${pet.name} settings`}
            hitSlop={8}
            onPress={onSettings}
            style={({ pressed }) => ({
              width: 24,
              height: 24,
              borderRadius: 6,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Settings2" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      )}
    </View>
  );
}

export function PetsSidebar({ theme, host, layout, openScreen }: PluginSidebarItemProps) {
  const call = useRpc(petRpc);
  const queryClient = useQueryClient();
  const [focusedComposer] = useComposers({ focused: true });
  const activePetId = focusedComposer?.agent.metadata[PET_ID_KEY];
  const [gridWidth, setGridWidth] = useState(0);
  const [modal, setModal] = useState<{ pet?: Pet } | null>(null);
  const [error, setError] = useState("");
  const latestOpen = useRef(0);

  const listQuery = useQuery({
    queryKey: ["paseo-pets", "list", host.id],
    queryFn: async () => {
      const res = await call({ op: "list" });
      if (res.error) throw new Error(res.error);
      return res.pets ?? [];
    },
  });

  useSubscription(petChanges, {}, () => {
    void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
  });

  const pets = listQuery.data ?? [];
  const touchLayout = layout.compact || layout.platform !== "web";
  const columns = Math.max(1, Math.floor((gridWidth + COLUMN_GAP) / (MIN_TILE_WIDTH + COLUMN_GAP)));
  const tileWidth = gridWidth ? Math.floor((gridWidth - (columns - 1) * COLUMN_GAP) / columns) : "100%";

  async function handleOpen(pet: Pet) {
    const seq = ++latestOpen.current;
    setError("");
    try {
      const res = await call({ op: "open", id: pet.id });
      if (seq !== latestOpen.current) return;
      if (res.error || !res.agent) {
        setError(res.error ?? "Could not open pet chat.");
        return;
      }
      openScreen({ screenId: "open-chat", params: { agentId: res.agent.id, serverId: res.agent.hostId } });
      if (res.agent.id !== pet.agentId) {
        void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] });
      }
    } catch (err) {
      if (seq === latestOpen.current) setError(err instanceof Error ? err.message : "Could not open pet chat.");
    }
  }

  return (
    <>
      <View style={{ marginTop: 8, paddingTop: 4, paddingBottom: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
        <View style={{ ...row, justifyContent: "space-between", marginHorizontal: 8, minHeight: 34, paddingLeft: 8, paddingRight: 4, marginBottom: 4 }}>
          <Label theme={theme} muted size="caption">Pets</Label>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Add pet"
            hitSlop={8}
            onPress={() => setModal({})}
            style={({ pressed }) => ({
              width: 28,
              height: 28,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="Plus" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {error !== "" && (
          <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}>
            <StatusBanner theme={theme} text={error} />
          </View>
        )}

        {listQuery.isPending && (
          <View style={{ ...row, paddingHorizontal: 16, minHeight: 32 }}>
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            <Label theme={theme} muted size="caption">Loading…</Label>
          </View>
        )}

        <View
          onLayout={({ nativeEvent }) => setGridWidth(nativeEvent.layout.width)}
          style={{ marginHorizontal: 8, flexDirection: "row", flexWrap: "wrap", columnGap: COLUMN_GAP, rowGap: 4 }}
        >
          {pets.map((pet) => (
            <PetTile
              key={pet.id}
              pet={pet}
              hostId={host.id}
              theme={theme}
              active={activePetId === pet.id}
              width={tileWidth}
              touchLayout={touchLayout}
              onOpen={() => void handleOpen(pet)}
              onSettings={() => setModal({ pet })}
            />
          ))}
        </View>
      </View>

      {modal && (
        <Modal
          open
          title={modal.pet ? modal.pet.name : "Add pet"}
          icon={modal.pet ? <Portrait pet={modal.pet} size={22} /> : undefined}
          onOpenChange={(open) => { if (!open) setModal(null); }}
        >
          <Modal.Content contentContainerStyle={{ paddingHorizontal: layout.compact ? 16 : 24, paddingVertical: 20 }}>
            <PetSettings
              key={modal.pet?.id ?? "new"}
              theme={theme}
              pet={modal.pet}
              onSaved={() => void queryClient.invalidateQueries({ queryKey: ["paseo-pets", "list", host.id] })}
              onClose={() => setModal(null)}
            />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}
