import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  PROJECT_NAME_MAX,
  projectConversationId,
  type Project,
  type ProjectAssignment,
} from "../shared/projects.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

export const PROJECTS_FILE = "projects.json";

const projectRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(""),
  icon: z.string().nullable().default(null),
  color: z.string().nullable().default(null),
  isArchived: z.boolean().default(false),
  createdAt: z.number(),
  updatedAt: z.number(),
  archivedAt: z.number().nullable().default(null),
});

const assignmentRecordSchema = z.object({
  projectId: z.string().min(1),
  botId: z.string().min(1),
  chatId: z.string().nullable(),
  assignedAt: z.number(),
});

const projectsFileSchema = z.object({
  version: z.literal(1),
  projects: z.array(projectRecordSchema),
  // Keyed by conversation ID (projectConversationId), so a chat is in at most one project.
  assignments: z.record(z.string(), assignmentRecordSchema),
});
type ProjectsFile = z.infer<typeof projectsFileSchema>;
type AssignmentRecord = z.infer<typeof assignmentRecordSchema>;

/** A project name as stored: whitespace collapsed and trimmed; empty or too long is invalid. */
export function normalizeProjectName(raw: string): string {
  const name = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!name || name.length > PROJECT_NAME_MAX) throw new Error("PROJECT_INVALID");
  return name;
}

function toAssignment(conversationId: string, record: AssignmentRecord): ProjectAssignment {
  return { conversationId, ...record };
}

export type ProjectCreate = {
  projectId?: string;
  name: string;
  description?: string;
  icon?: string | null;
  color?: string | null;
  createdAt?: number;
};
export type ProjectPatch = { name?: string; description?: string; icon?: string | null; color?: string | null };

/**
 * Server-side projects: a flat list (no folders) and at most one project per conversation.
 * Nothing here ever deletes or archives a chat; deleting a project drops only its assignments.
 */
