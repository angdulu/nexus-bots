import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { MEMORY_SOFT_CAP_BYTES, resolveBotMemoryPath } from "./memory.ts";
import { createSerialQueue, type StoredBot } from "./store.ts";

export const BOT_MEMORY_NUDGE_PREFIX = "nexus-bots:memory-cap:";

const input = z.object({
  action: z.enum(["view", "add", "replace", "remove"]),
  text: z.string().optional().describe("New text for add (appended as its own line or block) or replace."),
  old: z.string().optional().describe("Exact existing text to replace or remove. Must match exactly once."),
});

export type BotMemoryInput = z.infer<typeof input>;

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const usage = (text: string) => `${bytes(text)}/${MEMORY_SOFT_CAP_BYTES} bytes`;

async function readMemory(file: string): Promise<string> {
  try {
    return (await readFile(file, "utf8")).replace(/\r\n/g, "\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
}

/** Applies one edit. Returns the new content or an error message; never exceeds the cap. */
export function applyBotMemoryEdit(current: string, edit: BotMemoryInput): { text: string } | { error: string } {
  if (edit.action === "view") return { text: current };
  let next: string;
  if (edit.action === "add") {
    const addition = edit.text?.trim();
    if (!addition) return { error: "add needs non-empty text." };
    const base = current.trimEnd();
    next = (base ? base + "\n" : "") + addition + "\n";
  } else {
    const old = edit.old;
    if (!old) return { error: `${edit.action} needs old (exact existing text).` };
    const found = countOccurrences(current, old);
    if (found !== 1) return { error: found === 0 ? "old text not found; use view to see the current memory." : `old text matches ${found} times; include more surrounding text.` };
    if (edit.action === "replace") {
      if (edit.text === undefined) return { error: "replace needs text." };
      next = current.replace(old, () => edit.text!);
    } else {
      const at = current.indexOf(old);
      const lineStart = current.lastIndexOf("\n", at - 1) + 1;
      const end = at + old.length;
      const lineEnd = current.indexOf("\n", end);
      const wholeLines = at === lineStart && (lineEnd === end || end === current.length);
      next = wholeLines ? current.slice(0, at) + current.slice(lineEnd === -1 ? end : lineEnd + 1) : current.slice(0, at) + current.slice(end);
    }
    next = next.replace(/\n{3,}/g, "\n\n");
  }
  if (bytes(next) > MEMORY_SOFT_CAP_BYTES && bytes(next) > bytes(current)) {
    return {
      error: `Rejected: memory would be ${usage(next)} (now ${usage(current)}). ` +
        "Merge or remove stale lines first (replace/remove), move durable facts to nexus/, then retry.",
    };
  }
  return { text: next };
}

export function createBotMemoryTool(deps: {
  memoryDir: () => Promise<string>;
  findBot: (agent: { id: string; metadata?: Record<string, unknown> }) => Promise<StoredBot | undefined>;
}) {
  const queues = new Map<string, ReturnType<typeof createSerialQueue>>();
  const queueFor = (file: string) => {
    let queue = queues.get(file);
    if (!queue) queues.set(file, queue = createSerialQueue());
    return queue;
  };

  return defineAgentTool({
    name: "bot_memory",
    title: "Bot memory",
    description:
      `Read or edit your private bot memory (continuity only: open threads, role/tone). Hard limit ${MEMORY_SOFT_CAP_BYTES} bytes; ` +
      "an edit that would exceed it is rejected, so merge or remove stale lines first. " +
      "Shared facts and decisions belong in nexus/, not here. Use this tool instead of editing the file directly. " +
      "Actions: view; add (text); replace (old, text); remove (old).",
    input,
    async execute(edit, { agent }) {
      try {
        if (agent.background || agent.parentAgentId) throw new Error("Only bot sessions have bot memory.");
        const bot = await deps.findBot(agent as { id: string; metadata?: Record<string, unknown> });
        if (!bot) throw new Error("This session is not a Nexus bot.");
        const file = resolveBotMemoryPath(await deps.memoryDir(), bot);
        return await queueFor(file)(async () => {
          const current = await readMemory(file);
          const result = applyBotMemoryEdit(current, edit);
          if ("error" in result) return { text: result.error, isError: true };
          if (edit.action === "view") return { text: (current || "(empty)") + `\n\n[${usage(current)}]` };
          await mkdir(dirname(file), { recursive: true, mode: 0o700 });
          const tmp = `${file}.tmp`;
          await writeFile(tmp, result.text, { mode: 0o600 });
          await rename(tmp, file);
          return { text: `Saved. Memory is ${usage(result.text)}.` };
        });
      } catch (error) {
        return { text: error instanceof Error ? error.message : String(error), isError: true };
      }
    },
  });
}

/**
 * After a bot turn, nudge the bot once if its memory file is over the cap
 * (e.g. edited directly). Keyed by size+mtime so an unchanged file is nudged only once.
 */
export function createBotMemoryWatch(deps: { memoryDir: () => Promise<string> }) {
  const nudged = new Map<string, string>();
  return async function checkBotMemory(
    bot: StoredBot,
    send: (bot: StoredBot, messageId: string, text: string) => Promise<unknown>,
  ): Promise<boolean> {
    const file = resolveBotMemoryPath(await deps.memoryDir(), bot);
    const info = await stat(file).catch(() => null);
    if (!info || info.size <= MEMORY_SOFT_CAP_BYTES) {
      nudged.delete(bot.id);
      return false;
    }
    const key = `${info.size}:${info.mtimeMs}`;
    if (nudged.get(bot.id) === key) return false;
    nudged.set(bot.id, key);
    await send(
      bot,
      `${BOT_MEMORY_NUDGE_PREFIX}${bot.id}:${key}`,
      `[Memory over limit] Your bot memory is ${info.size}/${MEMORY_SOFT_CAP_BYTES} bytes. ` +
        "Use bot_memory to merge or remove stale lines until it is under the limit (move durable facts to nexus/ first). " +
        "Reply to Andrew in one short Korean line only if something important was dropped.",
    );
    return true;
  };
}

