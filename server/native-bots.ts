import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_ID_LABEL_KEY,
  DEFAULT_BOT_CWD,
  PET_HOST_KEY,
  PET_ID_KEY,
  type PetAgentConfig,
} from "../shared/pets.ts";
import { resolvePetConfig, selectDefaultConfig, type ProviderCatalog, type ResolvedPetConfig } from "./agent-config.ts";
import { clearHandoffFile } from "./memory.ts";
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
    [PET_ID_KEY]: workspaceMode === "shared-visible" ? SHARED_BOTS_WORKSPACE_MARKER : botId,
  };
}

export function buildNativeAgentMetadata(botId: string, hostId: string): Record<string, string> {
  return {
    [PET_ID_KEY]: botId,
    [PET_HOST_KEY]: hostId,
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

export function extractAgentConfigFromSnapshot(snap: AgentConfigSource | null | undefined): PetAgentConfig | null {
  if (!snap || typeof snap.provider !== "string" || !snap.provider.trim()) return null;
  const rawProvider = snap.provider.trim();
  const slash = rawProvider.indexOf("/");
  const provider = slash > 0 ? rawProvider.slice(0, slash) : rawProvider;
  const modelFromProvider = slash > 0 ? rawProvider.slice(slash + 1).trim() : "";
  const model = (typeof snap.model === "string" && snap.model.trim()) ? snap.model.trim() : modelFromProvider;
  const config: PetAgentConfig = { provider };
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

export function isOwnedNativeAgent(snap: AgentIdentity | null | undefined, bot: Pick<StoredBot, "id">): boolean {
  if (!snap) return false;
  return snap.metadata?.[PET_ID_KEY] === bot.id || snap.labels?.[BOT_ID_LABEL_KEY] === bot.id;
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
    return !snap.background && snap.metadata?.[PET_ID_KEY] === SHARED_BOTS_WORKSPACE_MARKER;
  }
  return Boolean(snap.background) && snap.metadata?.[PET_ID_KEY] === botId;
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
  inheritedConfig?: PetAgentConfig | null,
): Promise<ResolvedPetConfig> {
  const providers = paseo.providers as ProviderCatalog;
  if (inheritedConfig) {
    try {
      return await resolvePetConfig(providers, cwd, inheritedConfig);
    } catch {
      // Fall back to saved bot config or provider default when inherited config is no longer selectable.
    }
  }
  return bot.agentConfig
    ? resolvePetConfig(providers, cwd, bot.agentConfig)
    : selectDefaultConfig(providers, cwd);
}

export async function createNativeBotAgent(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    hostId: string;
    dataRoot: string;
    agentId?: string;
    inheritedConfig?: PetAgentConfig | null;
    workspaceMode?: NativeWorkspaceMode;
  },
): Promise<{
  workspaceId: string;
  agentId: string;
}> {
  if (bot.mode !== "native") throw new Error("NOT_NATIVE_BOT");
  const workspaceMode = options.workspaceMode ?? NATIVE_WORKSPACE_MODE;
  const cwd = await validateWorkingDirectory(bot.cwd || DEFAULT_BOT_CWD, options.dataRoot);
  const config = await resolveNativeAgentConfig(paseo, bot, cwd, options.inheritedConfig);
  const workspace = await ensureNativeWorkspace(paseo, bot, cwd, workspaceMode);
  const handle = await workspace.agents.create({
    ...(options.agentId ? { agentId: options.agentId } : {}),
    config,
    title: bot.name,
    metadata: buildNativeAgentMetadata(bot.id, options.hostId),
    labels: buildNativeAgentLabels(bot),
  });
  return {
    workspaceId: workspace.id,
    agentId: handle.id,
  };
}

export async function archiveNativeBotAgent(
  paseo: PaseoClient,
  bot: Pick<StoredBot, "id" | "mode">,
  agentId: string,
): Promise<string | null> {
  if (bot.mode !== "native" || !agentId) return null;
  const ref = paseo.agents.ref(agentId);
  const snap = (await ref.refresh().catch(() => null))?.agent;
  if (!snap || snap.archivedAt || !isOwnedNativeAgent(snap, bot)) return null;
  await ref.archive();
  return ref.id;
}

export async function openOrCreateNativeAgent(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    hostId: string;
    dataRoot: string;
    workspaceMode?: NativeWorkspaceMode;
  },
): Promise<{
  workspaceId: string;
  agentId: string;
  created: boolean;
  liveAgentConfig: PetAgentConfig | null;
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
      !snap.archivedAt &&
      snap.workspaceId === bot.workspaceId &&
      snap.cwd === cwd &&
      isOwnedNativeAgent(snap, bot) &&
      ws &&
      workspaceMatchesMode(ws, bot.id, cwd, workspaceMode)
    ) {
      return {
        workspaceId: bot.workspaceId,
        agentId: existing.id,
        created: false,
        liveAgentConfig: extractAgentConfigFromSnapshot(snap),
      };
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
    liveAgentConfig: null,
  };
}

export async function rotateNativeBotSession(
  paseo: PaseoClient,
  bot: StoredBot,
  options: {
    hostId: string;
    dataRoot: string;
    handoffsDir?: string;
    workspaceMode?: NativeWorkspaceMode;
  },
): Promise<{
  workspaceId: string;
  agentId: string;
  archivedAgentId: string | null;
}> {
  if (bot.mode !== "native") throw new Error("NOT_NATIVE_BOT");

  let inheritedConfig: PetAgentConfig | null = null;
  let archivedAgentId: string | null = null;

  if (bot.agentId) {
    const oldRef = paseo.agents.ref(bot.agentId);
    const snap = (await oldRef.refresh().catch(() => null))?.agent;
    if (snap && isOwnedNativeAgent(snap, bot)) {
      inheritedConfig = extractAgentConfigFromSnapshot(snap);
      if (!snap.archivedAt) {
        await oldRef.archive();
        archivedAgentId = oldRef.id;
      }
    }
  }

  await clearHandoffFile(options.handoffsDir, bot.slug);

  const created = await createNativeBotAgent(paseo, bot, {
    hostId: options.hostId,
    dataRoot: options.dataRoot,
    inheritedConfig,
    workspaceMode: options.workspaceMode,
  });

  return {
    workspaceId: created.workspaceId,
    agentId: created.agentId,
    archivedAgentId,
  };
}

export async function archiveNativeBotResources(
  paseo: PaseoClient,
  bot: StoredBot,
  workspaceMode: NativeWorkspaceMode = NATIVE_WORKSPACE_MODE,
): Promise<void> {
  if (bot.mode !== "native") return;
  if (bot.agentId) {
    await archiveNativeBotAgent(paseo, bot, bot.agentId).catch(() => undefined);
  }
  if (workspaceMode === "background-per-bot" && bot.workspaceId) {
    const ws = paseo.workspaces.ref(bot.workspaceId);
    const snap = await ws.refresh().catch(() => null);
    if (snap && !snap.archivingAt && !snap.pinnedAt && snap.background && snap.metadata?.[PET_ID_KEY] === bot.id) {
      await ws.archive().catch(() => undefined);
    }
  }
}
