import type { PaseoAgentConfig, PaseoProviderActions } from "@getpaseo/client";
import type { PetAgentConfig, PetAgentOptions } from "../shared/pets.ts";

export type ProviderCatalog = Pick<PaseoProviderActions, "listAvailable" | "listModels" | "listModes">;

export async function resolvePetConfig(
  providers: ProviderCatalog,
  cwd: string,
  saved: PetAgentConfig,
): Promise<PaseoAgentConfig> {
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
  if (saved.modeId) {
    const modesResult = await providers.listModes(saved.provider, { cwd });
    if (modesResult.error || !modesResult.modes?.some((mode) => mode.id === saved.modeId)) {
      throw new Error("PET_MODE_UNAVAILABLE");
    }
  }
  return {
    provider: `${saved.provider}/${model.id}`,
    ...(saved.thinkingOptionId ? { thinkingOptionId: saved.thinkingOptionId } : {}),
    ...(saved.modeId ? { modeId: saved.modeId } : {}),
  };
}

export async function selectDefaultConfig(providers: ProviderCatalog, cwd: string): Promise<PaseoAgentConfig> {
  const catalog = await providers.listAvailable();
  if (!catalog.error) {
    for (const { provider, available } of catalog.providers) {
      if (!available) continue;
      const { models, error } = await providers.listModels(provider, { cwd });
      if (error) continue;
      const selectable = models?.filter((item) => item.isSelectable !== false) ?? [];
      const model = selectable.find((item) => item.isDefault) ?? selectable[0];
      if (model) return { provider: `${provider}/${model.id}` };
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
    models: (models.models ?? []).filter((item) => item.isSelectable !== false),
    modes: modes.modes ?? [],
  };
}
