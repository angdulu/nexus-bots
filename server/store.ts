import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_BOT_CWD,
  defaultPetColor,
  isAvatarId,
  mergeBotOrder,
  normalizeChannelName,
  portraitChoices,
  slugifyBotName,
  type BotMode,
  type BotRollover,
  type Pet,
  type PetAgentConfig,
  type PetProfileInput,
  type PetProfileUpdate,
} from "../shared/pets.ts";

export type StoredBot = Omit<Pet, "resolvedAgentId" | "liveAgentConfig">;

export type BotLockOptions = {
  staleMs?: number;
  timeoutMs?: number;
  retryMs?: number;
};

export type BotStoreOptions = {
  legacyFile?: string | null;
  lock?: BotLockOptions;
};

const DEFAULT_LOCK_STALE_MS = 30 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 15 * 1000;
const DEFAULT_LOCK_RETRY_MS = 25;
const VALID_PORTRAITS = new Set<string>(portraitChoices);

export function defaultBotsDir(): string {
  return join(homedir(), ".local", "share", "nexus-bots");
}

export function resolveBotsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.NEXUS_BOTS_DIR?.trim();
  return override || defaultBotsDir();
}

function isHexColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value);
}

function isPortrait(value: unknown): value is StoredBot["portrait"] {
  return typeof value === "string" && VALID_PORTRAITS.has(value);
}

function isMode(value: unknown): value is BotMode {
  return value === "discord" || value === "native";
}

function sanitizeAgentConfig(raw: unknown): PetAgentConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.provider !== "string" || !obj.provider.trim()) return null;
  const config: PetAgentConfig = { provider: obj.provider.trim() };
  if (typeof obj.model === "string" && obj.model.trim()) config.model = obj.model.trim();
  if (typeof obj.thinkingOptionId === "string" && obj.thinkingOptionId.trim()) {
    config.thinkingOptionId = obj.thinkingOptionId.trim();
  }
  if (typeof obj.modeId === "string" && obj.modeId.trim()) config.modeId = obj.modeId.trim();
  return config;
}

function sanitizeRollover(raw: unknown): BotRollover {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    return {
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
      lastRolledOverAt: typeof obj.lastRolledOverAt === "string" ? obj.lastRolledOverAt : null,
    };
  }
  return { enabled: true, lastRolledOverAt: null };
}

function allocateUniqueSlug(baseRaw: string, id: string, used: Set<string>): string {
  const base = slugifyBotName(baseRaw, id);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${base}-${id.slice(0, 8)}`;
  used.add(fallback);
  return fallback;
}

function sanitizeMemoryFile(raw: unknown, slug: string): string {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^[a-z0-9][a-z0-9-]*\.md$/.test(trimmed)) return trimmed;
  }
  return `${slug}.md`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function releaseLockFile(lock: string, released: string): Promise<void> {
  try {
    await rename(lock, released);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function withBotLock<T>(file: string, fn: () => Promise<T>, options: BotLockOptions = {}): Promise<T> {
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? DEFAULT_LOCK_RETRY_MS;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const released = `${file}.lock.released`;
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lock, "wx", 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`, "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await releaseLockFile(lock, released).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let recovered = false;
      try {
        const st = await stat(lock);
        if (Date.now() - st.mtimeMs > staleMs) {
          await releaseLockFile(lock, released);
          recovered = true;
        } else {
          const pid = Number((await readFile(lock, "utf8")).trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 0);
            } catch (killErr) {
              if ((killErr as NodeJS.ErrnoException).code === "ESRCH") {
                await releaseLockFile(lock, released);
                recovered = true;
              }
            }
          }
        }
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === "ENOENT") recovered = true;
        else throw statErr;
      }
      if (recovered) continue;
      if (Date.now() >= deadline) throw new Error("BOT_LOCK_TIMEOUT");
      await delay(retryMs);
    }
  }

  try {
    return await fn();
  } finally {
    await releaseLockFile(lock, released).catch(() => undefined);
  }
}

function createSerialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.then(() => undefined, () => undefined);
    return next;
  };
}

