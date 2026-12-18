import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { createBotService } from "../index.server.ts";

const id = "11111111-1111-4111-8111-111111111111", other = "22222222-2222-4222-8222-222222222222";
const base = { id,agentId:"main",epoch:"test",seq:22 };
const denied = {error:"PHOTO_UNAVAILABLE"};
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(),"nexus-tool-fixture-")));
  await writeFile(join(dir,"bots.json"), JSON.stringify([{id,agentId:"main",slug:"fixture",name:"Test",workspaceId:"local"}]));
  await writeFile(join(dir,"worker-ownership.json"), JSON.stringify({child:{
    workerId:"child",botId:id,originParentAgentId:"main",createdAt:1,updatedAt:1,detachedAt:null,
  }}));
  const service = createBotService(Promise.resolve(dir),{botsDir:dir,todoFile:join(dir,"todo.json"),photoAttachmentsDir:dir});
  t.after(async () => {service.dispose(); await rm(dir,{recursive:true,force:true});});
  const f = { row:{seqStart:22,seqEnd:26,item:null}, owner:id, parent:"main" };
  const paseo = {agents:{ref:agent=>({
    refresh:async()=>({agent:{id:agent,metadata:{"paseo-pets.pet-id":f.owner},parentAgentId:agent==="child"?f.parent:null}}),
    timeline:{refetch:async({direction,limit,cursor})=>{
      assert.equal(direction,"before"); assert.equal(limit,1);
      return {agentId:agent,epoch:"test",reset:false,staleCursor:false,gap:false,
        entries:cursor.seq===23?[f.row]:[]};
    }},
  })}};
  return Object.assign(f,{dir,read:input=>service.handleAssistantImage({...base,...input},paseo)});
}

test("typed formats require matching row, agent, chat and connected worker; digest paths alone are not authority",async t=>{
  const f=await fixture(t);
  for(const fmt of ["png","jpeg","gif","webp"]){
    const bytes=await sharp({create:{width:90,height:80,channels:3,background:"orange"}})[fmt]().toBuffer();
    const name=digest(bytes)+"."+fmt; await writeFile(join(f.dir,name),bytes);
    const q={toolBlock:0,toolCallId:"fixture"};
    f.row.item={type:"tool_call",name:"fixture",callId:"fixture",status:"completed",
      detail:{type:"unknown",output:{content:[{type:"image",mimeType:"image/"+fmt,data:bytes.toString("base64")}]}}};
    assert.equal((await f.read(q)).preview.id,digest(bytes));
    assert.deepEqual(Buffer.from((await f.read({...q,original:digest(bytes)})).photo.data,"base64"),bytes);
    assert.equal((await f.read({...q,worker:true,agentId:"child"})).preview.id,digest(bytes));
    assert.deepEqual(await f.read({...q,worker:true,agentId:"unknown-worker"}),denied);
    assert.deepEqual(await f.read({...q,chatId:other}),denied);
    assert.deepEqual(await f.read({...q,seq:23}),denied);
    assert.deepEqual(await f.read({...q,original:"0".repeat(64)}),denied);
    f.parent="other-parent"; assert.deepEqual(await f.read({...q,worker:true,agentId:"child"}),denied); f.parent="main";
    f.row.item={type:"assistant_message",text:"![Image](file:///fixture/paseo-attachments/"+name+")"};
    assert.deepEqual(await f.read({materialized:name}),denied);
    assert.deepEqual(await f.read(q),denied);
  }
});

test("typed result image block preserves exact call, index, digest and bytes",async t=>{
  const f=await fixture(t);
  const bytes=await sharp({create:{width:60,height:40,channels:3,background:"green"}}).png().toBuffer();
  const data=bytes.toString("base64"), callId="fixture-call";
  const block={type:"image",mimeType:"image/png",data};
  f.row.item={type:"tool_call",callId,name:"fixture.view",status:"completed",
    detail:{type:"unknown",output:{content:[{type:"text",text:"One"},block,block]}}};
  for(const index of [1,2]){
    const q={toolBlock:index,toolCallId:callId};
    assert.equal((await f.read(q)).preview.id,digest(bytes));
    assert.equal((await f.read({...q,original:digest(bytes)})).photo.data,data);
    assert.deepEqual(await f.read({...q,id:other}),denied);
    assert.deepEqual(await f.read({...q,toolCallId:"other"}),denied);
    assert.deepEqual(await f.read({...q,toolBlock:0}),denied);
    assert.deepEqual(await f.read({...q,materialized:digest(bytes)+".png"}),denied);
  }
});

test("do not return a preview when original dimensions exceed the iOS viewer limit",async t=>{
  const f=await fixture(t);
  const data=(await sharp({create:{width:4097,height:10,channels:3,background:"purple"}}).png().toBuffer()).toString("base64");
  f.row.item={type:"tool_call",name:"fixture",callId:"fixture",status:"completed",
    detail:{type:"unknown",output:{content:[{type:"image",mimeType:"image/png",data}]}}};
  assert.deepEqual(await f.read({toolBlock:0,toolCallId:"fixture"}),denied);
});
