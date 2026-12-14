import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createBotService } from "../index.server.ts";
import { ORIGINAL_SCAN_ENTRIES, photoBelongs } from "../server/photo-scope.ts";

const opus = { id: "11111111-1111-4111-8111-111111111111", agentId: "agt_opus" };
const sonnet = { id: "22222222-2222-4222-8222-222222222222", agentId: "agt_sonnet" };
const upload = { id: "upload_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fileName: "Cat.jpg", mimeType: "image/jpeg", size: 10 };
const file = "a".repeat(64) + ".png";

function deps({ timelines = {}, owners = {}, parents = {}, receipts = [], limits = [] } = {}) {
  return {
    bot: async (id) => [opus, sonnet].find((bot) => bot.id === id),
    workerOwner: async (id) => owners[id],
    parentAgent: async (id) => parents[id] ?? null,
    timeline: async (id, limit) => { limits.push(limit); return timelines[id] ?? []; },
    sentUpload: async (botId, messageId, value) =>
      receipts.some((r) => r.botId === botId && r.messageId === messageId && r.id === value.id && r.fileName === value.fileName),
  };
}

const userMessage = (messageId, images) => ({ item: { type: "user_message", messageId, images } });
const toolPhoto = (name) => ({ item: { type: "assistant_message", text: `![photo](file:///home/x/.paseo/paseo-attachments/${name})` } });

test("an upload is served for the bot it was sent to, by send receipt or by its exact timeline message", async () => {
  const receipts = [{ botId: opus.id, messageId: "m1", id: upload.id, fileName: upload.fileName }];
  assert.equal(await photoBelongs(deps({ receipts }), { botId: opus.id, messageId: "m1", upload }), true);
  // Mac uploads: only the timeline has them.
  const timelines = { agt_opus: [userMessage("M2", [{ id: upload.id, fileName: upload.fileName }])] };
  assert.equal(await photoBelongs(deps({ timelines }), { botId: opus.id, messageId: "m2", upload }), true);
  // Wrong bot, wrong message, another file name under the same upload id, unknown bot.
  assert.equal(await photoBelongs(deps({ receipts, timelines }), { botId: sonnet.id, messageId: "m1", upload }), false);
  assert.equal(await photoBelongs(deps({ timelines }), { botId: opus.id, messageId: "m3", upload }), false);
  assert.equal(await photoBelongs(deps({ timelines }),
    { botId: opus.id, messageId: "m2", upload: { ...upload, fileName: "Other.jpg" } }), false);
  assert.equal(await photoBelongs(deps({ receipts }), { botId: randomUUID(), messageId: "m1", upload }), false);
});

test("requests from older apps without a message are never served", async () => {
  const receipts = [{ botId: opus.id, messageId: "m1", id: upload.id, fileName: upload.fileName }];
  assert.equal(await photoBelongs(deps({ receipts }), { botId: opus.id, upload }), false);
  assert.equal(await photoBelongs(deps(), { botId: opus.id, messageId: "m1" }), false);
  assert.equal(await photoBelongs(deps(), { botId: opus.id, messageId: "m1", upload, file }), false);
});

test("worker photos need a worker the bot owns and the photo in that worker's timeline", async () => {
  const timelines = { agt_worker: [toolPhoto(file)], agt_opus: [toolPhoto(file)] };
  // The bot's own tool photo.
  assert.equal(await photoBelongs(deps({ timelines }), { botId: opus.id, messageId: "seq-4", file }), true);
  assert.equal(await photoBelongs(deps({ timelines }), { botId: sonnet.id, messageId: "seq-4", file }), false);
  // Owned by record.
  const owned = deps({ timelines, owners: { agt_worker: opus.id } });
  assert.equal(await photoBelongs(owned, { botId: opus.id, messageId: "seq-1", workerId: "agt_worker", file }), true);
  assert.equal(await photoBelongs(owned, { botId: sonnet.id, messageId: "seq-1", workerId: "agt_worker", file }), false);
  // No record: Paseo's parent label must name the bot's agent.
  const labeled = deps({ timelines, parents: { agt_worker: "agt_opus" } });
  assert.equal(await photoBelongs(labeled, { botId: opus.id, messageId: "seq-1", workerId: "agt_worker", file }), true);
  assert.equal(await photoBelongs(labeled, { botId: sonnet.id, messageId: "seq-1", workerId: "agt_worker", file }), false);
  // A record for another bot wins over a label.
  const contested = deps({ timelines, owners: { agt_worker: sonnet.id }, parents: { agt_worker: "agt_opus" } });
  assert.equal(await photoBelongs(contested, { botId: opus.id, messageId: "seq-1", workerId: "agt_worker", file }), false);
  // Unknown worker, and a photo the worker never showed.
  assert.equal(await photoBelongs(deps({ timelines }), { botId: opus.id, messageId: "seq-1", workerId: "agt_worker", file }), false);
  assert.equal(await photoBelongs(owned,
    { botId: opus.id, messageId: "seq-1", workerId: "agt_worker", file: "b".repeat(64) + ".png" }), false);
  // A user who pasted the path text doesn't make it a tool photo.
  const pasted = deps({ timelines: { agt_opus: [{ item: { type: "user_message", text: toolPhoto(file).item.text } }] } });
  assert.equal(await photoBelongs(pasted, { botId: opus.id, messageId: "seq-1", file }), false);
});

test("verification reads a bounded tail of one timeline", async () => {
  const limits = [];
  const old = toolPhoto(file);
  const filler = Array.from({ length: ORIGINAL_SCAN_ENTRIES }, () => ({ item: { type: "assistant_message", text: "hi" } }));
  const scoped = deps({ limits, timelines: { agt_opus: [old, ...filler] } });
  assert.equal(await photoBelongs(scoped, { botId: opus.id, messageId: "seq-1", file }), false);
  assert.deepEqual(limits, [ORIGINAL_SCAN_ENTRIES]);
});

test("photo-original serves only scoped originals and fails safe otherwise", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-bots-original-"));
  const uploads = join(dir, "uploads");
  const attachments = join(dir, "paseo-attachments");
  await mkdir(uploads);
  await mkdir(attachments);
  const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: "teal" } }).jpeg().toBuffer();
  const digest = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(attachments, digest + ".jpg"), bytes);
  const sent = { ...upload, size: bytes.length };
  await mkdir(join(uploads, sent.id));
  await writeFile(join(uploads, sent.id, sent.fileName), bytes);
  await writeFile(join(dir, "bots.json"), JSON.stringify([
    { ...opus, slug: "opus", name: "Opus", workspaceId: "wks_1" },
    { ...sonnet, slug: "sonnet", name: "Sonnet", workspaceId: "wks_2" },
  ]));
  const service = createBotService(Promise.resolve(dir), { photoUploadsDir: uploads, photoAttachmentsDir: attachments });
  t.after(async () => { service.dispose(); await rm(dir, { recursive: true, force: true }); });
  const timelines = {
    agt_opus: [userMessage("mac-1", [{ id: sent.id, fileName: sent.fileName }]), toolPhoto(digest + ".jpg")],
  };
  const paseo = { agents: { ref(id) {
    return {
      async refresh() { return null; },
      timeline: { async refetch(options) { assert.equal(options.limit, ORIGINAL_SCAN_ENTRIES); return { entries: timelines[id] ?? [] }; } },
    };
  } } };

  const mac = await service.handlePhotoOriginal({ id: opus.id, messageId: "mac-1", upload: sent }, paseo);
  assert.ok(Buffer.from(mac.photo.data, "base64").equals(bytes));
  const tool = await service.handlePhotoOriginal({ id: opus.id, messageId: "seq-9", file: digest + ".jpg" }, paseo);
  assert.equal(tool.photo.id, digest);
  for (const input of [
    { id: sonnet.id, messageId: "mac-1", upload: sent },
    { id: opus.id, messageId: "other", upload: sent },
    { id: opus.id, upload: sent },
    { id: sonnet.id, messageId: "seq-9", file: digest + ".jpg" },
    { id: opus.id, messageId: "seq-9", workerId: "agt_stranger", file: digest + ".jpg" },
  ]) {
    assert.deepEqual(await service.handlePhotoOriginal(input, paseo), { error: "PHOTO_UNAVAILABLE" });
  }
});
