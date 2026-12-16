import type { BotAgentConfig, BotLiveConfigResult } from "../shared/bots.ts";
import { resolveBotConfig, type ProviderCatalog } from "./agent-config.ts";
import { extractAgentConfigFromSnapshot, isOwnedNativeAgent, isSecondaryAgent, type PaseoClient } from "./native-bots.ts";
import { withLocalDaemon, type LocalDaemonClient } from "./rollover-startup.ts";
import type { StoredBot } from "./store.ts";

/** Model and thinking for a live agent; `null` resets a field to the provider default. */
export type LiveConfigPatch = { modelId?: string | null; thinkingOptionId?: string | null };

/**
 * Applies model and thinking to a running agent for its next turn. Rejects when the daemon cannot
 * (`LIVE_CONFIG_UNSUPPORTED`) or when the agent no longer runs `expectedProvider`. Never reloads
 * the session, so history stays and a running turn is not interrupted.
 */
export type LiveConfigApplier = (agentId: string, patch: LiveConfigPatch, expectedProvider: string) => Promise<void>;

/**
 * The scoped plugin SDK (0.20) has no model or thinking setter, so this uses the daemon's own
 * `agent.config.apply` over a short-lived local connection. Model first, then thinking, inside the
 * agent's lifecycle lane; a rejected step leaves earlier steps applied, which the caller verifies.
 */
export function createLocalLiveConfigApplier(home: string): LiveConfigApplier {
  return (agentId, patch, expectedProvider) => withLocalDaemon(home, "nexus-bots-live-config",
    (client) => applyLiveConfigWith(client, agentId, patch, expectedProvider));
}

type LiveConfigClient = Pick<LocalDaemonClient, "getLastServerInfoMessage" | "applyAgentConfig">;

/** Refuses daemons that do not advertise agent.config.apply instead of guessing. */
export async function applyLiveConfigWith(
  client: LiveConfigClient,
  agentId: string,
  patch: LiveConfigPatch,
  expectedProvider: string,
): Promise<void> {
  if (client.getLastServerInfoMessage()?.features?.agentConfigApply !== true) {
    throw new Error("LIVE_CONFIG_UNSUPPORTED");
  }
  await client.applyAgentConfig(agentId, patch, { expectedProvider });
}

type LiveSnapshot = Parameters<typeof extractAgentConfigFromSnapshot>[0] & {
  archivedAt?: string | null;
  metadata?: Record<string, unknown> | null;
  labels?: Record<string, string> | null;
};

function modelOf(provider: string): string {
  const slash = provider.indexOf("/");
  return slash > 0 ? provider.slice(slash + 1) : "";
}

/**
 * Brings the bot's canonical agent to the saved profile's model and thinking for its next turn.
 * Only the canonical agent is touched; personal chats keep their own composer choices. A provider
 * change is never applied live: the profile is saved and new agents use it, and the result says so.
 */
export async function applyProfileToCanonical(
  paseo: PaseoClient,
  bot: StoredBot,
  saved: BotAgentConfig,
  cwd: string,
  apply: LiveConfigApplier | undefined,
): Promise<BotLiveConfigResult> {
  if (!bot.agentId) return { status: "no_agent" };
  const agentId = bot.agentId;
  const ref = paseo.agents.ref(agentId);
  const read = async () => (await ref.refresh().catch(() => null))?.agent as LiveSnapshot | undefined;
  const snap = await read();
  if (!snap || !isOwnedNativeAgent(snap, bot) || isSecondaryAgent(snap)) return { status: "no_agent" };
  if (snap.archivedAt) return { status: "archived", agentId };
  const live = extractAgentConfigFromSnapshot(snap);
  if (!live) return { status: "failed", agentId, error: "AGENT_UNAVAILABLE" };
  if (live.provider !== saved.provider) return { status: "provider_mismatch", agentId };

  const resolved = await resolveBotConfig(paseo.providers as ProviderCatalog, cwd, saved);
  const wantModel = modelOf(resolved.provider);
  const wantThinking = resolved.thinkingOptionId ?? null;
  const patch: LiveConfigPatch = {};
  if (wantModel && live.model !== wantModel) patch.modelId = wantModel;
  if ((live.thinkingOptionId ?? null) !== wantThinking) patch.thinkingOptionId = wantThinking;
  if (!Object.keys(patch).length) return { status: "unchanged", agentId };
  if (!apply) return { status: "unsupported", agentId };

  let failure: string | undefined;
  try {
    await apply(agentId, patch, saved.provider);
  } catch (error) {
    failure = error instanceof Error && error.message === "LIVE_CONFIG_UNSUPPORTED" ? "LIVE_CONFIG_UNSUPPORTED" : "LIVE_CONFIG_REJECTED";
    if (failure === "LIVE_CONFIG_REJECTED") {
      console.error("Bots live config:", error instanceof Error ? error.message : error);
    }
  }
  if (failure === "LIVE_CONFIG_UNSUPPORTED") return { status: "unsupported", agentId };

  // Report what the agent actually runs now, never what was asked for.
  const after = extractAgentConfigFromSnapshot(await read());
  const applied: ("model" | "thinking")[] = [];
  const failed: ("model" | "thinking")[] = [];
  if (patch.modelId !== undefined) (after?.model === wantModel ? applied : failed).push("model");
  if (patch.thinkingOptionId !== undefined) ((after?.thinkingOptionId ?? null) === wantThinking ? applied : failed).push("thinking");
  if (after && after.provider !== saved.provider) return { status: "provider_mismatch", agentId };
  if (!failed.length) return { status: "applied", agentId, applied };
  return {
    status: applied.length ? "partial" : "failed",
    agentId,
    applied,
    failed,
    error: failure ?? "LIVE_CONFIG_NOT_CONFIRMED",
  };
}
