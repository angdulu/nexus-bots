import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const USAGE_HISTORY_MS = 7 * 24 * 60 * 60 * 1000;

export const USAGE_PROVIDERS = ["claude", "codex", "antigravity"] as const;
export const usageSourceSchema = z.enum(USAGE_PROVIDERS);
export const usageStatusSchema = z.enum(["available", "unavailable", "not_fetched", "unknown"]);

const percent = z.number().min(0).max(100);
const pointSchema = z.object({ ts: z.number(), remainingPct: percent });
const windowSchema = z.object({
  label: z.string(),
  remainingPct: percent.nullable(),
  resetsAt: z.string().nullable(),
  fetchedAt: z.number().nullable(),
  status: usageStatusSchema,
  history: z.array(pointSchema),
});
const providerSchema = z.object({
  sourceId: usageSourceSchema,
  status: usageStatusSchema.nullable(),
  windows: z.array(windowSchema),
});

export type UsagePoint = z.infer<typeof pointSchema>;
export type UsageWindow = z.infer<typeof windowSchema>;
export type UsageProvider = z.infer<typeof providerSchema>;

export const usageRpc = defineRpc({
  name: "usage",
  input: z.object({ refresh: z.boolean().optional() }),
  output: z.object({ asOf: z.number(), freshSince: z.number().optional(), providers: z.array(providerSchema) }),
});
