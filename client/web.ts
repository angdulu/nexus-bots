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

type ClickListenerTarget = {
  addEventListener?: (type: string, listener: (event: { stopPropagation(): void; preventDefault(): void }) => void, capture: boolean) => void;
  removeEventListener?: (type: string, listener: (event: { stopPropagation(): void; preventDefault(): void }) => void, capture: boolean) => void;
};

/**
 * Swallows clicks inside `node` while `shouldBlock()` is true (web only). react-native-web fires
 * `onPress` from the DOM click that follows a mouseup, even when a drag took the responder away,
 * so a dropped row would also open. Capture phase: the click never reaches React's root listener.
 */
export function blockClicksWhile(node: unknown, shouldBlock: () => boolean): () => void {
  const target = node as ClickListenerTarget | null;
  if (Platform.OS !== "web" || !target?.addEventListener || !target.removeEventListener) return () => {};
  const listener = (event: { stopPropagation(): void; preventDefault(): void }) => {
    if (!shouldBlock()) return;
    event.stopPropagation();
    event.preventDefault();
  };
  target.addEventListener("click", listener, true);
  return () => target.removeEventListener?.("click", listener, true);
}

type DomBody = { style: { userSelect?: string; cursor?: string } };
type DomWindow = {
  addEventListener?: (type: string, listener: (event: unknown) => void, capture?: boolean) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void, capture?: boolean) => void;
};

/** Disables text selection and shows the grabbing cursor across the document while a drag is active (web only). */
export function setDocumentDragLock(active: boolean): () => void {
  const body = (globalThis as { document?: { body?: DomBody } }).document?.body;
  if (Platform.OS !== "web" || !active || !body?.style) return () => {};
  const prevUserSelect = body.style.userSelect ?? "";
  const prevCursor = body.style.cursor ?? "";
  body.style.userSelect = "none";
  body.style.cursor = "grabbing";
  return () => {
    body.style.userSelect = prevUserSelect;
    body.style.cursor = prevCursor;
  };
}

/**
 * Safety net so a drag never gets stuck active on web if window loses focus, Escape is pressed,
 * or a mouseup happens in a way PanResponder misses.
 */
export function listenDragCancel(onEnd: (commit: boolean) => void): () => void {
  const win = (globalThis as { window?: DomWindow }).window;
  if (Platform.OS !== "web" || !win?.addEventListener || !win.removeEventListener) return () => {};
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const onBlur = () => onEnd(false);
  const onPointerCancel = () => onEnd(false);
  const onKeyDown = (event: unknown) => {
    const keyEvent = event as { key?: string; preventDefault?: () => void };
    if (keyEvent?.key !== "Escape") return;
    keyEvent.preventDefault?.();
    onEnd(false);
  };
  const onMouseUp = () => {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      onEnd(true);
    }, 0);
  };
  win.addEventListener("blur", onBlur);
  win.addEventListener("pointercancel", onPointerCancel);
  win.addEventListener("keydown", onKeyDown, true);
  win.addEventListener("mouseup", onMouseUp);
  return () => {
    if (fallbackTimer !== null) clearTimeout(fallbackTimer);
    win.removeEventListener?.("blur", onBlur);
    win.removeEventListener?.("pointercancel", onPointerCancel);
    win.removeEventListener?.("keydown", onKeyDown, true);
    win.removeEventListener?.("mouseup", onMouseUp);
  };
}

/** Reads an element's un-transformed layout height on web if available. */
export function readElementHeight(node: unknown): number | null {
  if (Platform.OS !== "web") return null;
  const height = (node as { offsetHeight?: unknown } | null)?.offsetHeight;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : null;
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

type RowPointerEvent = { clientX: number; clientY: number; pointerType: string };
type RowElement = {
  id: string;
  closest(selector: string): RowElement | null;
};
type RowPointerContainer = {
  ownerDocument: { elementFromPoint(x: number, y: number): RowElement | null };
  contains(element: RowElement): boolean;
  addEventListener(type: string, listener: (event: RowPointerEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: RowPointerEvent) => void, capture?: boolean): void;
};

/** Recheck the row under the last pointer position when a list changes without pointer movement. */
export function trackRowUnderPointer(node: unknown, idPrefix: string, onRow: (id: string | null) => void) {
  const container = node as RowPointerContainer | null;
  if (Platform.OS !== "web" || !container?.ownerDocument) return;

  let position: { x: number; y: number } | null = null;
  const selector = `[id^="${idPrefix}"]`;
  const refresh = () => {
    const hit = position && container.ownerDocument.elementFromPoint(position.x, position.y)?.closest(selector);
    onRow(hit && container.contains(hit) ? hit.id.slice(idPrefix.length) : null);
  };
  const move = (event: RowPointerEvent) => {
    if (event.pointerType === "touch") return;
    position = { x: event.clientX, y: event.clientY };
    refresh();
  };
  const leave = () => {
    position = null;
    refresh();
  };
  const pointerEvents = ["pointerover", "pointermove", "pointerdown"];
  for (const event of pointerEvents) container.addEventListener(event, move, true);
  container.addEventListener("pointerleave", leave);
  container.addEventListener("scroll", refresh, true);
  return {
    refresh,
    dispose() {
      for (const event of pointerEvents) container.removeEventListener(event, move, true);
      container.removeEventListener("pointerleave", leave);
      container.removeEventListener("scroll", refresh, true);
    },
  };
}