function parseStoredEntries(
  parsed: unknown,
  { fromLegacy }: { fromLegacy: boolean },
): StoredBot[] {
  if (!Array.isArray(parsed)) return [];
  const usedSlugs = new Set<string>();
  const bots: StoredBot[] = [];

  for (const rawEntry of parsed) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.name !== "string" || !entry.name.trim()) continue;
    const id = entry.id;
    const name = entry.name.trim();
    const rawSlug = typeof entry.slug === "string" && entry.slug.trim() ? entry.slug.trim() : name;
    const slug = allocateUniqueSlug(rawSlug, id, usedSlugs);
    const mode: BotMode = fromLegacy ? "discord" : (isMode(entry.mode) ? entry.mode : "discord");
    const rawCwd = typeof entry.cwd === "string" && entry.cwd.trim()
      ? entry.cwd.trim()
      : (typeof entry.workingDirectory === "string" && entry.workingDirectory.trim()
        ? entry.workingDirectory.trim()
        : DEFAULT_BOT_CWD);
    const workspaceId = fromLegacy
      ? null
      : (typeof entry.workspaceId === "string" && entry.workspaceId.trim() ? entry.workspaceId.trim() : null);
    const agentId = fromLegacy
      ? null
      : (typeof entry.agentId === "string" && entry.agentId.trim() ? entry.agentId.trim() : null);
    const agentConfig = sanitizeAgentConfig(entry.agentConfig);
    const rolePrompt = typeof entry.rolePrompt === "string" && entry.rolePrompt.trim()
      ? entry.rolePrompt.trim()
      : undefined;

    bots.push({
      id,
      slug,
      name,
      portrait: isPortrait(entry.portrait) ? entry.portrait : "bean",
      color: isHexColor(entry.color) ? entry.color : defaultPetColor,
      ...(isAvatarId(entry.avatar) ? { avatar: entry.avatar } : {}),
      ...(isHexColor(entry.avatarColor) ? { avatarColor: entry.avatarColor } : {}),
      mode,
      discordChannelName: normalizeChannelName(entry.discordChannelName ?? ""),
      cwd: rawCwd,
      workspaceId,
      agentId,
      ...(agentConfig ? { agentConfig } : {}),
      memoryFile: sanitizeMemoryFile(entry.memoryFile, slug),
      ...(rolePrompt ? { rolePrompt } : {}),
      rollover: sanitizeRollover(entry.rollover),
    });
  }

  return bots;
}

/**
 * Lock-free atomic snapshot read of `bots.json` for fast read-only hooks (`agent.open.before`).
 * Safe because writes are atomic `writeFile(tmp) + rename(tmp, bots.json)`.
 */
