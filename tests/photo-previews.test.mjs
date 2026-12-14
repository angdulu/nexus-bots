import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createPhotoPreviewStore, MAX_PREVIEW_MESSAGES } from "../server/photo-previews.ts";

const jpeg = sharp({ create: { width: 960, height: 720, channels: 3, background: "purple" } })
  .jpeg().toBuffer();

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "nexus-photo-previews-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const uploads = join(directory, "uploads");
  await mkdir(uploads);
  const photos = createPhotoPreviewStore(Promise.resolve(directory), Promise.resolve(uploads));
  return { directory, uploads, photos };
}

test("previews use the daemon upload receipt and read only by bot, message and attachment", async (t) => {
  const { directory, uploads, photos } = await fixture(t);
  const id = randomUUID();
  const messageId = randomUUID();
  const attachmentId = `upload_${randomUUID()}`;
  const fileName = "Family photo.jpg";
  const bytes = await jpeg;
  await mkdir(join(uploads, attachmentId));
  await writeFile(join(uploads, attachmentId, fileName), bytes);
  const upload = { type: "uploaded_file", id: attachmentId, fileName, mimeType: "image/jpeg",
    size: bytes.length, path: "/ignored/supplied/path", role: "image" };

  await photos.remember({ id, messageId, text: "", attachments: [upload, upload] });

  const [preview, ...duplicates] = await photos.read(id, messageId, attachmentId);
  assert.equal(preview.id, attachmentId);
  assert.equal(preview.sourceName, fileName);
  assert.equal(duplicates.length, 0);
  const result = Buffer.from(preview.data, "base64");
  assert.ok(result.length <= 96 * 1024);
  const image = await sharp(result).metadata();
  assert.equal(image.format, "jpeg");
  assert.equal(image.width, 480);
  assert.equal(image.height, 360);
  const base = join(directory, "photo-previews");
  const [botDirectory] = await readdir(base);
  const files = await readdir(join(base, botDirectory));
  for (const file of files) {
    assert.equal((await stat(join(base, botDirectory, file))).mode & 0o777, 0o600);
  }
  // The send receipt scopes originals to this bot and message.
  assert.equal(await photos.sentUpload(id, messageId, upload), true);
  assert.equal(await photos.sentUpload(randomUUID(), messageId, upload), false);
  assert.equal(await photos.sentUpload(id, randomUUID(), upload), false);
  assert.equal(await photos.sentUpload(id, messageId, { ...upload, fileName: "Other.jpg" }), false);
  assert.deepEqual(await photos.read(randomUUID(), messageId), []);
  assert.deepEqual(await photos.read(id, randomUUID()), []);
  assert.deepEqual(await photos.read(id, messageId, randomUUID()), []);
});

test("preview retention is bounded and uploaded symlinks are ignored", async (t) => {
  const { directory, uploads, photos } = await fixture(t);
  const id = randomUUID();
  const bytes = await jpeg;
  const attachmentId = `upload_${randomUUID()}`;
  const messageId = randomUUID();
  const fileName = "outside.jpg";
  await mkdir(join(uploads, attachmentId));
  await writeFile(join(directory, fileName), bytes);
  await symlink(join(directory, fileName), join(uploads, attachmentId, fileName));
  await photos.remember({ id, messageId, text: "", attachments: [{
    type: "uploaded_file", id: attachmentId, fileName, mimeType: "image/jpeg",
    size: bytes.length, path: join(directory, fileName), role: "image",
  }] });
  assert.deepEqual(await photos.read(id, messageId), []);

  const image = { mimeType: "image/jpeg", data: bytes.toString("base64") };
  const oldest = randomUUID();
  await photos.remember({ id, messageId: oldest, text: "", images: [image] });
  for (let index = 0; index < MAX_PREVIEW_MESSAGES; index += 1) {
    await photos.remember({ id, messageId: randomUUID(), text: "", images: [image] });
  }
  const latest = randomUUID();
  await photos.remember({ id, messageId: latest, text: "", images: Array(10).fill(image) });

  const base = join(directory, "photo-previews");
  const [botDirectory] = await readdir(base);
  const slots = (await readdir(join(base, botDirectory))).filter((file) => file.startsWith("slot-"));
  assert.equal(slots.length, MAX_PREVIEW_MESSAGES);
  assert.deepEqual(await photos.read(id, oldest), []);
  assert.deepEqual((await photos.read(id, latest)).map(({ id }) => id),
    ["inline-0", "inline-1", "inline-2", "inline-3", "inline-4", "inline-5"]);
});

