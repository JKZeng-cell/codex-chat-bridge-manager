import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { privateChannel, profileDirectory } from "../plugins/codex-chat-bridge/channel.mjs";
import { createSupervisor, ipcBase, probe, release } from "../plugins/codex-chat-bridge/lifecycle.mjs";
async function temporary(t) {
  const base=await fs.realpath(os.tmpdir()), dir=await fs.mkdtemp(path.join(base,"bridge-plugin-isolated-"));
  return {dir,async clean(){if(path.dirname(dir)===base && path.basename(dir).startsWith("bridge-plugin-isolated-")) await fs.rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:150});}};
}
test("Windows desktop prewarm recognizes the desktop host, not other apps or CLI workers", {skip:process.platform!=="win32"},async t=>{
  const tmp=await temporary(t); t.after(tmp.clean);
  const out=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-File",path.resolve(import.meta.dirname,"../scripts/fixtures/verify-desktop-edge.ps1"),
    "-Profile",tmp.dir,"-Follower",path.resolve(import.meta.dirname,"../plugins/codex-chat-bridge/windows/follow.ps1")],{encoding:"utf8",windowsHide:true,timeout:30000});
  assert.match(out,/desktop : tools-unavailable/);
});
test("runtime is scoped to CODEX_HOME and never started by a robot child or for an occupied pipe", async()=>{
  const home=os.tmpdir(), env={CODEX_HOME:home,CODEX_CHAT_BRIDGE_PROFILE:"desktop-profile",APPDATA:"other"};
  assert.equal(profileDirectory(env),path.join(home,"plugin-data","codex-chat-bridge"));
  assert.throws(()=>profileDirectory({CODEX_HOME:"relative"}));
  for(const [initial,extra,expected] of [["ready",{},"ready"],["occupied",{},"occupied"],["offline",{CODEX_CHAT_BRIDGE_AUTOSTART:"0"},"offline"],["offline",{CODEX_CHAT_BRIDGE_CHILD:"1"},"disabled"]]){
    const s=createSupervisor({env:{...env,...extra},channel: async()=>({}),inspect:async()=>initial,start:assert.fail}); assert.equal((await s.ensure()).state,expected);
  }
  let count=0;
  const s=createSupervisor({env,channel:async()=>({}),inspect:async()=>count?"ready":"offline",start:async()=>{count++;},delay:async()=>{}});
  await Promise.all(Array.from({length:8},()=>s.ensure())); assert.equal(count,1);
});
test("two independent plugin profiles coexist with a desktop endpoint; no shared credentials, TCP traffic or duplicate receiver", {timeout:30000},async t=>{
  const tmp=await temporary(t), desktop=http.createServer((req,res)=>{hits++;res.writeHead(200).end("desktop");});
  let hits=0; desktop.listen(0,"127.0.0.1"); await once(desktop,"listening");
  const profiles=["a","b"].map(id=>profileDirectory({CODEX_HOME:path.join(tmp.dir,id)}));
  const channels=await Promise.all(profiles.map(p=>privateChannel(p)));
  assert.notEqual(channels[0].socketPath,channels[1].socketPath);
  const children=[];
  t.after(async()=>{
    for(const p of children) if(p.exitCode===null && p.signalCode===null)p.kill();
    await Promise.all(children.map(p=>p.closed)); await new Promise(ok=>desktop.close(ok)); await tmp.clean();
  });
  function launch(i) {
    const p=spawn(process.execPath,[path.resolve(import.meta.dirname,"../plugins/codex-chat-bridge/engine/host.mjs"),"--profile",profiles[i]],{
      env:{...process.env,CODEX_HOME:path.join(tmp.dir,i===0?"a":"b"),CODEX_CHAT_BRIDGE_CODEX_BIN:process.execPath,
        FEISHU_APP_ID:"desktop-fixture", FEISHU_APP_SECRET:"fixture-only",CODEX_CHAT_BRIDGE_URL:"http://127.0.0.1:"+desktop.address().port},
      stdio:["ignore","ignore","pipe"],windowsHide:true});
    children.push(p); p.closed=once(p,"close").then(([c])=>c);p.tail="";p.stderr.on("data",v=>{p.tail=(p.tail+v).slice(-1800);});return p;
  }
  const a=launch(0), b=launch(1);
  for(const [i,p] of [a,b].entries()){
    for(let n=0;n<90;n++){if(p.exitCode!==null)assert.fail(p.tail);if(await probe(channels[i])==="ready")break;await delay(75);}
    assert.equal(await probe(channels[i]),"ready",p.tail);
  }
  const duplicate=launch(0); assert.equal(await duplicate.closed,0,duplicate.tail);
  const bots=async i=>(await (await channels[i].fetcher(ipcBase+"/api/system/status")).json()).services;
  assert.equal((await bots(0)).length,0); assert.equal((await bots(1)).length,0);
  const saved=await channels[0].fetcher(ipcBase+"/api/bots",{method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({id:"only-a",name:"fixture A",platform:"wecom",appId:"demo",appSecret:"synthetic",autoStart:false})});
  await saved.arrayBuffer(); assert.ok(saved.ok); assert.equal((await bots(0)).length,1);assert.equal((await bots(1)).length,0);
  const denied=await new Promise((ok,bad)=>http.get({socketPath:channels[0].socketPath,path:"/api/system/status",headers:{Host:"127.0.0.1"}},r=>{r.resume();ok(r.statusCode);}).on("error",bad));
  assert.equal(denied,403);
  assert.equal(await release(profiles[0]),"released"); assert.equal(await a.closed,0);assert.equal(await probe(channels[1]),"ready");
  assert.equal(await release(profiles[1]),"released"); assert.equal(await b.closed,0); assert.equal(hits,0);
});
