import { Platform } from "react-native";

type DispatchTarget = { dispatchEvent?: (event: unknown) => boolean; firstElementChild?: unknown };
type MouseEventConstructor = new (type: string, init: Record<string, unknown>) => unknown;

/**
 * Makes the kit `SidebarRow` rendered inside `container` the anchor of the next popover (web only).
 *
 * The host anchors a sidebar popover to the last kit `SidebarRow` that saw a press: the row's
 * wrapper claims the anchor in its responder capture check (plugins/sidebar-items/kit.tsx) and
 * `openPopover` takes no anchor of its own. Custom rows never pass through that check, and a
 * right click never does either (react-native-web only starts a responder on a primary-button
 * mousedown). A synthetic primary mousedown/mouseup on the row's wrapper runs that check. No
 * Pressable sits between the wrapper and its parent, so nothing presses.
 */
export function claimPopoverAnchor(container: unknown): boolean {
  if (Platform.OS !== "web") return false;
  const wrapper = (container as DispatchTarget | null)?.firstElementChild as DispatchTarget | undefined;
  const MouseEventCtor = (globalThis as { MouseEvent?: MouseEventConstructor }).MouseEvent;
  if (!wrapper?.dispatchEvent || !MouseEventCtor) return false;
  const init = { bubbles: true, cancelable: true, composed: true, button: 0 };
  wrapper.dispatchEvent(new MouseEventCtor("mousedown", { ...init, buttons: 1 }));
  wrapper.dispatchEvent(new MouseEventCtor("mouseup", { ...init, buttons: 0 }));
  return true;
}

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
