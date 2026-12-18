import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

type Route = { botId: string; chatId?: string; agentId: string };
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.png$/;
const input = z.object({ name: z.string().regex(namePattern) }).strict();

export function imageExport(text: string) {
  if (text.length > 512) return null;
  const stripped = text.trim().replace(/^(?:---+(?:\r?\n|\s)+)+|(?:(?:\r?\n|\s)+---+)+$/g, "").trim();
  const match = /^!\[Image\]\(nexus-export:\/\/([a-f0-9]{32})\/([a-f0-9]{64})\/([^/()]+)\)$/.exec(stripped);
  return match && namePattern.test(match[3]) ? { ticket: match[1], digest: match[2], name: match[3] } : null;
}

// Flat namespace: no path component comes from a filename or a caller-supplied route.
function prefix({ botId, chatId, agentId }: Route, ticket: string, name: string) {
  return createHash("sha256").update(JSON.stringify([botId, chatId ?? null, agentId, ticket, name])).digest("hex");
}

async function directory(root: string, create: boolean) {
  const path = join(root, "image-outbox-v1");
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) || await realpath(path) !== path)
    throw Error("Invalid outbox");
  return { path, info };
}

// The sender runs this on the daemon host. Only stdin supplies bytes. Walk the
// canonical directory with openat and create once, even for duplicate screenshots.
const sender = `import hashlib, os, sys
folder, prefix, ticket, name = sys.argv[1:]
data = sys.stdin.buffer.read(8388609)
if len(data) > 8388608 or not data.startswith(bytes.fromhex("89504e470d0a1a0a")):
    sys.exit("Expected a PNG up to 8 MiB")
if not data.endswith(bytes.fromhex("0000000049454e44ae426082")) or data[12:16] != b"IHDR":
    sys.exit("Incomplete PNG")
pixels = int.from_bytes(data[16:20], "big") * int.from_bytes(data[20:24], "big")
if not 0 < pixels <= 16000000:
    sys.exit("Invalid dimensions")
digest = hashlib.sha256(data).hexdigest()
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open("/", flags)
for part in folder.strip("/").split("/"):
    parent = fd
    fd = os.open(part, flags, dir_fd=parent)
    os.close(parent)
info = os.fstat(fd)
if info.st_uid != os.geteuid() or info.st_mode & 0o077:
    sys.exit("Invalid outbox")
with os.fdopen(os.open(prefix + digest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd), "wb") as out:
    out.write(data)
print("![Image](nexus-export://" + ticket + "/" + digest + "/" + name + ")")`;

export function createImageExportTool(root: Promise<string>, resolve: (id: string, paseo: AgentToolContext["paseo"]) => Promise<Route | null>) {
  return defineAgentTool({
    name: "nexus_export_png",
    description: "Share a new screenshot in this Nexus chat. Supply a short PNG name like screen.png. " +
      "Pipe the intended PNG (8 MiB, 16 MP maximum) into the returned shell command once on the Paseo host. " +
      "Reply with its exact stdout alone in one assistant message. Never include the command or path in the reply.",
    input,
    async execute(value, { agent, paseo }) {
      try {
        const { name } = input.parse(value);
        if (!agent.background && !agent.parentAgentId) {
          const route = await resolve(agent.id, paseo);
          if (route) {
            const { path } = await directory(await root, true);
            const ticket = randomBytes(16).toString("hex");
            const args = [sender, path, prefix(route, ticket, name), ticket, name];
            return { text: "python3 -I -c " + args.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(" ") };
          }
        }
      } catch { /* No path or identity details in errors. */ }
      return { isError: true, text: "Image export unavailable" };
    },
  });
}

export async function readExport(root: string, route: Route, ref: NonNullable<ReturnType<typeof imageExport>>) {
  if (!/^[a-f0-9]{64}$/.test(ref.digest)) return null;
  const { path, info } = await directory(root, false);
  const dir = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const pinned = await dir.stat();
    if (pinned.dev !== info.dev || pinned.ino !== info.ino) return null;
    const base = process.platform === "linux" ? "/proc/self/fd/" + dir.fd : path;
    const file = join(base, prefix(route, ref.ticket, ref.name) + ref.digest);
    const before = await lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(info.uid) ||
        (before.mode & 0o077n) || before.size < 1n || before.size > 8388608n) return null;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const unchanged = (s: typeof before) => s.dev === before.dev && s.ino === before.ino &&
        s.ctimeNs === before.ctimeNs && s.size === before.size && s.nlink === 1n;
      if (!unchanged(await handle.stat({ bigint: true }))) return null;
      const bytes = Buffer.alloc(Number(before.size));
      if ((await handle.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length ||
          !unchanged(await handle.stat({ bigint: true })) || !unchanged(await lstat(file, { bigint: true }))) return null;
      const after = await directory(root, false);
      if (after.info.dev !== pinned.dev || after.info.ino !== pinned.ino ||
          createHash("sha256").update(bytes).digest("hex") !== ref.digest) return null;
      return bytes;
    } finally { await handle.close(); }
  } finally { await dir.close(); }
}
