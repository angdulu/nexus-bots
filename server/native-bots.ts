import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_ID_LABEL_KEY,
  DEFAULT_BOT_CWD,
  BOT_HOST_METADATA_KEY,
  BOT_ID_METADATA_KEY,
  CHAT_ID_LABEL_KEY,
  CHAT_ID_METADATA_KEY,
  type BotAgentConfig,
} from "../shared/bots.ts";
import { resolveBotConfig, selectDefaultConfig, type ProviderCatalog, type ResolvedBotConfig } from "./agent-config.ts";
import type { StoredBot } from "./store.ts";

export type PaseoClient = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];
export type NativeWorkspaceMode = "background-per-bot" | "shared-visible";

/**
 * Single switch for native bot workspace placement:
 * - "background-per-bot": one hidden (`background: true`) local workspace per native bot (default).
 * - "shared-visible": one shared non-background "Bots" workspace for all native bots (mobile fallback
 *   if iOS/Android hides agents inside background workspaces).
 */
export const NATIVE_WORKSPACE_MODE: NativeWorkspaceMode = "background-per-bot";
export const SHARED_BOTS_WORKSPACE_TITLE = "Bots";
export const SHARED_BOTS_WORKSPACE_MARKER = "shared";

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && rel !== sep);
}

export async function validateWorkingDirectory(raw: string, dataRoot: string): Promise<string> {
  if (!raw || typeof raw !== "string") throw new Error("INVALID_WORKING_DIRECTORY");
  const expanded = expandHome(raw);
  if (!isAbsolute(expanded)) throw new Error("INVALID_WORKING_DIRECTORY");
  let real: string;
  try {
    real = await realpath(resolve(expanded));
    const info = await stat(real);
    if (!info.isDirectory()) throw new Error("INVALID_WORKING_DIRECTORY");
  } catch {
    throw new Error("INVALID_WORKING_DIRECTORY");
  }
  if (isInside(dataRoot, real)) throw new Error("INVALID_WORKING_DIRECTORY");
  return real;
}

export function buildNativeWorkspaceMetadata(
  botId: string,
  workspaceMode: NativeWorkspaceMode = NATIVE_WORKSPACE_MODE,
): Record<string, string> {
  return {
    [BOT_ID_METADATA_KEY]: workspaceMode === "shared-visible" ? SHARED_BOTS_WORKSPACE_MARKER : botId,
  };
}

export function buildNativeAgentMetadata(botId: string, hostId: string): Record<string, string> {
  return {
    [BOT_ID_METADATA_KEY]: botId,
    [BOT_HOST_METADATA_KEY]: hostId,
  };
}

export function buildNativeAgentLabels(bot: Pick<StoredBot, "id" | "slug" | "name">): Record<string, string> {
  return {
    source: "paseo-bots",
    bot: bot.slug,
    channel: bot.name,
    [BOT_ID_LABEL_KEY]: bot.id,
  };
}

type AgentConfigSource = {
  provider?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  currentModeId?: string | null;
};

export function extractAgentConfigFromSnapshot(snap: AgentConfigSource | null | undefined): BotAgentConfig | null {
  if (!snap || typeof snap.provider !== "string" || !snap.provider.trim()) return null;
  const rawProvider = snap.provider.trim();
  const slash = rawProvider.indexOf("/");
  const provider = slash > 0 ? rawProvider.slice(0, slash) : rawProvider;
  const modelFromProvider = slash > 0 ? rawProvider.slice(slash + 1).trim() : "";
  const model = (typeof snap.model === "string" && snap.model.trim()) ? snap.model.trim() : modelFromProvider;
  const config: BotAgentConfig = { provider };
  if (model) config.model = model;
  if (typeof snap.thinkingOptionId === "string" && snap.thinkingOptionId.trim()) {
    config.thinkingOptionId = snap.thinkingOptionId.trim();
  }
  if (typeof snap.currentModeId === "string" && snap.currentModeId.trim()) {
    config.modeId = snap.currentModeId.trim();
  }
  return config;
}

type AgentIdentity = {
  metadata?: Record<string, unknown> | null;
  labels?: Record<string, string> | null;
};

/** The personal chat ID an agent was created for, or null for canonical and other agents. */
export function readChatId(snap: AgentIdentity | null | undefined): string | null {
  const meta = snap?.metadata?.[CHAT_ID_METADATA_KEY];
  if (typeof meta === "string" && meta.trim()) return meta.trim();
  const label = snap?.labels?.[CHAT_ID_LABEL_KEY];
  return typeof label === "string" && label.trim() ? label.trim() : null;
}

export function isChatAgent(snap: AgentIdentity | null | undefined): boolean {
  return readChatId(snap) !== null;
}

