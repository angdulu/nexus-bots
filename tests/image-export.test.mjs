import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, mkdtemp, open, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createBotService } from "../index.server.ts";

const id = "11111111-1111-4111-8111-111111111111";
const chatId = "22222222-2222-4222-8222-222222222222";
const agentId = "main", epoch = "fixture";
const main = { id, agentId, epoch, seq: 7 };
const extra = { ...main, chatId, agentId: "extra" };
const denied = { error: "PHOTO_UNAVAILABLE" };
const send = (command, input) => execFileSync("/bin/sh", ["-c", command], {
  input, encoding: "utf8", stdio: "pipe",
}).trim();

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "nexus-'export-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "bots.json"), JSON.stringify([{ id, agentId, slug:"fixture", name:"Fixture", workspaceId:"w" }]));
  await writeFile(join(dir, "chats.json"), JSON.stringify({ version:1, chats:[
    { chatId, botId:id, agentId:extra.agentId, workspaceId:"w", title:"Extra", state:"ready", createdAt:1, updatedAt:1 },
  ] }));
  function start(imageExports = true) {
    const service = createBotService(Promise.resolve(dir), { imageExports, botsDir:dir, todoFile:join(dir,"todo.json") });
    t.after(() => service.dispose());
    return service;
  }
  const service = start();
  const state = { text:"", type:"assistant_message", seq:main.seq, seqEnd:main.seq, owner:id, parent:null };
  const agent = target => ({ id:target, background:false, parentAgentId:state.parent, metadata:{
    "paseo-pets.pet-id":state.owner, ...(target === extra.agentId ? { "nexus-bots.chat-id":chatId } : {}),
  } });
  const paseo = { agents:{ ref(target) { return {
    async refresh() { return { agent:agent(target) }; },
    timeline:{ async refetch({ cursor }) {
      assert.equal(cursor.seq, main.seq+1);
      return { agentId:target, epoch, entries:[{ seqStart:state.seq, seqEnd:state.seqEnd ?? state.seq, item:{ type:state.type, text:state.text } }] };
    } },
  }; } } };
  const open = async s => (await s.handleAgentOpenBefore({
    agentId, cwd:dir, purpose:"interactive", background:false, metadata:agent(agentId).metadata, systemPrompt:"", tools:[],
  })).tools.find(tool => tool.name === "nexus_export_png");
  const tool = await open(service);
  const issue = (target = agentId, input = { name:"screen.png" }) => tool.execute(input, { agent:agent(target), paseo });
  const read = (input = main, s = service) => s.handleAssistantImage(input, paseo);
  const png = await sharp({ create:{ width:900, height:600, channels:3, background:"green" } }).png().toBuffer();
  return { dir, outbox:join(dir,"image-outbox-v1"), state, issue, read, start, open, png };
}

test("tool → stdin sender → exact assistant fragment → thumbnail and original across restart", async t => {
  const { state, issue, read, start, open, png } = await setup(t);
  const disabled = start(false);
  assert.equal(await open(disabled), undefined);
  const command = (await issue()).text;
  const text = state.text = send(command, png);
  assert.throws(() => send(command, png));
  const { preview } = await read();
  assert.equal(preview.id, createHash("sha256").update(png).digest("hex"));
  assert.equal((await sharp(Buffer.from(preview.data,"base64")).metadata()).width, 480);
  const original = { ...main, original:preview.id };
  assert.deepEqual(Buffer.from((await read(original, start())).photo.data,"base64"), png);
  assert.deepEqual(await read(main, disabled), denied);
  assert.deepEqual(await read({ ...main, original:"0".repeat(64) }), denied);
  assert.deepEqual(await read({ ...main, epoch:"wrong" }), denied);
  assert.deepEqual(await read({ ...main, chatId }), denied);
  assert.deepEqual(await read(extra), denied);
  assert.deepEqual(await read({ ...extra, original:preview.id }), denied);
  state.text = send((await issue(extra.agentId)).text, png);
  assert.equal((await read(extra)).preview.id, preview.id);
  assert.deepEqual(await read(original), denied);
  for (const bad of [text + " caption", text + "\n" + text, text.replace("screen","other"),
    text.replace("screen","../screen"), "![Image](file:///mnt/data/screen.png)"]) {
    state.text = bad;
    assert.deepEqual(await read(original), denied);
  }
  state.text = text;
  state.type = "user_message";
  assert.deepEqual(await read(original), denied);
  state.type = "assistant_message";
  state.seq++;
  assert.deepEqual(await read(original), denied);
  state.seq--;
  state.owner = chatId;
  assert.deepEqual(await read(original), denied);
  assert.equal((await issue()).isError, true);
  state.owner = id;
  state.parent = "worker-parent";
  assert.deepEqual(await read(original), denied);
  assert.equal((await issue()).isError, true);
});

