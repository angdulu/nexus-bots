import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { mkdir, open, readFile, realpath } from "node:fs/promises";
import { assistantOutputKey, privateOutputDirectory, type AssistantPhotoCoordinate } from "./assistant-output.ts";
import { basename, extname, join } from "node:path";
import {
  photoPreviewSchema, type PhotoOriginal, type PhotoPreview, type PhotoUpload, type SendToBotInput,
} from "../shared/bots.ts";
import { writeJsonAtomic } from "./store.ts";

export const MAX_PREVIEW_MESSAGES = 24;
export const MAX_PREVIEWS_PER_MESSAGE = 6;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 96 * 1024;
const MAX_PREVIEW_DIMENSION = 480;
const uploadId = /^upload_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type IndexEntry = { messageId: string; slot: number };
type PreviewSlot = { messageId: string; previews: PhotoPreview[] };

function hash(value: string) {
  return createHash("sha256").update(value.toLowerCase()).digest("hex");
}

async function uploadedBytes(root: string, file: PhotoUpload) {
  if (!uploadId.test(file.id) || basename(file.fileName) !== file.fileName ||
      file.fileName === "." || file.fileName === "..") return null;
  const uploads = await realpath(root);
  // Only the daemon's upload ID and filename are used. The caller's path is never opened.
  const path = join(uploads, file.id, file.fileName);
  return boundedFile(path, file.size);
}

async function boundedFile(path: string, size?: number, privateOutput = false) {
  if (await realpath(path) !== path) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (privateOutput && (info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) return null;
    if (!info.isFile() || (size !== undefined && info.size !== size) || info.size > MAX_SOURCE_BYTES) return null;
    const bytes = Buffer.alloc(info.size);
    return (await handle.read(bytes, 0, bytes.length, 0)).bytesRead === bytes.length ? bytes : null;
  } finally {
    await handle.close();
  }
}

// Paseo evaluates the server as a bundled CommonJS factory. Sharp must resolve
// its platform-specific binary relative to the installed package on disk.
let nativeSharp: typeof import("sharp") | undefined;
async function imageProcessor() {
  if (nativeSharp) return nativeSharp;
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const config = await readJson<{ plugins?: { "nexus-bots"?: { path?: string } } }>(join(home, "config.json"));
  const path = config?.plugins?.["nexus-bots"]?.path;
  if (!path?.startsWith(join(home, "plugins", "nexus-bots") + "/")) {
    return (await import("sharp")).default;
  }
  const load = createRequire(join(path, "package.json"));
  nativeSharp = load("sharp") as typeof import("sharp");
  return nativeSharp;
}

