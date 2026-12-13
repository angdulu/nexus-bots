import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const spaceID = z.string().regex(/^s_[a-f0-9]{32}$/);
export const appID = z.string().regex(/^a_[a-f0-9]{32}$/);
export const size = z.enum(["small", "wide", "tall"]);
export const title = z.string().trim().min(1).max(60);
const position = z.number().min(-1e12).max(1e12);
const key = { agentId: z.uuid(), spaceId: spaceID };
const mutation = { ...key, operationId: z.uuid() };
export const spacesRpc = defineRpc({
  name: "spaces",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list"), agentIds: z.array(z.uuid()).max(64),
      known: z.record(z.string(), z.string().length(64)) }),
    z.object({ op: z.literal("get"), ...key }),
    z.object({ op: z.literal("page_get"), agentId: z.uuid(), appId: appID,
      knownSha256: z.string().length(64).optional() }),
    z.object({ op: z.literal("page_data"), agentId: z.uuid(), appId: appID }),
    z.object({ op: z.literal("add"), ...mutation, draftRevision: z.number().int().positive(),
      executorId: z.uuid().optional(), size: size.optional(), position: position.optional() }),
    z.object({ op: z.literal("update"), ...mutation, changes: z.strictObject({
      executorId: z.uuid().optional(), title: title.optional(), size: size.optional(), position: position.optional(), hidden: z.boolean().optional(),
    }) }),
    z.object({ op: z.literal("delete"), ...mutation }),
    z.object({ op: z.literal("refresh"), ...mutation }),
  ]),
  output: z.record(z.string(), z.unknown()),
});
