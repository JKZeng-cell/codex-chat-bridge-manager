// Exercise the real legacy receiver and the new shipping ZIP with a throwaway
// profile and offline-only bots. Neither this script nor its children use the operator's profile.
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {once} from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {setTimeout as wait} from "node:timers/promises";
const [before,after]=process.argv.slice(2).map(p=>path.resolve(p));
const temp=await fs.realpath(os.tmpdir()),root=await fs.mkdtemp(path.join(temp,"bridge-handoff-fixture-"));
const env={...process.env,CODEX_HOME:path.join(root,"profile"),CODEX_CHAT_BRIDGE_CHILD:"0",CODEX_CHAT_BRIDGE_AUTOSTART:"1",CODEX_CHAT_BRIDGE_CODEX_BIN:process.execPath};
const pkg="plugins/codex-chat-bridge", tar=path.join(process.env.SystemRoot,"System32","tar.exe");
let lifecycle,profile,old,oldClosed;
try {
  for(const [zip,sub,files] of [[before,"old",["engine/host.mjs"]],[after,"next",["lifecycle.mjs","channel.mjs","restore-plan.mjs",".codex-plugin/plugin.json","engine/host.mjs"]]]) {
    const dir=path.join(root,sub);await fs.mkdir(dir);
    execFileSync(tar,["-xf",zip,"-C",dir,...files.map(p=>pkg+"/"+p)],{windowsHide:true});
  }
  const installed=path.join(root,"next",pkg);
  lifecycle=await import(pathToFileURL(path.join(installed,"lifecycle.mjs")));
  const {privateChannel}=await import(pathToFileURL(path.join(installed,"channel.mjs")));
  profile=lifecycle.profileDirectory(env);const channel=await privateChannel(profile);
  old=spawn(process.execPath,[path.join(root,"old",pkg,"engine/host.mjs"),"--profile",profile],{env,cwd:root,stdio:"ignore",windowsHide:true});
  oldClosed=once(old,"close");
  for(let n=0;n<100 && await lifecycle.probe(channel)!=="ready";n++){assert.equal(old.exitCode,null);await wait(80);}
  assert.equal(await lifecycle.probe(channel),"ready");
  const api=(route,opts={})=>channel.fetcher(lifecycle.ipcBase+route,{...opts,signal:AbortSignal.timeout(5000)});
  assert.equal((await (await api("/runtime/identity")).json()).version,undefined);
  for(const id of ["one","two"]){
    const r=await api("/api/bots",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({id,name:id,platform:"wecom",
      appId:"fixture-"+id,appSecret:"test-only",autoStart:false})});assert.equal(r.status,200);await r.arrayBuffer();
  }
  const file=path.join(profile,"state","manager","bots.json"), original=await fs.readFile(file);
  const result=await lifecycle.upgrade(env);assert.equal(result.state,"ready");assert.equal(result.changed,true);
  assert.equal(result.previouslyListening,0);assert.deepEqual(await oldClosed,[0,null]);
  assert.equal((await (await api("/runtime/identity")).json()).version,result.version);
  assert.deepEqual(await fs.readFile(file),original);
  const rows=(await (await api("/api/system/status")).json()).services;
  assert.equal(rows.length,2);assert.ok(rows.every(r=>r.service.state==="stopped"));
  assert.equal((await lifecycle.upgrade(env)).changed,false);
  console.log(JSON.stringify({legacy:path.basename(before),updated:result.version,gracefulExit:true,bindingsUnchanged:true,offlineStayedOffline:true,idempotent:true}));
} finally {
  try {if(profile)await lifecycle.release(profile);} finally {
    if(old && old.exitCode===null && old.signalCode===null){old.kill();await oldClosed;}
    if(path.dirname(root)===temp && path.basename(root).startsWith("bridge-handoff-fixture-")) await fs.rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:180});
  }
}
