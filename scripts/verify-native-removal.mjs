// Run Codex's native approval and sidebar tool routes against disposable offline bots only.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {peer} from "./verify-plugin.mjs";
import {createSupervisor,ipcBase,profileDirectory,release} from "../plugins/codex-chat-bridge/lifecycle.mjs";
import {panelURI} from "../plugins/codex-chat-bridge/panel-resource.mjs";
const temp=await fs.realpath(os.tmpdir()),stage=await fs.mkdtemp(path.join(temp,"bridge-native-removal-"));
const env={...process.env,CODEX_HOME:stage,CODEX_CHAT_BRIDGE_CHILD:"0",CODEX_CHAT_BRIDGE_AUTOSTART:"1",CODEX_CHAT_BRIDGE_CODEX_BIN:process.execPath};
const cwd=path.resolve(import.meta.dirname,".."), bin=process.env.CODEX_NATIVE_BIN || (process.platform==="win32"?"codex.exe":"codex");
const profile=profileDirectory(env), ids=[randomUUID(),randomUUID()];let cli;
try {
  for(const args of [["plugin","marketplace","add","."],["plugin","add","codex-chat-bridge@codex-chat-bridge-local"]])
    execFileSync(bin,args,{cwd,env,windowsHide:true,timeout:30000,stdio:"pipe"});
  const supervisor=createSupervisor({env});assert.equal((await supervisor.ensure()).state,"ready");
  const status=async()=> (await (await supervisor.fetcher(ipcBase+"/api/system/status")).json()).services;
  assert.equal((await status()).length,0);
  for(const id of ids) {
    const saved=await supervisor.fetcher(ipcBase+"/api/bots",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({id,name:"Native QA "+id,platform:"wecom",appId:"test-"+id,appSecret:"fictional-only",autoStart:false})});
    assert.equal(saved.status,200);await saved.arrayBuffer();
  }
  const confirmations=[];cli=peer(bin,["app-server","--stdio"],{cwd,env},method=>confirmations.push(method));
  await cli.request("initialize",{clientInfo:{name:"fixture_removal",version:"1"},capabilities:{experimentalApi:true}});cli.notify("initialized");
  const {thread}=await cli.request("thread/start",{cwd,ephemeral:true,sandbox:"read-only",approvalPolicy:"on-request"});
  const rpc=(name,args,sidebar=false)=>cli.request("mcpServer/tool/call",{threadId:thread.id,server:"chat-bridge",tool:name,arguments:args,
    ...(sidebar?{mcpAppScope:{originResourceUri:panelURI}}:{})});
  const overview=r=>(r._meta??r.meta)?.["chat-bridge/directory"];
  const view=await rpc("bridge_panel_directory",{action:"prepare",preferences:true},true);
  const shown=await rpc("bridge_panel_directory",{action:"show",ticket:overview(view).ticket},true);
  assert.deepEqual(shown.content,[]); assert.equal(overview(shown).bots.length,2);
  assert.deepEqual(overview(shown).bots[0].preferences,{memory:true,autoStart:false});
  assert.doesNotMatch(JSON.stringify(shown),/fictional-only|allowedUserIds|allowedChatIds|preferredSkills/);
  await rpc("bridge_panel_directory",{action:"close",ticket:overview(shown).ticket},true);
  assert.equal(confirmations.includes("mcpServer/elicitation/request"),false);
  const scope=(await status()).find(row=>row.bot.id===ids[0]).bot;
  const settings=r=>{assert.deepEqual(r.content,[]);return (r._meta??r.meta)["chat-bridge/settings"];};
  const access=settings(await rpc("bridge_panel_read",{botId:scope.id,section:"access"},true));
  const remote=settings(await rpc("bridge_panel_read",{botId:scope.id,section:"remote"},true));
  assert.equal(remote.eligible,false);assert.equal(remote.enabled,false);
  assert.doesNotMatch(JSON.stringify(remote),/fictional-only|allowedUserIds|allowedChatIds/);
  assert.deepEqual(access.allowedUserIds,[]);
  const changes={botId:scope.id,revision:scope.updatedAt,memory:false,sandbox:"workspace-write",allowedUserIds:["fictional-user"]};
  const previewSettings=settings(await rpc("bridge_settings_prepare",changes,true));
  assert.equal((await status())[0].bot.sessionThreadsEnabled,true);
  const applied=settings(await rpc("bridge_settings_apply",{ticket:previewSettings.ticket},true));
  assert.equal(applied.saved,true);assert.equal(applied.connection.memory,false);
  const persisted=(await status()).find(row=>row.bot.id===scope.id).bot;
  assert.deepEqual(persisted.allowedOpenIds,["fictional-user"]);assert.equal(persisted.sandbox,"workspace-write");
  assert.equal(confirmations.includes("mcpServer/elicitation/request"),false);
  const restricted=await rpc("bridge_connections",{botId:ids[0]});assert.equal(restricted.isError,true);
  const declined=await rpc("bridge_remove",{botId:ids[0]});assert.equal(declined.isError,true);assert.ok(confirmations.includes("mcpServer/elicitation/request"));
  assert.equal((await status()).length,2);
  const data=r=>(r._meta??r.meta)?.["chat-bridge/removal"];
  const preview=await rpc("bridge_remove_preview",{botId:ids[0]},true);
  assert.deepEqual(preview.content,[]);assert.equal(data(preview).botId,ids[0]);
  const done=await rpc("bridge_remove_confirm",{ticket:data(preview).ticket},true);
  assert.deepEqual(done.content,[]);assert.deepEqual(data(done),{removed:true,botId:ids[0]});
  const remaining=await status();assert.deepEqual(remaining.map(row=>row.bot.id),ids.slice(1));
  console.log(JSON.stringify({nativeOverviewWithoutSecondPrompt:true,protectedReadStillGated:true,nativeSidebarRemoval:true,nativeDeclinePreservedBinding:true,onlyFictionalTargetRemoved:true}));
} finally {
  cli?.close();
  await release(profile);
  if(path.dirname(stage)===temp && path.basename(stage).startsWith("bridge-native-removal-")) await fs.rm(stage,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
