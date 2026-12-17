import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createBotService } from "../index.server.ts";
import { assistantOutputKey, assistantOutputName, privateOutputDirectory, publishAssistantOutput } from "../server/assistant-output.ts";
import { createPhotoPreviewStore } from "../server/photo-previews.ts";

const id = "11111111-1111-4111-8111-111111111111";
const chatId = "22222222-2222-4222-8222-222222222222";
const agentId = "fixture-agent", epoch = "fixture-epoch";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
test("trusted publication is private, exact and cannot replace an earlier binding", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(),"nexus-publish-fixture-")));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const at = {botId:id,agentId,epoch,seq:23,name:"chart.png"};
  const png = await sharp({create:{width:24,height:16,channels:3,background:"blue"}}).png().toBuffer();
  await publishAssistantOutput(dir,at,png);
  await assert.rejects(() => publishAssistantOutput(dir,at,png),{code:"EEXIST"});
  assert.deepEqual(await readFile(join(dir,"assistant-output-v1",assistantOutputKey(at))),png);
  const reader = createPhotoPreviewStore(Promise.resolve(dir),Promise.resolve(dir));
  const slot = join(dir,"assistant-output-v1",assistantOutputKey(at));
  const read = () => reader.assistantOutput(at);
  // Even an agent rebind must not inherit another route's byte publication.
  assert.deepEqual(await reader.assistantOutput({...at,chatId}),{error:"PHOTO_UNAVAILABLE"});
  assert.deepEqual(await reader.assistantOutput({...at,botId:chatId}),{error:"PHOTO_UNAVAILABLE"});
  await link(slot,join(dir,"fixture-second-link"));
  assert.deepEqual(await read(),{error:"PHOTO_UNAVAILABLE"});
  await rm(join(dir,"fixture-second-link"));
  await writeFile(slot+".sha256","0".repeat(64),{mode:0o600});
  assert.deepEqual(await read(),{error:"PHOTO_UNAVAILABLE"});
  assert.equal(assistantOutputName("![Result](file:///mnt/data/chart.png)"),"chart.png");
  for (const ref of ["ordinary text","![Result](https://example.invalid/chart.png)","![Report](file:///mnt/data/notes.pdf)"]) {
    assert.equal(assistantOutputName(ref),null);
  }
  await chmod(join(dir,"assistant-output-v1"),0o755);
  assert.equal(await privateOutputDirectory(dir),null);
});
test("three published assistant fragments open their exact thumbnails and originals, even on an old page", async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "nexus-generated-fixture-")));
  const output = join(dir, "assistant-output-v1");
  await mkdir(output, { mode: 0o700 });
  await writeFile(join(dir, "bots.json"), JSON.stringify([{ id, agentId, slug:"fixture", name:"Fixture", workspaceId:"fixture-workspace" }]));
  const extra = "extra-agent";
  await writeFile(join(dir, "chats.json"), JSON.stringify({version:1,chats:[{chatId,botId:id,agentId:extra,workspaceId:"fixture-workspace",title:"Extra",state:"ready",createdAt:1,updatedAt:1}]}));
  const options = {botsDir:dir, todoFile:join(dir,"todo.json")};
  const service = createBotService(Promise.resolve(dir), {...options, trustedAssistantOutputs:true});
  const disabled = createBotService(Promise.resolve(dir), options);
  t.after(() => disabled.dispose());
  t.after(async () => { service.dispose(); await rm(dir,{recursive:true, force:true}); });
  const names = ["one.png", "two.png", "three.png", "missing.png"];
  let role = "assistant_message", pageAgent = agentId, owner = id, staleCursor = false;
  const paseo = { agents:{ ref(agent){ return {
    async refresh(){return {agent:{id:agent,metadata:{"paseo-pets.pet-id":owner,...(agent===extra?{"nexus-bots.chat-id":chatId}:{})}}};},
    timeline:{ async refetch(options){
    assert.equal(agent, pageAgent);
    assert.equal(options.direction, "before"); assert.equal(options.limit, 1);
    assert.equal(options.cursor.epoch,epoch);
    const history = Array.from({ length: 250 }, (_, seq) => ({
      seqStart: seq, seqEnd: seq,
      item: { type: role, text: names[seq] ? "![Image](file:///mnt/data/" + names[seq] + ")" : "Later fixture text." },
    }));
    return {agentId:pageAgent, epoch, staleCursor, reset:false,gap:false,
      entries: history.filter(row => row.seqEnd < options.cursor.seq).slice(-options.limit)};
  }}}; }}};
  for (const [seq,name] of names.slice(0,3).entries()) {
    const bytes = await sharp({create:{width:800, height:600, channels:3, background:["red","green","blue"][seq]}}).png().toBuffer();
    const key = digest(JSON.stringify([id,null,agentId,epoch,seq,name]));
    await writeFile(join(output,key),bytes,{mode:0o600});
    await writeFile(join(output,key+".sha256"),digest(bytes),{mode:0o600});
    const input = {id,agentId,epoch,seq};
    const preview = (await service.handleAssistantImage(input,paseo)).preview;
    assert.equal(preview.sourceName,name); assert.equal(preview.id,digest(bytes));
    assert.equal((await sharp(Buffer.from(preview.data,"base64")).metadata()).width,480);
    const {photo} = await service.handleAssistantImage({...input, original:preview.id},paseo);
    assert.equal(photo.fileName,name); assert.deepEqual(Buffer.from(photo.data,"base64"),bytes);
  }
  const input = {id,agentId,epoch,seq:0};
  const denied = {error:"PHOTO_UNAVAILABLE"};
  assert.deepEqual(await disabled.handleAssistantImage(input,paseo),denied);
  assert.deepEqual(await service.handleAssistantImage({...input,seq:3},paseo),denied);
  assert.deepEqual(await service.handleAssistantImage({...input,original:"0".repeat(64)},paseo),denied);
  assert.deepEqual(await service.handleAssistantImage({...input,id:chatId},paseo),denied);
  assert.deepEqual(await service.handleAssistantImage({...input,chatId},paseo),denied);
  owner=chatId;
  assert.deepEqual(await service.handleAssistantImage(input,paseo),denied);
  owner=id;
  role="user_message";
  assert.deepEqual(await service.handleAssistantImage(input,paseo),denied);
  role="assistant_message"; staleCursor=true;
  assert.deepEqual(await service.handleAssistantImage(input,paseo),denied);
  staleCursor=false; pageAgent=extra;
  assert.deepEqual(await service.handleAssistantImage({...input,agentId:extra,chatId},paseo),denied);
  const bytes = await sharp({create:{width:16,height:16,channels:3,background:"orange"}}).png().toBuffer();
  await publishAssistantOutput(dir,{botId:id,chatId,agentId:extra,epoch,seq:0,name:names[0]},bytes);
  assert.equal((await service.handleAssistantImage({...input,agentId:extra,chatId},paseo)).preview.id,digest(bytes));
  assert.deepEqual(await service.handleAssistantImage({...input,agentId:extra},paseo),denied);
});