export function createProjectStore(dataPath: Promise<string>, now: () => number) {
  const serialized = createSerialQueue();
  let cache: ProjectsFile | undefined;

  async function load(): Promise<ProjectsFile> {
    if (cache) return cache;
    try {
      cache = projectsFileSchema.parse(JSON.parse(await readFile(join(await dataPath, PROJECTS_FILE), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      cache = { version: 1, projects: [], assignments: {} };
    }
    return cache;
  }

  async function save(next: ProjectsFile): Promise<void> {
    await writeJsonAtomic(join(await dataPath, PROJECTS_FILE), next);
    cache = next;
  }

  function find(file: ProjectsFile, projectId: string): Project {
    const project = file.projects.find((item) => item.id === projectId);
    if (!project) throw new Error("PROJECT_NOT_FOUND");
    return project;
  }

  async function patchProject(projectId: string, change: (project: Project) => Project | null) {
    const file = await load();
    const current = find(file, projectId);
    const next = change(current);
    if (!next) return { ...current };
    await save({ ...file, projects: file.projects.map((item) => item.id === projectId ? next : item) });
    return { ...next };
  }

  return {
    list: (includeArchived = false) => serialized(async () => {
      const file = await load();
      const projects = file.projects.filter((project) => includeArchived || !project.isArchived);
      const ids = new Set(projects.map((project) => project.id));
      const assignments = Object.entries(file.assignments)
        .filter(([, record]) => ids.has(record.projectId))
        .map(([conversationId, record]) => toAssignment(conversationId, record));
      return { projects: projects.map((project) => ({ ...project })), assignments };
    }),

    get: (projectId: string) => serialized(async () => ({ ...find(await load(), projectId) })),

    /** Idempotent by ID: an existing project is returned unchanged with created false. */
    create: (input: ProjectCreate) => serialized(async () => {
      const file = await load();
      const id = (input.projectId ?? randomUUID()).toLowerCase();
      const existing = file.projects.find((project) => project.id === id);
      if (existing) return { project: { ...existing }, created: false };
      const at = now();
      const project: Project = {
        id,
        name: normalizeProjectName(input.name),
        description: (input.description ?? "").trim(),
        icon: input.icon ?? null,
        color: input.color ?? null,
        isArchived: false,
        createdAt: input.createdAt ?? at,
        updatedAt: at,
        archivedAt: null,
      };
      await save({ ...file, projects: [...file.projects, project] });
      return { project: { ...project }, created: true };
    }),

    update: (projectId: string, patch: ProjectPatch) => serialized(() => patchProject(projectId, (project) => {
      const next: Project = {
        ...project,
        ...(patch.name !== undefined ? { name: normalizeProjectName(patch.name) } : {}),
        ...(patch.description !== undefined ? { description: patch.description.trim() } : {}),
        ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
        ...(patch.color !== undefined ? { color: patch.color } : {}),
      };
      const same = next.name === project.name && next.description === project.description &&
        next.icon === project.icon && next.color === project.color;
      return same ? null : { ...next, updatedAt: now() };
    })),

    /** Archiving keeps the project's assignments, so restoring brings its chats back with it. */
    setArchived: (projectId: string, archived: boolean) => serialized(() => patchProject(projectId, (project) => {
      if (project.isArchived === archived) return null;
      const at = now();
      return { ...project, isArchived: archived, archivedAt: archived ? at : null, updatedAt: at };
    })),

    remove: (projectId: string) => serialized(async () => {
      const file = await load();
      find(file, projectId);
      const kept = Object.entries(file.assignments).filter(([, record]) => record.projectId !== projectId);
      const removedAssignments = Object.keys(file.assignments).length - kept.length;
      await save({
        ...file,
        projects: file.projects.filter((project) => project.id !== projectId),
        assignments: Object.fromEntries(kept),
      });
      return { removedAssignments };
    }),

    /** Assigns a conversation or moves it from its current project. */
    assign: (target: { botId: string; chatId: string | null }, projectId: string, expected?: string | null) =>
      serialized(async () => {
        const file = await load();
        const project = find(file, projectId);
        if (project.isArchived) throw new Error("PROJECT_ARCHIVED");
        const conversationId = projectConversationId(target.botId, target.chatId);
        const current = file.assignments[conversationId];
        const previousProjectId = current?.projectId ?? null;
        if (expected !== undefined && expected !== previousProjectId) throw new Error("PROJECT_ASSIGNMENT_CHANGED");
        if (current && current.projectId === projectId) {
          return { assignment: toAssignment(conversationId, current), previousProjectId };
        }
        const record: AssignmentRecord = { projectId, botId: target.botId, chatId: target.chatId, assignedAt: now() };
        await save({ ...file, assignments: { ...file.assignments, [conversationId]: record } });
        return { assignment: toAssignment(conversationId, record), previousProjectId };
      }),

    unassign: (target: { botId: string; chatId: string | null }, expected?: string | null) => serialized(async () => {
      const file = await load();
      const conversationId = projectConversationId(target.botId, target.chatId);
      const previousProjectId = file.assignments[conversationId]?.projectId ?? null;
      if (expected !== undefined && expected !== previousProjectId) throw new Error("PROJECT_ASSIGNMENT_CHANGED");
      if (previousProjectId === null) return { previousProjectId, changed: false };
      const { [conversationId]: _removed, ...rest } = file.assignments;
      await save({ ...file, assignments: rest });
      return { previousProjectId, changed: true };
    }),

    /** Drops a deleted bot's assignments (its conversations are gone). */
    removeForBot: (botId: string) => serialized(async () => {
      const file = await load();
      const kept = Object.entries(file.assignments).filter(([, record]) => record.botId !== botId);
      const removed = Object.keys(file.assignments).length - kept.length;
      if (removed) await save({ ...file, assignments: Object.fromEntries(kept) });
      return removed;
    }),
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;
