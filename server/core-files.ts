import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { truncateUtf8AtLineBoundary } from "./memory.ts";

export const coreFileKinds = ["memory", "agents"] as const;
export type CoreFileKind = typeof coreFileKinds[number];

export function coreFilePaths(memoryDir: string, slug: string, home = homedir()): Record<CoreFileKind, string> {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) throw new Error("BOT_NOT_FOUND");
  return {
    memory: resolve(memoryDir, slug + ".md"),
    agents: join(home, "vault", "AGENTS.md"),
  };
}

const maxBytes = 512 * 1024;

export async function readCoreFile(path: string, includeText: boolean) {
  try {
    if (await realpath(path) !== path) return null;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await file.stat()).isFile()) return null;
      if (!includeText) return { text: "", truncated: false };
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const { text } = truncateUtf8AtLineBoundary(buffer.subarray(0, length).toString("utf8"), maxBytes);
      return { text, truncated: length > maxBytes };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}