/** Reads future group markers without loading or mutating the future group store on rollback. */
export function isGroupAgent(snap: AgentIdentity | null | undefined): boolean {
  return [
    snap?.metadata?.["nexus-bots.group-id"],
    snap?.labels?.["nexus-bots.group-id"],
    snap?.metadata?.["nexus-bots.group-member-id"],
  ].some((value) => typeof value === "string" && Boolean(value.trim()));
}

export function isSecondaryAgent(snap: AgentIdentity | null | undefined): boolean {
  return isChatAgent(snap) || isGroupAgent(snap);
}

export function isOwnedNativeAgent(snap: AgentIdentity | null | undefined, bot: Pick<StoredBot, "id">): boolean {
  if (!snap) return false;
  return snap.metadata?.[BOT_ID_METADATA_KEY] === bot.id || snap.labels?.[BOT_ID_LABEL_KEY] === bot.id;
}

function workspaceMatchesMode(
  snap: { archivingAt?: string | null; background?: boolean; metadata?: Record<string, unknown> | null; workspaceDirectory?: string | null },
  botId: string,
  cwd: string,
  workspaceMode: NativeWorkspaceMode,
): boolean {
  if (snap.archivingAt) return false;
  if (snap.workspaceDirectory !== cwd) return false;
  if (workspaceMode === "shared-visible") {
    return !snap.background && snap.metadata?.[BOT_ID_METADATA_KEY] === SHARED_BOTS_WORKSPACE_MARKER;
  }
  return Boolean(snap.background) && snap.metadata?.[BOT_ID_METADATA_KEY] === botId;
}

export async function ensureNativeWorkspace(
  paseo: PaseoClient,
  bot: Pick<StoredBot, "id" | "name" | "workspaceId">,
  cwd: string,
  workspaceMode: NativeWorkspaceMode = NATIVE_WORKSPACE_MODE,
) {
  if (bot.workspaceId) {
    const ref = paseo.workspaces.ref(bot.workspaceId);
    const snap = await ref.refresh().catch(() => null);
    if (snap && workspaceMatchesMode(snap, bot.id, cwd, workspaceMode)) {
      return ref;
    }
  }

  if (workspaceMode === "shared-visible") {
    let cursor: string | undefined;
    do {
      const page = await paseo.workspaces.list({ includeBackground: false, page: { limit: 100, cursor } });
      for (const ws of page.entries) {
        if (workspaceMatchesMode(ws, bot.id, cwd, workspaceMode)) {
          return paseo.workspaces.ref(ws.id);
        }
      }
      cursor = page.pageInfo?.nextCursor ?? undefined;
    } while (cursor);

    return paseo.workspaces.create({
      source: { kind: "directory", path: cwd },
      title: SHARED_BOTS_WORKSPACE_TITLE,
      background: false,
      metadata: buildNativeWorkspaceMetadata(bot.id, workspaceMode),
    });
  }

  return paseo.workspaces.create({
    source: { kind: "directory", path: cwd },
    title: bot.name,
    background: true,
    metadata: buildNativeWorkspaceMetadata(bot.id, workspaceMode),
  });
}

export async function resolveNativeAgentConfig(
  paseo: PaseoClient,
  bot: Pick<StoredBot, "agentConfig">,
  cwd: string,
  inheritedConfig?: BotAgentConfig | null,
): Promise<ResolvedBotConfig> {
  const providers = paseo.providers as ProviderCatalog;
  const useSaved = bot.agentConfig?.useForRollover === true;
  const primary = useSaved ? bot.agentConfig : inheritedConfig;
  const fallback = useSaved ? inheritedConfig : bot.agentConfig;
  if (primary) {
    try {
      return await resolveBotConfig(providers, cwd, primary);
    } catch (error) {
      // A previously selected model may have left the provider's catalog.
      if (useSaved && !fallback) throw error;
    }
  }
  return fallback
    ? resolveBotConfig(providers, cwd, fallback)
    : selectDefaultConfig(providers, cwd);
}

export async function createNativeBotAgent(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    hostId: string;
    dataRoot: string;
    agentId?: string;
    inheritedConfig?: BotAgentConfig | null;
    workspaceMode?: NativeWorkspaceMode;
    /** Creates an additional personal chat agent instead of the canonical bot agent. */
    chat?: { chatId: string; title: string };
  },
): Promise<{
  workspaceId: string;
  agentId: string;
}> {
  const workspaceMode = options.workspaceMode ?? NATIVE_WORKSPACE_MODE;
  const cwd = await validateWorkingDirectory(bot.cwd || DEFAULT_BOT_CWD, options.dataRoot);
  const config = await resolveNativeAgentConfig(paseo, bot, cwd, options.inheritedConfig);
  const workspace = await ensureNativeWorkspace(paseo, bot, cwd, workspaceMode);
  const handle = await workspace.agents.create({
    ...(options.agentId ? { agentId: options.agentId } : {}),
    config,
    title: options.chat ? `${bot.name} · ${options.chat.title}` : bot.name,
    metadata: {
      ...buildNativeAgentMetadata(bot.id, options.hostId),
      ...(options.chat ? { [CHAT_ID_METADATA_KEY]: options.chat.chatId } : {}),
    },
    labels: {
      ...buildNativeAgentLabels(bot),
      ...(options.chat ? { [CHAT_ID_LABEL_KEY]: options.chat.chatId } : {}),
    },
  });
  return {
    workspaceId: workspace.id,
    agentId: handle.id,
  };
}

