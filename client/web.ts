import { Platform } from "react-native";

type ContextMenuEvent = { preventDefault?: () => void; stopPropagation?: () => void };

/**
 * Right-click support for a View on web/desktop (react-native-web forwards `onContextMenu`).
 * Native gets no props; long-press covers phones.
 */
export function contextMenuProps(onOpen: () => void): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onContextMenu: (event: ContextMenuEvent) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      onOpen();
    },
  };
}
