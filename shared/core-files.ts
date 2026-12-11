import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const coreFileKind = z.enum(["memory", "agents"]);

export const coreFilesRpc = defineRpc({
  name: "core-files",
  input: z.strictObject({ id: z.string().regex(/^[0-9a-f-]{36}$/), kind: coreFileKind.optional() }),
  output: z.object({
    files: z.array(z.object({ kind: coreFileKind, exists: z.boolean() })).optional(),
    file: z.object({ text: z.string(), truncated: z.boolean() }).nullable().optional(),
    error: z.string().optional(),
  }),
});
