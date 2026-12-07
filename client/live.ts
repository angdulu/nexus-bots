import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useSubscription } from "@getpaseo/plugin/client";
import type { PluginSubscriptionContract } from "@getpaseo/plugin";
import type { ZodType } from "zod";

// Duplicate change events (sidebar + screen both subscribed) must not cancel an in-flight refetch.
export const NO_CANCEL = { cancelRefetch: false } as const;

/**
 * Invalidates `queryKey` on each change event. When the stream (re)connects, events sent while it
 * was down are lost, so it also catches up once, but only if the cached data is older than
 * `catchUpMs` (set it to null to rely on staleTime instead).
 * Call it from a component that renders nothing: subscription state changes then never re-render UI.
 */
export function useLiveInvalidate<Input extends ZodType, Event extends ZodType>(
  contract: PluginSubscriptionContract<Input, Event>,
  queryKey: readonly unknown[],
  catchUpMs: number | null = 5_000,
) {
  const queryClient = useQueryClient();
  const state = useSubscription(contract, {} as never, () => {
    void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
  });
  const live = state.status === "live";
  const keyString = JSON.stringify(queryKey);
  useEffect(() => {
    if (!live || catchUpMs === null) return;
    const updatedAt = queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;
    if (updatedAt && Date.now() - updatedAt > catchUpMs) {
      void queryClient.invalidateQueries({ queryKey }, NO_CANCEL);
    }
  }, [live, keyString]);
}