export async function readBotsSnapshot(botsFile: string): Promise<StoredBot[]> {
  try {
    const raw = await readFile(botsFile, "utf8");
    return parseStoredEntries(JSON.parse(raw), { fromLegacy: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      console.error("Bots snapshot read:", error instanceof Error ? error.message : error);
    }
    return [];
  }
}

async function backupLegacyFile(legacyFile: string): Promise<string | null> {
  const defaultBackup = `${legacyFile}.migrated.bak`;
  let target = defaultBackup;
  try {
    await stat(defaultBackup);
    target = `${legacyFile}.migrated.${Date.now()}.bak`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    await rename(legacyFile, target);
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function createPetStore(root: string, options: BotStoreOptions = {}) {
  const file = join(root, "bots.json");
  const tmpFile = join(root, "bots.json.tmp");
  const memoryDir = join(root, "memory");
  const handoffsDir = join(root, "handoffs");
  const legacyFile = options.legacyFile === undefined ? join(root, "pets.json") : options.legacyFile;
  const serialized = createSerialQueue();

  async function ensureDirs(): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(memoryDir, { recursive: true, mode: 0o700 });
    await mkdir(handoffsDir, { recursive: true, mode: 0o700 });
  }

  async function saveLocked(bots: StoredBot[]): Promise<void> {
    await ensureDirs();
    await writeFile(tmpFile, JSON.stringify(bots, null, 2) + "\n", { mode: 0o600 });
    await rename(tmpFile, file);
  }

  async function readLocked(): Promise<StoredBot[]> {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
      return parseStoredEntries(JSON.parse(raw), { fromLegacy: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (!legacyFile) return [];

    let legacyRaw: string;
    try {
      legacyRaw = await readFile(legacyFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }

    const migrated = parseStoredEntries(JSON.parse(legacyRaw), { fromLegacy: true });
    await saveLocked(migrated);
    await backupLegacyFile(legacyFile);
    return migrated;
  }

  function withStoreLock<T>(work: () => Promise<T>): Promise<T> {
    return serialized(() => withBotLock(file, work, options.lock));
  }

  // saveLocked writes via tmp+rename, so normal reads can skip disk lockfile churn once bots.json exists.
  function readSnapshot(): Promise<StoredBot[]> {
    return serialized(async () => {
      try {
        const raw = await readFile(file, "utf8");
        return parseStoredEntries(JSON.parse(raw), { fromLegacy: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return withBotLock(file, () => readLocked(), options.lock);
      }
    });
  }

  function find(bots: StoredBot[], id: string): StoredBot {
    const bot = bots.find((item) => item.id === id);
    if (!bot) throw new Error("BOT_NOT_FOUND");
    return bot;
  }

  return {
    paths: {
      dir: root,
      file,
      memoryDir,
      handoffsDir,
      legacyFile,
    },

    list: () => readSnapshot(),

    get: async (id: string) => find(await readSnapshot(), id),

    findByAgentId: async (agentId: string) => {
      const bots = await readSnapshot();
      return bots.find((item) => item.agentId === agentId);
    },

    create: (profile: PetProfileInput) => withStoreLock(async () => {
      const bots = await readLocked();
      const mode: BotMode = profile.mode ?? "discord";
      const discordChannelName = normalizeChannelName(profile.discordChannelName ?? "");
      if (mode === "discord" && !discordChannelName) {
        throw new Error("CHANNEL_NOT_CONFIGURED");
      }
      const id = randomUUID();
      const usedSlugs = new Set(bots.map((item) => item.slug));
      const slug = allocateUniqueSlug(profile.name, id, usedSlugs);
      const agentConfig = sanitizeAgentConfig(profile.agentConfig);
      const rolePrompt = typeof profile.rolePrompt === "string" && profile.rolePrompt.trim()
        ? profile.rolePrompt.trim()
        : undefined;
      const bot: StoredBot = {
        id,
        slug,
        name: profile.name.trim(),
        portrait: profile.portrait ?? "bean",
        color: profile.color ?? defaultPetColor,
        ...(profile.avatar ? { avatar: profile.avatar } : {}),
        ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
        mode,
        discordChannelName,
        cwd: profile.cwd?.trim() || DEFAULT_BOT_CWD,
        workspaceId: null,
        agentId: null,
        ...(agentConfig ? { agentConfig } : {}),
        memoryFile: `${slug}.md`,
        ...(rolePrompt ? { rolePrompt } : {}),
        rollover: sanitizeRollover(profile.rollover),
      };
      bots.push(bot);
      await saveLocked(bots);
      return bot;
    }),

    update: (id: string, profile: PetProfileUpdate) => withStoreLock(async () => {
      const bots = await readLocked();
      const bot = find(bots, id);
      if (profile.name !== undefined) bot.name = profile.name.trim();
      if (profile.portrait !== undefined) bot.portrait = profile.portrait;
      if (profile.color !== undefined) bot.color = profile.color;
      if (profile.avatar === null) delete bot.avatar;
      else if (profile.avatar !== undefined) bot.avatar = profile.avatar;
      if (profile.avatarColor === null) delete bot.avatarColor;
      else if (profile.avatarColor !== undefined) bot.avatarColor = profile.avatarColor;
      if (profile.mode !== undefined) bot.mode = profile.mode;
      if (profile.discordChannelName !== undefined) {
        bot.discordChannelName = normalizeChannelName(profile.discordChannelName);
      }
      if (profile.cwd !== undefined) {
        const nextCwd = profile.cwd.trim();
        if (nextCwd) bot.cwd = nextCwd;
      }
      if (profile.agentConfig === null) {
        delete bot.agentConfig;
      } else if (profile.agentConfig !== undefined) {
        const clean = sanitizeAgentConfig(profile.agentConfig);
        if (clean) bot.agentConfig = clean;
        else delete bot.agentConfig;
      }
      if (profile.rolePrompt === null) {
        delete bot.rolePrompt;
      } else if (profile.rolePrompt !== undefined) {
        const clean = profile.rolePrompt.trim();
        if (clean) bot.rolePrompt = clean;
        else delete bot.rolePrompt;
      }
      if (profile.rollover !== undefined) {
        bot.rollover = sanitizeRollover({
          ...bot.rollover,
          ...profile.rollover,
        });
      }
      if (bot.mode === "discord" && !bot.discordChannelName) {
        throw new Error("CHANNEL_NOT_CONFIGURED");
      }
      await saveLocked(bots);
      return bot;
    }),

    bind: (
      id: string,
      binding: { workspaceId?: string | null; agentId?: string | null; lastRolledOverAt?: string | null },
    ) => withStoreLock(async () => {
      const bots = await readLocked();
      const bot = find(bots, id);
      if (binding.workspaceId !== undefined) bot.workspaceId = binding.workspaceId;
      if (binding.agentId !== undefined) bot.agentId = binding.agentId;
      if (binding.lastRolledOverAt !== undefined) {
        bot.rollover = sanitizeRollover({
          enabled: bot.rollover?.enabled ?? true,
          lastRolledOverAt: binding.lastRolledOverAt,
        });
      }
      await saveLocked(bots);
      return bot;
    }),

    /**
     * Sidebar order is the order of the `bots.json` array, so files written before manual ordering
     * keep their order as is. Writes only when the order actually changes.
     */
    reorder: (ids: readonly string[]) => withStoreLock(async () => {
      const bots = await readLocked();
      const rank = new Map(mergeBotOrder(bots.map((bot) => bot.id), ids).map((id, index) => [id, index]));
      // Stable sort by rank: every entry survives, even a (malformed) repeated id.
      const next = [...bots].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      const changed = next.some((bot, index) => bot !== bots[index]);
      if (changed) await saveLocked(next);
      return { bots: next, changed };
    }),

    remove: (id: string) => withStoreLock(async () => {
      const bots = await readLocked();
      const bot = find(bots, id);
      bots.splice(bots.indexOf(bot), 1);
      await saveLocked(bots);
      return bot;
    }),
  };
}
