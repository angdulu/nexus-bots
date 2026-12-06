import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultPetColor,
  isAvatarId,
  normalizeChannelName,
  type Pet,
  type PetProfileInput,
  type PetProfileUpdate,
} from "../shared/pets.ts";

export type StoredBot = Omit<Pet, "resolvedAgentId">;

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value);
}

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

  async function read(): Promise<StoredBot[]> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = JSON.parse(raw) as Array<Partial<StoredBot> & { avatar?: unknown; avatarColor?: unknown }>;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry.id !== "string" || typeof entry.name !== "string" || !entry.name.trim()) return [];
      return [{
        id: entry.id,
        name: entry.name.trim(),
        portrait: entry.portrait ?? "bean",
        color: entry.color ?? defaultPetColor,
        ...(isAvatarId(entry.avatar) ? { avatar: entry.avatar } : {}),
        ...(isHexColor(entry.avatarColor) ? { avatarColor: entry.avatarColor } : {}),
        discordChannelName: normalizeChannelName(entry.discordChannelName ?? ""),
      }];
    });
  }

  async function save(bots: StoredBot[]) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(tmpFile, JSON.stringify(bots, null, 2) + "\n", { mode: 0o600 });
    await rename(tmpFile, file);
  }

  function find(bots: StoredBot[], id: string): StoredBot {
    const bot = bots.find((item) => item.id === id);
    if (!bot) throw new Error("BOT_NOT_FOUND");
    return bot;
  }

  return {
    list: () => serialized(() => read()),

    get: (id: string) => serialized(async () => find(await read(), id)),

    create: (profile: PetProfileInput) => serialized(async () => {
      const bots = await read();
      const bot: StoredBot = {
        id: randomUUID(),
        name: profile.name.trim(),
        portrait: profile.portrait ?? "bean",
        color: profile.color ?? defaultPetColor,
        ...(profile.avatar ? { avatar: profile.avatar } : {}),
        ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
        discordChannelName: normalizeChannelName(profile.discordChannelName),
      };
      bots.push(bot);
      await save(bots);
      return bot;
    }),

    update: (id: string, profile: PetProfileUpdate) => serialized(async () => {
      const bots = await read();
      const bot = find(bots, id);
      if (profile.name !== undefined) bot.name = profile.name.trim();
      if (profile.portrait !== undefined) bot.portrait = profile.portrait;
      if (profile.color !== undefined) bot.color = profile.color;
      if (profile.avatar === null) delete bot.avatar;
      else if (profile.avatar !== undefined) bot.avatar = profile.avatar;
      if (profile.avatarColor === null) delete bot.avatarColor;
      else if (profile.avatarColor !== undefined) bot.avatarColor = profile.avatarColor;
      if (profile.discordChannelName !== undefined) {
        bot.discordChannelName = normalizeChannelName(profile.discordChannelName);
      }
      await save(bots);
      return bot;
    }),

    remove: (id: string) => serialized(async () => {
      const bots = await read();
      const bot = find(bots, id);
      bots.splice(bots.indexOf(bot), 1);
      await save(bots);
      return bot;
    }),
  };
}
