import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

const safeName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}\.(?:png|jpe?g|webp|gif)$/;
export function assistantOutputName(text: string) {
  if (text.length > 512) return null;
  const name = /^!\[[^\]\r\n]{0,100}\]\(file:\/\/\/mnt\/data\/([^()/\r\n]+)\)$/.exec(text.trim())?.[1];
  return name && safeName.test(name) ? name : null;
}

export type AssistantPhotoCoordinate = { botId: string; chatId?: string; agentId: string; epoch: string; seq: number; name: string };
export function assistantOutputKey({ botId, chatId, agentId, epoch, seq, name }: AssistantPhotoCoordinate): string {
  return createHash("sha256").update(JSON.stringify([botId, chatId ?? null, agentId, epoch, seq, name])).digest("hex");
}

export async function privateOutputDirectory(dataRoot: string) {
  const dir = join(dataRoot, "assistant-output-v1");
  const info = await lstat(dir).catch(() => null);
  return info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & 0o077) === 0 &&
    await realpath(dir) === dir ? dir : null;
}

/**
 * Trusted producer integration only. Never expose this function as an agent tool or a client RPC.
 * The caller already holds authenticated provenance AND the original raster bytes. It must not
 * source them by looking up a name from assistant text in a shared folder.
 */
export async function publishAssistantOutput(dataRoot: string, at: AssistantPhotoCoordinate, bytes: Uint8Array) {
  if (!at.botId || at.botId.length > 160 || (at.chatId !== undefined && (!at.chatId || at.chatId.length > 160)) ||
      !at.agentId || at.agentId.length > 160 || !at.epoch || at.epoch.length > 160 || !Number.isSafeInteger(at.seq) ||
      at.seq < 0 || !safeName.test(at.name) || bytes.length < 1 || bytes.length > 8 * 1024 * 1024) {
    throw new Error("Invalid assistant output");
  }
  await mkdir(join(dataRoot, "assistant-output-v1"), { recursive: true, mode: 0o700 });
  const dir = await privateOutputDirectory(dataRoot);
  if (!dir) throw new Error("Private output directory unavailable");
  const path = join(dir, assistantOutputKey(at));
  // Publish the digest last. Readers see no photo until the entire private file
  // matches the seal. Exclusive creation prevents concurrent replacement; a crash
  // before the seal leaves an unavailable slot, never a partially published image.
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  await writeFile(path + ".sha256", createHash("sha256").update(bytes).digest("hex"), { flag: "wx", mode: 0o600 });
}
