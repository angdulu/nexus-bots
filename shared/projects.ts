import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { chatIdSchema } from "./bots.ts";

export const PROJECT_NAME_MAX = 120;
export const PROJECT_DESCRIPTION_MAX = 2_000;

const botId = z.string().regex(/^[0-9a-f-]{36}$/);
// Bighelp's PaseoProjectsStore uses Swift UUID strings (uppercase); stored and returned lowercased.
export const projectIdSchema = z.string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)
  .transform((value) => value.toLowerCase());
const projectName = z.string().max(400);
const projectDescription = z.string().max(PROJECT_DESCRIPTION_MAX);
const projectIcon = z.string().trim().min(1).max(80);
const projectColor = z.string().trim().min(1).max(40);

/**
 * The conversation a project assignment points at, in Bighelp's format: `paseo:<botId>` for a bot's
 * canonical chat (stable across rollovers) and `paseo:chat:<botId>:<chatId>` for a personal chat.
 */
export function projectConversationId(botId: string, chatId?: string | null): string {
  return chatId ? `paseo:chat:${botId.toLowerCase()}:${chatId.toLowerCase()}` : `paseo:${botId.toLowerCase()}`;
}

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  icon: z.string().nullable(),
  color: z.string().nullable(),
  isArchived: z.boolean(),
  // Milliseconds since 1970 (Swift: Date(timeIntervalSince1970: ms / 1000)).
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable(),
});
export type Project = z.infer<typeof projectSchema>;

export const projectAssignmentSchema = z.object({
  conversationId: z.string(),
  projectId: z.string(),
  botId: z.string(),
  // null for the bot's canonical chat.
  chatId: z.string().nullable(),
  assignedAt: z.number(),
});
export type ProjectAssignment = z.infer<typeof projectAssignmentSchema>;

// Optimistic check for moves and removals: the chat's current project (null = none) must match.
const expectedProjectId = projectIdSchema.nullable().optional();

export const projectsRpc = defineRpc({
  name: "projects",
  input: z.discriminatedUnion("op", [
    z.object({ op: z.literal("list"), includeArchived: z.boolean().optional() }),
    z.object({
      op: z.literal("create"),
      // A client-chosen ID makes retries and a later import idempotent.
      projectId: projectIdSchema.optional(),
      name: projectName,
      description: projectDescription.optional(),
      icon: projectIcon.nullable().optional(),
      color: projectColor.nullable().optional(),
      // Import only: keeps the original creation time.
      createdAt: z.number().int().positive().optional(),
    }),
    z.object({
      op: z.literal("update"),
      projectId: projectIdSchema,
      name: projectName.optional(),
      description: projectDescription.optional(),
      icon: projectIcon.nullable().optional(),
      color: projectColor.nullable().optional(),
    }),
    z.object({ op: z.literal("archive"), projectId: projectIdSchema }),
    z.object({ op: z.literal("restore"), projectId: projectIdSchema }),
    // Removes the project and its assignments only; chats are never touched.
    z.object({ op: z.literal("delete"), projectId: projectIdSchema }),
    // Assigns, or moves from another project. Omit chatId for the bot's canonical chat.
    z.object({
      op: z.literal("assignChat"),
      projectId: projectIdSchema,
      botId,
      chatId: chatIdSchema.optional(),
      expectedProjectId,
    }),
    z.object({ op: z.literal("removeChat"), botId, chatId: chatIdSchema.optional(), expectedProjectId }),
  ]),
  output: z.object({
    projects: z.array(projectSchema).optional(),
    assignments: z.array(projectAssignmentSchema).optional(),
    project: projectSchema.optional(),
    assignment: projectAssignmentSchema.optional(),
    // assignChat/removeChat: the project the chat was in before (null = none).
    previousProjectId: z.string().nullable().optional(),
    // create: false when the project ID already existed (nothing changed).
    created: z.boolean().optional(),
    // delete: how many chat assignments were dropped with the project.
    removedAssignments: z.number().int().optional(),
    error: z.string().optional(),
  }),
});
export type ProjectsInput = z.infer<typeof projectsRpc.input>;