export async function createSpaceRefreshAgent(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    dataRoot: string;
    spaceId: string;
    ticket: string;
    title: string;
    prompt: string;
    metadata: Record<string, string>;
    workspaceMode?: NativeWorkspaceMode;
  },
): Promise<{ workspaceId: string; agentId: string }> {
  const workspaceMode = options.workspaceMode ?? NATIVE_WORKSPACE_MODE;
  const cwd = await validateWorkingDirectory(bot.cwd || DEFAULT_BOT_CWD, options.dataRoot);
  const config = await resolveNativeAgentConfig(paseo, bot, cwd);
  const workspace = await ensureNativeWorkspace(paseo, bot, cwd, workspaceMode);
  const handle = await workspace.agents.create({
    config,
    title: options.title,
    prompt: options.prompt,
    idempotencyKey: options.ticket,
    clientMessageId: options.ticket,
    background: true,
    autoArchive: true,
    metadata: {
      [BOT_ID_METADATA_KEY]: bot.id,
      ...options.metadata,
    },
    labels: {
      source: "paseo-bots",
      bot: bot.slug,
      [BOT_ID_LABEL_KEY]: bot.id,
      "nexus-job": "space-refresh",
      ...(options.spaceId ? { "nexus-space-id": options.spaceId } : {}),
    },
  });
  return { workspaceId: workspace.id, agentId: handle.id };
}

export async function archiveNativeBotAgent(
  paseo: PaseoClient,
  bot: Pick<StoredBot, "id">,
  agentId: string,
  snapshot?: Awaited<ReturnType<ReturnType<PaseoClient["agents"]["ref"]>["refresh"]>>,
): Promise<string | null> {
  if (!agentId) return null;
  const ref = paseo.agents.ref(agentId);
  const snap = (snapshot ?? await ref.refresh().catch(() => null))?.agent;
  if (!snap || snap.archivedAt || isGroupAgent(snap) || !isOwnedNativeAgent(snap, bot)) return null;
  await ref.archive();
  return ref.id;
}

export async function openOrCreateNativeAgent(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    hostId: string;
    dataRoot: string;
    restoreSession: (agent: ReturnType<PaseoClient["agents"]["ref"]>) => Promise<void>;
    workspaceMode?: NativeWorkspaceMode;
  },
): Promise<{
  workspaceId: string;
  agentId: string;
  created: boolean;
}> {
  const workspaceMode = options.workspaceMode ?? NATIVE_WORKSPACE_MODE;

  if (bot.agentId && bot.workspaceId) {
    const existing = paseo.agents.ref(bot.agentId);
    const [cwd, agentRes, ws] = await Promise.all([
      validateWorkingDirectory(bot.cwd || DEFAULT_BOT_CWD, options.dataRoot),
      existing.refresh().catch(() => null),
      paseo.workspaces.ref(bot.workspaceId).refresh().catch(() => null),
    ]);
    const snap = agentRes?.agent;
    if (
      snap &&
      snap.workspaceId === bot.workspaceId &&
      snap.cwd === cwd &&
      isOwnedNativeAgent(snap, bot) &&
      !isSecondaryAgent(snap) &&
      ws &&
      workspaceMatchesMode(ws, bot.id, cwd, workspaceMode)
    ) {
      if (snap.archivedAt) await options.restoreSession(existing);
      return { workspaceId: bot.workspaceId, agentId: existing.id, created: false };
    }
  }

  const created = await createNativeBotAgent(paseo, bot, {
    hostId: options.hostId,
    dataRoot: options.dataRoot,
    workspaceMode,
  });
  return {
    workspaceId: created.workspaceId,
    agentId: created.agentId,
    created: true,
  };
}

export async function archiveNativeBotResources(
  paseo: PaseoClient,
  bot: StoredBot,
  workspaceMode: NativeWorkspaceMode = NATIVE_WORKSPACE_MODE,
): Promise<void> {
  if (bot.agentId) {
    await archiveNativeBotAgent(paseo, bot, bot.agentId).catch(() => undefined);
  }
  if (workspaceMode === "background-per-bot" && bot.workspaceId) {
    const ws = paseo.workspaces.ref(bot.workspaceId);
    const snap = await ws.refresh().catch(() => null);
    if (snap && !snap.archivingAt && !snap.pinnedAt && snap.background && snap.metadata?.[BOT_ID_METADATA_KEY] === bot.id) {
      await ws.archive().catch(() => undefined);
    }
  }
}
