// Optional bridge to Bighelp's same-Mac-only UI fixture. It owns every byte and
// every timeline used by the real plugin service. No live data paths or agents.
import { mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createBotService } from "../../index.server.ts";
import { publishAssistantOutput } from "../../server/assistant-output.ts";

export async function createImageFixture() {
  const id="11111111-1111-4111-8111-111111111111", agentId="fixture-agent";
  const dir=await realpath(await mkdtemp(join(tmpdir(),"nexus-output-ui-")));
  process.env.PASEO_HOME=dir;
  await writeFile(join(dir,"bots.json"),JSON.stringify([{id,agentId,slug:"fixture",name:"Fixture Bot",workspaceId:"fixture-workspace"}]));
  const service=createBotService(Promise.resolve(dir),{botsDir:dir,todoFile:join(dir,"todo.json"),trustedAssistantOutputs:true});
  const names=["one.png","two.png","three.png","missing.png"];
  return {
    id,names,
    async publish(seq,index) {
      if(index===3) return;
      const bytes=await sharp({create:{width:850,height:600,channels:3,background:["#af324c","#309268","#3462bc"][index]}}).png().toBuffer();
      await publishAssistantOutput(dir,{botId:id,agentId,epoch:agentId,seq,name:names[index]},bytes);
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
