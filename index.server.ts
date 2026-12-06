import { mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listPetAgentOptions, resolvePetConfig, selectDefaultConfig, type ProviderCatalog } from "./server/agent-config.ts";
import { createPetStore } from "./server/store.ts";
import { PET_HOST_KEY, PET_ID_KEY, petChanges, petRpc, type Pet } from "./shared/pets.ts";

type Paseo = Parameters<Parameters<PluginServerContext["handle"]>[1]>[1]["paseo"];

const readableErrors = new Set([
  "PET_NOT_FOUND",
  "INVALID_WORKING_DIRECTORY",
  "PET_AGENT_UNAVAILABLE",
  "PET_PROVIDER_UNAVAILABLE",
  "PET_MODEL_UNAVAILABLE",
  "PET_THINKING_UNAVAILABLE",
  "PET_MODE_UNAVAILABLE",
]);

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

export async function validateWorkingDirectory(raw: string, dataRoot: string): Promise<string> {
  if (!raw || raw.includes("\0")) throw new Error("INVALID_WORKING_DIRECTORY");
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

export function createPetService(dataPath: Promise<string>) {
  const storeReady = dataPath.then((path) => createPetStore(path));
  const listeners = new Set<() => Promise<void>>();
  let selfServerId: Promise<string> | undefined;

  function notify() {
    for (const listener of listeners) void listener().catch(() => undefined);
  }

  function currentHostId(paseo: Paseo): Promise<string> {
    return selfServerId ??= paseo.hosts.list().then((dir) => dir.self.serverId)
      .catch((error) => { selfServerId = undefined; throw error; });
  }

  function errorCode(error: unknown): string {
    const code = error instanceof Error ? error.message : "";
    if (readableErrors.has(code)) return code;
    console.error("Paseo Pets:", error instanceof Error ? error.message : error);
    return "OPERATION_FAILED";
  }

  async function ensurePetWorkspace(paseo: Paseo, pet: Pet) {
    if (pet.workspaceId) {
      const ref = paseo.workspaces.ref(pet.workspaceId);
      const snap = await ref.refresh().catch(() => null);
      if (snap && !snap.archivingAt && snap.background &&
          snap.metadata?.[PET_ID_KEY] === pet.id &&
          snap.workspaceDirectory === pet.workingDirectory) {
        return ref;
      }
    }
    return paseo.workspaces.create({
      source: { kind: "directory", path: pet.workingDirectory },
      title: pet.name,
      background: true,
      metadata: { [PET_ID_KEY]: pet.id },
    });
  }

  async function openPet(paseo: Paseo, id: string) {
    const store = await storeReady;
    const pet = await store.get(id);
    const cwd = await validateWorkingDirectory(pet.workingDirectory, await dataPath);
    const hostId = await currentHostId(paseo);

    if (pet.agentId && pet.workspaceId) {
      const existing = paseo.agents.ref(pet.agentId);
      const snap = (await existing.refresh().catch(() => null))?.agent;
      if (snap && !snap.archivedAt &&
          snap.workspaceId === pet.workspaceId &&
          snap.cwd === cwd &&
          snap.metadata?.[PET_ID_KEY] === pet.id) {
        const ws = await paseo.workspaces.ref(pet.workspaceId).refresh().catch(() => null);
        if (ws && !ws.archivingAt && ws.background && ws.metadata?.[PET_ID_KEY] === pet.id) {
          return {
            agent: { kind: "agent" as const, id: existing.id, hostId, key: JSON.stringify([hostId, existing.id]) },
            pet,
          };
        }
      }
    }

    const config = pet.agentConfig
      ? await resolvePetConfig(paseo.providers as ProviderCatalog, cwd, pet.agentConfig)
      : await selectDefaultConfig(paseo.providers as ProviderCatalog, cwd);
    const workspace = await ensurePetWorkspace(paseo, { ...pet, workingDirectory: cwd });
    const handle = await workspace.agents.create({
      config,
      title: pet.name,
      metadata: { [PET_ID_KEY]: pet.id, [PET_HOST_KEY]: hostId },
    });
    const updated = await store.bind(pet.id, { workspaceId: workspace.id, agentId: handle.id });
    notify();
    return {
      agent: { kind: "agent" as const, id: handle.id, hostId, key: JSON.stringify([hostId, handle.id]) },
      pet: updated,
    };
  }

  async function deletePet(paseo: Paseo, id: string) {
    const store = await storeReady;
    const pet = await store.get(id);
    if (pet.agentId) {
      const agent = paseo.agents.ref(pet.agentId);
      const snap = (await agent.refresh().catch(() => null))?.agent;
      if (snap && !snap.archivedAt && snap.metadata?.[PET_ID_KEY] === pet.id) {
        await agent.archive().catch(() => undefined);
      }
    }
    if (pet.workspaceId) {
      const ws = paseo.workspaces.ref(pet.workspaceId);
      const snap = await ws.refresh().catch(() => null);
      if (snap && !snap.archivingAt && !snap.pinnedAt && snap.background && snap.metadata?.[PET_ID_KEY] === pet.id) {
        await ws.archive().catch(() => undefined);
      }
    }
    await store.remove(pet.id);
    notify();
    return {};
  }

  async function handleRpc(input: Parameters<Parameters<typeof petRpc.input.parse>[0] extends never ? never : (v: typeof petRpc.input._output) => void>[0], paseo: Paseo) {
    try {
      const store = await storeReady;
      const root = await dataPath;
      switch (input.op) {
        case "list":
          return { pets: await store.list() };
        case "agent-options": {
          const cwd = input.workingDirectory
            ? await validateWorkingDirectory(input.workingDirectory, root)
            : root;
          return {
            agentOptions: await listPetAgentOptions(paseo.providers as ProviderCatalog, cwd, input.config),
          };
        }
        case "create": {
          const cwd = await validateWorkingDirectory(input.profile.workingDirectory, root);
          if (input.profile.agentConfig) {
            await resolvePetConfig(paseo.providers as ProviderCatalog, cwd, input.profile.agentConfig);
          }
          const pet = await store.create({ ...input.profile, workingDirectory: cwd });
          notify();
          return { pet };
        }
        case "update": {
          const current = await store.get(input.id);
          const cwd = input.profile.workingDirectory !== undefined
            ? await validateWorkingDirectory(input.profile.workingDirectory, root)
            : current.workingDirectory;
          if (input.profile.agentConfig) {
            await resolvePetConfig(paseo.providers as ProviderCatalog, cwd, input.profile.agentConfig);
          }
          const pet = await store.update(input.id, {
            ...input.profile,
            ...(input.profile.workingDirectory !== undefined ? { workingDirectory: cwd } : {}),
          });
          notify();
          return { pet };
        }
        case "delete":
          return await deletePet(paseo, input.id);
        case "open":
          return await openPet(paseo, input.id);
      }
    } catch (error) {
      return { error: errorCode(error) };
    }
  }

  return {
    handleRpc,
    subscribe(listener: () => Promise<void>) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      listeners.clear();
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const root = join(home, "plugin-data", "paseo-pets");
  const dataPath = mkdir(root, { recursive: true, mode: 0o700 }).then(() => realpath(root));
  const service = createPetService(dataPath);

  server.handle(petRpc, (input, { paseo }) => service.handleRpc(input, paseo));
  server.handle(petChanges, (_, { push, signal }) => {
    const unsubscribe = service.subscribe(() => push({ changed: true }));
    signal.addEventListener("abort", unsubscribe, { once: true });
  });

  return () => {
    service.dispose();
  };
}