/** The image type from the bytes themselves; null for anything that is not a supported raster. */
function rasterType(bytes: Buffer): PhotoOriginal["mimeType"] | null {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (/^GIF8[79]a/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

async function thumbnail(id: string, name: string, bytes: Buffer | null, strictPng = false): Promise<PhotoPreview | null> {
  if (!bytes?.length || bytes.length > MAX_SOURCE_BYTES) return null;
  if (!rasterType(bytes)) return null;
  const sharp = await imageProcessor();
  const image = sharp(bytes, { limitInputPixels: 16_000_000 });
  if (strictPng) {
    // Reject APNG (some decoders expose only the first frame) and trailing bytes.
    let ended = false;
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      offset += bytes.readUInt32BE(offset) + 12;
      if (type === "acTL") return null;
      if (type === "IEND") {
        ended = offset === bytes.length;
        break;
      }
    }
    if (!ended) return null;
  }
  const resized = image.rotate()
    .resize(MAX_PREVIEW_DIMENSION, MAX_PREVIEW_DIMENSION, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" });
  let jpeg = await resized.clone().jpeg({ quality: 68 }).toBuffer();
  if (jpeg.length > MAX_PREVIEW_BYTES) jpeg = await resized.jpeg({ quality: 45 }).toBuffer();
  if (jpeg.length > MAX_PREVIEW_BYTES) return null;
  return { id, sourceName: name, fileName: `${basename(name, extname(name)).slice(0, 180) || "Photo"}.jpg`, data: jpeg.toString("base64") };
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const slotFile = (directory: string, slot: number) => join(directory, `slot-${slot}.json`);

export function createPhotoPreviewStore(dataPath: Promise<string>, uploadsPath: Promise<string>, attachmentsDir?: string) {
  const botDirectory = async (botId: string) => join(await dataPath, "photo-previews", hash(botId));

  async function readStored(botId: string, messageId: string): Promise<PhotoPreview[]> {
    const directory = await botDirectory(botId);
    const key = messageId.toLowerCase();
    const index = await readJson<IndexEntry[]>(join(directory, "index.json"));
    const entry = index?.find((item) => item.messageId === key);
    if (!entry || !Number.isInteger(entry.slot) || entry.slot < 0 || entry.slot >= MAX_PREVIEW_MESSAGES) return [];
    const saved = await readJson<PreviewSlot>(slotFile(directory, entry.slot));
    // A concurrent writer may have reused this slot after we read the index.
    if (saved?.messageId !== key) return [];
    return photoPreviewSchema.array().max(MAX_PREVIEWS_PER_MESSAGE).parse(saved.previews);
  }

  return {
    async embedded(block: unknown, index: number, original?: string) {
      const unavailable = { error: "PHOTO_UNAVAILABLE" };
      if (!block || typeof block !== "object" || !("type" in block) || block.type !== "image" ||
          !("data" in block) || typeof block.data !== "string" || !("mimeType" in block) ||
          block.data.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4) return unavailable;
      const bytes = Buffer.from(block.data, "base64");
      const mimeType = rasterType(bytes);
      if (!mimeType || block.mimeType !== mimeType || bytes.toString("base64") !== block.data ||
          bytes.length > MAX_SOURCE_BYTES) return unavailable;
      const id = createHash("sha256").update(bytes).digest("hex");
      if (original && original !== id) return unavailable;
      const name = "Tool image " + (index + 1) + "." + (mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6));
      const metadata = await (await imageProcessor())(bytes, {limitInputPixels:16_000_000}).metadata();
      // Match the iOS original viewer: do not expose a tile the viewer must refuse to open.
      if (!metadata.width || !metadata.height || (metadata.pages ?? 1) !== 1 ||
          Math.max(metadata.width, metadata.height) > 4096 || metadata.width * metadata.height > 12_000_000) return unavailable;
      const preview = await thumbnail(id, name, bytes);
      if (!preview) return unavailable;
      return original ? {photo:{id,fileName:name,mimeType,data:block.data}} : {preview};
    },
    async exportedPng(name: string, id: string, bytes: Buffer, original?: string) {
      const unavailable = { error: "PHOTO_UNAVAILABLE" };
      if (rasterType(bytes) !== "image/png" || (original && original !== id)) return unavailable;
      const preview = await thumbnail(id, name, bytes, true);
      if (!preview) return unavailable;
      return original ? { photo: { id, fileName: name, mimeType: "image/png" as const, data: bytes.toString("base64") } } : { preview };
    },

    // A trusted producer publishes final bytes into this private, flat directory.
    // A shared /mnt/data basename, assistant text by itself, or a client-supplied path
    // is never a byte source. The key binds the bytes to one agent, epoch and fragment.
    async assistantOutput(coordinate: AssistantPhotoCoordinate, original?: string) {
      const { name } = coordinate;
      const dir = await privateOutputDirectory(await dataPath);
      const unavailable = { error: "PHOTO_UNAVAILABLE" };
      if (!dir) return unavailable;
      const key = assistantOutputKey(coordinate);
      const seal = await boundedFile(join(dir, key + ".sha256"), 64, true).catch(() => null);
      if (!seal) return unavailable;
      const bytes = await boundedFile(join(dir, key), undefined, true).catch(() => null);
      if (!bytes?.length) return unavailable;
      const mimeType = rasterType(bytes);
      const suffix = extname(name).slice(1);
      if (!mimeType || mimeType !== "image/" + (suffix === "jpg" ? "jpeg" : suffix)) return unavailable;
      const id = createHash("sha256").update(bytes).digest("hex");
      if (seal.toString("ascii") !== id || (original && original !== id)) return unavailable;
      const sharp = await imageProcessor();
      const meta = await sharp(bytes, { limitInputPixels: 16_000_000 }).metadata();
      if (!meta.width || !meta.height || meta.width * meta.height * (meta.pages ?? 1) > 16_000_000) return unavailable;
      // Fully decode through the bounded thumbnail path before serving the original too.
      const preview = await thumbnail(id, name, bytes);
      if (!preview) return unavailable;
      return original ? { photo: { id, fileName: name, mimeType, data: bytes.toString("base64") } } : { preview };
    },

    // The send gate serializes updates for the same bot. Preview failures never change delivery.
    async remember(input: SendToBotInput) {
      const uploaded = (input.attachments ?? []).filter((file) => file.role === "image");
      const inline = input.images ?? [];
      if (uploaded.length === 0 && inline.length === 0) return;

      const previews: PhotoPreview[] = [];
      for (const file of uploaded.slice(0, MAX_PREVIEWS_PER_MESSAGE)) {
        const bytes = await uploadedBytes(await uploadsPath, file).catch(() => null);
        const preview = await thumbnail(file.id, file.fileName, bytes).catch(() => null);
        if (preview && !previews.some(({ id }) => id === preview.id)) previews.push(preview);
      }
      for (const [index, image] of inline.slice(0, MAX_PREVIEWS_PER_MESSAGE - previews.length).entries()) {
        if (!image.mimeType.startsWith("image/") || image.data.length > Math.ceil(MAX_SOURCE_BYTES / 3) * 4) continue;
        const preview = await thumbnail(`inline-${index}`, `Photo ${index + 1}`, Buffer.from(image.data, "base64"))
          .catch(() => null);
        if (preview) previews.push(preview);
      }
      if (previews.length === 0) return;

      const directory = await botDirectory(input.id);
      const indexFile = join(directory, "index.json");
      const index = await readJson<IndexEntry[]>(indexFile) ?? [];
      const messageId = input.messageId.toLowerCase();
      const previous = index.find((entry) => entry.messageId === messageId);
      const freeSlot = Array.from({ length: MAX_PREVIEW_MESSAGES }, (_, slot) => slot)
        .find((slot) => !index.some((entry) => entry.slot === slot));
      const slot = previous?.slot ?? freeSlot ?? index.at(-1)?.slot;
      if (slot === undefined) return;

      await mkdir(directory, { recursive: true, mode: 0o700 });
      // Fixed slots bound disk use without deleting files. Publish the index after the slot is ready.
      await writeJsonAtomic(slotFile(directory, slot), { messageId, previews });
      await writeJsonAtomic(indexFile, [{ messageId, slot }, ...index.filter((entry) => entry.slot !== slot)]);
    },

    async read(botId: string, messageId: string, attachmentId?: string, uploads: PhotoUpload[] = [], files: string[] = []) {
      if (files.length) {
        if (!attachmentsDir) return [];
        const root = await realpath(attachmentsDir);
        const photos: PhotoPreview[] = [];
        for (const name of new Set(files.slice(0, MAX_PREVIEWS_PER_MESSAGE))) {
          if (!/^[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|webp)$/.test(name)) continue;
          const id = name.slice(0, 64);
          if (attachmentId !== undefined && attachmentId !== id) continue;
          const bytes = await boundedFile(join(root, name)).catch(() => null);
          if (!bytes || createHash("sha256").update(bytes).digest("hex") !== id) continue;
          const photo = await thumbnail(id, name, bytes).catch(() => null);
          if (photo) photos.push(photo);
        }
        return photos;
      }
      const stored = await readStored(botId, messageId);
      if (stored.length) return attachmentId === undefined ? stored : stored.filter(({ id }) => id === attachmentId);

      const previews: PhotoPreview[] = [];
      for (const file of uploads.slice(0, MAX_PREVIEWS_PER_MESSAGE)) {
        if (!file.mimeType.startsWith("image/") || (attachmentId !== undefined && file.id !== attachmentId) ||
            previews.some(({ id }) => id === file.id)) continue;
        const bytes = await uploadedBytes(await uploadsPath, file).catch(() => null);
        const preview = await thumbnail(file.id, file.fileName, bytes).catch(() => null);
        if (preview) previews.push(preview);
      }
      return previews;
    },

    /** This upload went to this bot in this message, by the receipt `remember` kept when it was sent. */
    async sentUpload(botId: string, messageId: string, upload: PhotoUpload): Promise<boolean> {
      const stored = await readStored(botId, messageId).catch(() => []);
      return stored.some((preview) => preview.id === upload.id && preview.sourceName === upload.fileName);
    },

    /**
     * The original photo behind a preview, read in place from the daemon's own upload or
     * attachment store. Only an upload receipt (ID and file name) or a content-addressed
     * attachment name is accepted, never a path, and nothing is copied. Callers check first that
     * it belongs to the bot asking (`photoBelongs`).
     */
    async original(upload?: PhotoUpload, file?: string): Promise<PhotoOriginal | null> {
      let bytes: Buffer | null = null;
      let id: string;
      let name: string;
      if (upload) {
        if (!upload.mimeType.startsWith("image/")) return null;
        bytes = await uploadedBytes(await uploadsPath, upload).catch(() => null);
        id = upload.id;
        name = upload.fileName;
      } else if (file) {
        if (!attachmentsDir || !/^[0-9a-f]{64}\.(?:png|jpg|jpeg|gif|webp)$/.test(file)) return null;
        const root = await realpath(attachmentsDir).catch(() => null);
        if (!root) return null;
        bytes = await boundedFile(join(root, file)).catch(() => null);
        id = file.slice(0, 64);
        name = file;
        if (bytes && createHash("sha256").update(bytes).digest("hex") !== id) return null;
      } else {
        return null;
      }
      if (!bytes?.length) return null;
      const mimeType = rasterType(bytes);
      if (!mimeType) return null;
      return { id, fileName: name, mimeType, data: bytes.toString("base64") };
    },
  };
}