test("outbox rejects forged routes, traversal, links, replacement, oversize and corrupt PNG", async t => {
  const { dir, outbox, state, issue, read, png } = await setup(t);
  for (const bad of [{ name:"../a.png" }, { name:"a.png", agentId }, { name:"a.jpg" }, { name:"/a.png" }])
    assert.equal((await issue(agentId, bad)).isError, true);
  assert.equal((await issue("unknown")).isError, true);
  const cmd = (await issue()).text;
  assert.throws(() => send(cmd, Buffer.from("not an image")));
  assert.throws(() => send(cmd, Buffer.concat([png, Buffer.alloc(8388608)])));
  state.text = send(cmd, png);
  const original = { ...main, original:(await read()).preview.id };
  const path = join(outbox, (await readdir(outbox))[0]);
  const copy = join(dir, "copy");
  await link(path, copy);
  assert.deepEqual(await read(original), denied);
  await rm(path);
  await symlink(copy, path);
  assert.deepEqual(await read(original), denied);
  await rm(path);
  await writeFile(path, png.subarray(0, 32), { mode:0o600 });
  assert.deepEqual(await read(original), denied);
  await writeFile(path, Buffer.alloc(8388609));
  assert.deepEqual(await read(), denied);
  assert.throws(() => send(cmd, png.subarray(0, 32)));
  const huge = Buffer.from(png);
  huge.writeUInt32BE(100000, 16);
  assert.throws(() => send(cmd, huge));
  const corrupt = Buffer.from(png);
  corrupt.fill(0, 32, corrupt.length - 12);
  state.text = send((await issue()).text, corrupt);
  assert.deepEqual(await read(), denied);
  await chmod(outbox, 0o755);
  assert.equal((await issue()).isError, true);
  await chmod(outbox, 0o700);
  const pending = (await issue()).text;
  await rename(outbox, outbox+"-old");
  await symlink(outbox+"-old", outbox);
  assert.throws(() => send(pending, png));
  assert.equal((await issue()).isError, true);
  assert.deepEqual(await read(), denied);
});

test("a replacement after opening the file invalidates the read even for identical bytes", async t => {
  const { outbox, state, issue, read, png } = await setup(t);
  state.text = send((await issue()).text, png);
  const path = join(outbox, (await readdir(outbox))[0]);
  const sample = await open(path, "r");
  const proto = Object.getPrototypeOf(sample);
  await sample.close();
  const readBytes = proto.read;
  let swapped = false;
  t.mock.method(proto, "read", async function(...args) {
    const result = await readBytes.apply(this, args);
    if (!swapped && args[0]?.length === png.length) {
      swapped = true;
      await rename(path, path + "-previous");
      await writeFile(path, png, { mode:0o600 });
    }
    return result;
  });
  assert.deepEqual(await read(), denied);
  assert.equal(swapped, true);
});

test("coalesced assistant row with leading separator serves preview, original and blocks cross-chat", async t => {
  const { state, issue, read, start, png } = await setup(t);
  const text = send((await issue()).text, png);
  state.seqEnd = main.seq + 16;
  state.text = `\n\n---\n\n${text}`;
  const { preview } = await read();
  assert.equal(preview.id, createHash("sha256").update(png).digest("hex"));
  assert.deepEqual(Buffer.from((await read({ ...main, original: preview.id }, start())).photo.data, "base64"), png);
  assert.deepEqual(await read(extra), denied);
  assert.deepEqual(await read({ ...extra, original: preview.id }), denied);
  state.text = `\n\n---\n\n${text} caption`;
  assert.deepEqual(await read(), denied);
  state.text = `\n\n---\n\n${text}`;
  state.seq = main.seq - 1;
  assert.deepEqual(await read(), denied);
});
