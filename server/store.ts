import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultPetColor, isAvatarId, type Pet, type PetProfileInput, type PetProfileUpdate } from "../shared/pets.ts";

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

export function createPetStore(root: string) {
  const file = join(root, "pets.json");
  const tmpFile = join(root, "pets.json.tmp");
  const serialized = createSerialQueue();

  async function read(): Promise<Pet[]> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as Array<Omit<Pet, "avatar"> & { avatar?: unknown }>;
    if (!Array.isArray(parsed)) return [];
    return parsed.map(({ avatar, ...pet }) => ({
      ...pet,
      portrait: pet.portrait ?? "bean",
      color: pet.color ?? defaultPetColor,
      workspaceId: pet.workspaceId ?? null,
      agentId: pet.agentId ?? null,
      ...(isAvatarId(avatar) ? { avatar } : {}),
    }));
  }

  async function save(pets: Pet[]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(tmpFile, JSON.stringify(pets, null, 2) + "\n", { mode: 0o600 });
    await rename(tmpFile, file);
  }

  function find(pets: Pet[], id: string): Pet {
    const pet = pets.find((item) => item.id === id);
    if (!pet) throw new Error("PET_NOT_FOUND");
    return pet;
  }

  return {
    list: () => serialized(() => read()),

    get: (id: string) => serialized(async () => find(await read(), id)),

    create: (profile: PetProfileInput) => serialized(async () => {
      const pets = await read();
      const pet: Pet = {
        id: randomUUID(),
        name: profile.name.trim(),
        portrait: profile.portrait ?? "bean",
        color: profile.color ?? defaultPetColor,
        ...(profile.avatar ? { avatar: profile.avatar } : {}),
        workingDirectory: profile.workingDirectory,
        ...(profile.agentConfig !== undefined ? { agentConfig: profile.agentConfig } : {}),
        workspaceId: null,
        agentId: null,
      };
      pets.push(pet);
      await save(pets);
      return pet;
    }),

    update: (id: string, profile: PetProfileUpdate) => serialized(async () => {
      const pets = await read();
      const pet = find(pets, id);
      const cwdChanged = profile.workingDirectory !== undefined && profile.workingDirectory !== pet.workingDirectory;
      if (profile.name !== undefined) pet.name = profile.name.trim();
      if (profile.portrait !== undefined) pet.portrait = profile.portrait;
      if (profile.color !== undefined) pet.color = profile.color;
      if (profile.avatar === null) delete pet.avatar;
      else if (profile.avatar !== undefined) pet.avatar = profile.avatar;
      if (profile.workingDirectory !== undefined) pet.workingDirectory = profile.workingDirectory;
      if (profile.agentConfig !== undefined) pet.agentConfig = profile.agentConfig;
      if (cwdChanged) {
        pet.workspaceId = null;
        pet.agentId = null;
      }
      await save(pets);
      return pet;
    }),

    bind: (id: string, binding: { workspaceId: string | null; agentId: string | null }) => serialized(async () => {
      const pets = await read();
      const pet = find(pets, id);
      pet.workspaceId = binding.workspaceId;
      pet.agentId = binding.agentId;
      await save(pets);
      return pet;
    }),

    remove: (id: string) => serialized(async () => {
      const pets = await read();
      const pet = find(pets, id);
      pets.splice(pets.indexOf(pet), 1);
      await save(pets);
      return pet;
    }),
  };
}
