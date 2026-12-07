import type { PetAgentConfig, PetAgentOptions } from "../shared/pets.ts";

export type ResolvedPetConfig = {
  provider: string;
  thinkingOptionId?: string;
  modeId?: string;
};

// Full-access defaults matching discord-bots/src/paseo-frontend.js:20-24.
export const DEFAULT_FULL_ACCESS_MODE: Readonly<Record<string, string>> = {
  claude: "bypassPermissions",
  antigravity: "full-access",
  codex: "full-access",
};

type ModelEntry = {
  id: string;
  label: string;
  isDefault?: boolean;
  isSelectable?: boolean;
  aliases?: readonly string[];
  thinkingOptions?: readonly { id: string; label: string; description?: string }[];
};

type ModeEntry = {
  id: string;
  label: string;
  description?: string;
};

export type ProviderCatalog = {
  listAvailable(): Promise<{ providers: readonly { provider: string; available: boolean }[]; error?: string | null }>;
  listModels(provider: string, options?: { cwd?: string }): Promise<{ models?: readonly ModelEntry[]; error?: string | null }>;
  listModes(provider: string, options?: { cwd?: string }): Promise<{ modes?: readonly ModeEntry[]; error?: string | null }>;
};

async function pickDefaultModeId(providers: ProviderCatalog, provider: string, cwd: string): Promise<string | undefined> {
  const preferred = DEFAULT_FULL_ACCESS_MODE[provider];
  if (!preferred) return undefined;
  try {
    const result = await providers.listModes(provider, { cwd });
    if (!result.error && result.modes?.some((mode) => mode.id === preferred)) {
      return preferred;
    }
  } catch { /* fall back to provider default */ }
  return undefined;
}

export async function resolvePetConfig(
  providers: ProviderCatalog,
  cwd: string,
  saved: PetAgentConfig,
): Promise<ResolvedPetConfig> {
  const catalog = await providers.listAvailable();
  if (catalog.error) throw new Error("PET_AGENT_UNAVAILABLE");
  if (!catalog.providers.some((item) => item.available && item.provider === saved.provider)) {
    throw new Error("PET_PROVIDER_UNAVAILABLE");
  }
  const { models, error } = await providers.listModels(saved.provider, { cwd });
  if (error) throw new Error("PET_MODEL_UNAVAILABLE");
  const selectable = models?.filter((item) => item.isSelectable !== false) ?? [];
  const model = saved.model
    ? selectable.find((item) => item.id === saved.model || item.aliases?.includes(saved.model!))
    : selectable.find((item) => item.isDefault) ?? selectable[0];
  if (!model) throw new Error("PET_MODEL_UNAVAILABLE");
  if (saved.thinkingOptionId && !model.thinkingOptions?.some((item) => item.id === saved.thinkingOptionId)) {
    throw new Error("PET_THINKING_UNAVAILABLE");
  }
  let modeId = saved.modeId;
  if (modeId) {
    const modesResult = await providers.listModes(saved.provider, { cwd });
    if (modesResult.error || !modesResult.modes?.some((mode) => mode.id === modeId)) {
      throw new Error("PET_MODE_UNAVAILABLE");
    }
  } else {
    modeId = await pickDefaultModeId(providers, saved.provider, cwd);
  }
  return {
    provider: `${saved.provider}/${model.id}`,
    ...(saved.thinkingOptionId ? { thinkingOptionId: saved.thinkingOptionId } : {}),
    ...(modeId ? { modeId } : {}),
  };
}

export async function selectDefaultConfig(providers: ProviderCatalog, cwd: string): Promise<ResolvedPetConfig> {
  const catalog = await providers.listAvailable();
  if (!catalog.error) {
    for (const { provider, available } of catalog.providers) {
      if (!available) continue;
      const { models, error } = await providers.listModels(provider, { cwd });
      if (error) continue;
      const selectable = models?.filter((item) => item.isSelectable !== false) ?? [];
      const model = selectable.find((item) => item.isDefault) ?? selectable[0];
      if (model) {
        const modeId = await pickDefaultModeId(providers, provider, cwd);
        return {
          provider: `${provider}/${model.id}`,
          ...(modeId ? { modeId } : {}),
        };
      }
    }
  }
  throw new Error("PET_AGENT_UNAVAILABLE");
}

export async function listPetAgentOptions(
  providers: ProviderCatalog,
  cwd: string,
  draft?: PetAgentConfig,
): Promise<PetAgentOptions> {
  if (!draft) {
    const result = await providers.listAvailable();
    if (result.error) throw new Error("PET_AGENT_UNAVAILABLE");
    return { providers: result.providers.filter((item) => item.available).map((item) => item.provider) };
  }
  const [models, modes] = await Promise.all([
    providers.listModels(draft.provider, { cwd }),
    providers.listModes(draft.provider, { cwd }),
  ]);
  if (models.error || modes.error) throw new Error("PET_AGENT_UNAVAILABLE");
  return {
    models: (models.models ?? [])
      .filter((item) => item.isSelectable !== false)
      .map(({ id, label, isDefault, thinkingOptions }) => ({
        id,
        label,
        ...(isDefault !== undefined ? { isDefault } : {}),
        ...(thinkingOptions ? { thinkingOptions: [...thinkingOptions] } : {}),
      })),
    modes: [...(modes.modes ?? [])],
  };
}