test("Paseo timeline uploads get bounded read-only previews and reject path escapes", async (t) => {
  const { directory, uploads, photos } = await fixture(t);
  const id = randomUUID();
  const messageId = "external-message";
  const fileName = "Paseo photo.jpg";
  const bytes = await jpeg;
  const original = { id: `upload_${randomUUID()}`, fileName, mimeType: "image/jpeg", size: bytes.length };
  const escaped = { ...original, id: `upload_${randomUUID()}` };
  await mkdir(join(uploads, original.id));
  await writeFile(join(uploads, original.id, fileName), bytes);
  await writeFile(join(directory, fileName), bytes);
  await symlink(directory, join(uploads, escaped.id));
  const refs = [
    escaped,
    { ...original, fileName: `../../${fileName}` },
    { ...original, mimeType: "text/plain" },
  ];
  assert.deepEqual(await photos.read(id, messageId, undefined, refs), []);

  const previews = await photos.read(id, messageId, undefined, [...refs, original]);
  assert.deepEqual(previews.map(({ id, sourceName }) => [id, sourceName]), [[original.id, fileName]]);
  const data = Buffer.from(previews[0].data, "base64");
  assert.ok(data.length <= 96 * 1024);
  const { format, width, height } = await sharp(data).metadata();
  assert.deepEqual({ format, width, height }, { format: "jpeg", width: 480, height: 360 });
  assert.deepEqual(await photos.read(id, messageId), []);
  assert.deepEqual((await readdir(directory)).sort(), [fileName, "uploads"].sort());
});

test("tool photos require matching content in the attachment store and never accept paths", async (t) => {
  const { directory, uploads } = await fixture(t);
  const bytes = await jpeg;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const name = digest + ".jpg";
  const photos = createPhotoPreviewStore(Promise.resolve(directory), Promise.resolve(uploads), directory);
  const read = (...files) => photos.read("bot", "worker", undefined, [], files);
  await writeFile(join(directory, name), bytes);
  await writeFile(join(directory, "0".repeat(64) + ".jpg"), bytes);
  await symlink(join(directory, name), join(directory, digest + ".png"));
  assert.deepEqual(await read("../" + name, "0".repeat(64) + ".jpg", digest + ".png", name + ".txt"), []);
  assert.deepEqual((await read(name, name)).map(p => p.id), [digest]);
});

test("originals come only from an upload receipt or verified attachment name, read in place", async (t) => {
  const { directory, uploads } = await fixture(t);
  const bytes = await jpeg;
  const digest = createHash("sha256").update(bytes).digest("hex");
  const photos = createPhotoPreviewStore(Promise.resolve(directory), Promise.resolve(uploads), directory);
  const upload = { id: `upload_${randomUUID()}`, fileName: "Big photo.jpg", mimeType: "image/jpeg", size: bytes.length };
  await mkdir(join(uploads, upload.id));
  await writeFile(join(uploads, upload.id, upload.fileName), bytes);
  const before = (await readdir(directory)).sort();

  const original = await photos.original(upload);
  assert.equal(original.id, upload.id);
  assert.equal(original.mimeType, "image/jpeg");
  assert.ok(Buffer.from(original.data, "base64").equals(bytes));
  const { width } = await sharp(Buffer.from(original.data, "base64")).metadata();
  assert.equal(width, 960);

  assert.equal(await photos.original({ ...upload, fileName: "../Big photo.jpg" }), null);
  assert.equal(await photos.original({ ...upload, size: bytes.length + 1 }), null);
  assert.equal(await photos.original({ ...upload, mimeType: "text/plain" }), null);
  assert.equal(await photos.original({ ...upload, id: `upload_${randomUUID()}` }), null);
  assert.equal(await photos.original(), null);

  await writeFile(join(directory, digest + ".jpg"), bytes);
  await writeFile(join(directory, "0".repeat(64) + ".jpg"), bytes);
  assert.equal((await photos.original(undefined, digest + ".jpg")).id, digest);
  assert.equal(await photos.original(undefined, "0".repeat(64) + ".jpg"), null);
  assert.equal(await photos.original(undefined, "../" + digest + ".jpg"), null);
  // Nothing new is written next to the originals.
  assert.deepEqual((await readdir(directory)).sort(), [...before, digest + ".jpg", "0".repeat(64) + ".jpg"].sort());
});
