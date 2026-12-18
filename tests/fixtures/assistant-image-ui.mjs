// Optional bridge to Bighelp's same-Mac-only UI fixture. It owns every byte and
// every timeline used by the real plugin service. No live data paths or agents.
import { mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createBotService } from "../../index.server.ts";
import { execFileSync } from "node:child_process";

export async function createImageFixture() {
  const id="11111111-1111-4111-8111-111111111111", agentId="fixture-agent";
  const dir=await realpath(await mkdtemp(join(tmpdir(),"nexus-output-ui-")));
  process.env.PASEO_HOME=dir;
  await writeFile(join(dir,"bots.json"),JSON.stringify([{id,agentId,slug:"fixture",name:"Fixture Bot",workspaceId:"fixture-workspace"}]));
  const service=createBotService(Promise.resolve(dir),{botsDir:dir,todoFile:join(dir,"todo.json"),imageExports:true});
  const agent={id:agentId,metadata:{"paseo-pets.pet-id":id},background:false,parentAgentId:null};
  const opened=await service.handleAgentOpenBefore({
    agentId,cwd:dir,purpose:"interactive",background:false,metadata:agent.metadata,systemPrompt:"",tools:[],
  });
  const tool=opened.tools.find(tool=>tool.name==="nexus_export_png");
  const paseo={agents:{ref:()=>({refresh:async()=>({agent})})}};
  const names=["one.png","two.png","three.png","missing.png"];
  return {
    id,names,
    async review() {
      const raster = color => sharp({create:{width:850,height:600,channels:3,background:color}}).png().toBuffer();
      const a = await raster("#af324c"), b = await raster("#3462bc");
      return [
        {type:"assistant_message",text:"Fixture capture.\n![Image](file:///fixture/paseo-attachments/" + "1".repeat(64) + ".png)\n![Image](file:///not-published/fixture.png)"},
        {type:"tool_call",callId:"fixture-review",name:"fixture.view",status:"completed",error:null,
          detail:{type:"unknown",input:null,output:{content:[{type:"text",text:"Tool capture follows."},
            {type:"image",mimeType:"image/png",data:b.toString("base64")},
            {type:"image",mimeType:"image/png",data:a.toString("base64")}]}}},
      ];
    },
    async publish(seq,index) {
      if(index===3) return "![Image](nexus-export://"+"0".repeat(32)+"/"+"0".repeat(64)+"/missing.png)";
      const bytes=await sharp({create:{width:850,height:600,channels:3,background:["#af324c","#309268","#3462bc"][index]}}).png().toBuffer();
      const command=await tool.execute({name:names[index]},{agent,paseo});
      if(command.isError) throw Error(command.text);
      const text=execFileSync("/bin/sh",["-c",command.text],{input:bytes,encoding:"utf8"}).trim();
      console.log("Fixture sender exported",seq,names[index]);
      return index === 1 ? `\n\n---\n\n${text}` : text;
    },
    async invoke(input,history) {
      const result=await service.handleAssistantImage(input,{agents:{ref(target){return {
        async refresh(){return {agent:{id:target,metadata:{"paseo-pets.pet-id":id}}};},
        timeline:{
        async refetch({direction,cursor,limit}) {
          if(target!==agentId||direction!=="before"||cursor.epoch!==agentId||limit!==1) throw Error("Wrong fixture scope");
          return {agentId,epoch:agentId,reset:false,staleCursor:false,gap:false,entries:history.filter(row=>row.seqStart===cursor.seq-1)};
        }
      }};}}});
      console.log("Fixture assistant image",input.seq,input.original?"original":"preview",result.error??"ok");
      return result;
    },
    async close(){service.dispose();await rm(dir,{recursive:true,force:true});}
  };
}
