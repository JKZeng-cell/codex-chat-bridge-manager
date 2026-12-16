// Verify the shipping ZIP outside the checkout, with an empty Codex profile and no Electron on PATH.
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { peer } from "./verify-plugin.mjs";
const zip=path.resolve(process.argv[2]), temp=await fs.realpath(os.tmpdir()), stage=await fs.mkdtemp(path.join(temp,"codex-standalone-zip-"));
const tar=path.join(process.env.SystemRoot,"System32","tar.exe"), pkg=path.join(stage,"plugins","codex-chat-bridge");
const env={...process.env,CODEX_HOME:path.join(stage,"codex-home"),PATH:path.join(process.env.SystemRoot,"System32"),
  CODEX_CHAT_BRIDGE_CODEX_BIN:process.execPath,CODEX_CHAT_BRIDGE_CHILD:"0",CODEX_CHAT_BRIDGE_AUTOSTART:"1"};
let conn,lifecycle;
try {
  const files=execFileSync(tar,["-tf",zip],{encoding:"utf8",windowsHide:true}).trim().split(/\r?\n/);
  for(const f of files) assert.ok(!/^(?:\/|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)|(?:^|\/)(?:ipc\.key|\.env|state|runs|node_modules|app\.asar|electron\.exe|CodexChatBridgeManager\.exe)(?:\/|$)/i.test(f) && !f.includes("\\"),f);
  execFileSync(tar,["-xf",zip,"-C",stage],{windowsHide:true});
  lifecycle=await import(pathToFileURL(path.join(pkg,"lifecycle.mjs")).href);
  conn=peer(process.execPath,[path.join(pkg,"server.mjs")],{env,cwd:pkg});
  await conn.request("initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"offline-zip-smoke",version:"1"}});
  const status=await conn.request("tools/call",{name:"bridge_status",arguments:{}});
  assert.equal(status.isError,undefined); const {origin,bots,quickPrivateChat}=JSON.parse(status.content[0].text);
  assert.equal(quickPrivateChat,true);assert.equal(JSON.parse(status.content[0].text).recoverPrivateChat,true);
  assert.equal(origin,"codex-plugin-ipc");assert.equal(bots,0);
  const manifest=JSON.parse(await fs.readFile(path.join(pkg,".codex-plugin","plugin.json"),"utf8"));
  const live=JSON.parse(status.content[0].text);assert.equal(live.runtimeVersion,manifest.version);assert.equal(live.removeBot,true);
  assert.equal(live.desktopMode,true);assert.equal(live.desktopEligible,0);
  const directory=args=>conn.request("tools/call",{name:"bridge_panel_directory",arguments:args});
  const offered=await directory({action:"prepare"});
  assert.deepEqual(offered.content,[]);
  const shown=await directory({action:"show",ticket:offered._meta["chat-bridge/directory"].ticket});
  assert.deepEqual(shown.content,[]); assert.equal(shown.structuredContent,undefined);
  const overview=shown._meta["chat-bridge/directory"]; assert.deepEqual(overview.bots,[]);
  const closed=await directory({action:"close",ticket:overview.ticket}); assert.equal(closed._meta["chat-bridge/directory"].closed,true);
  assert.equal((await directory({action:"refresh",ticket:overview.ticket})).isError,true);
  const prepared=await conn.request("tools/call",{name:"bridge_pair_prepare",arguments:{action:"create",mode:"quick",platform:"feishu"}});
  assert.deepEqual(prepared.content,[]); assert.match(prepared._meta["chat-bridge/pairing"].ticket,/^[A-Za-z0-9_-]{32}$/);
  const items=(await conn.request("resources/list")).resources;
  assert.equal(items.length,1); assert.ok((await conn.request("resources/read",{uri:items[0].uri})).contents[0].text.includes("插件专属数据"));
  for(const [bin,arg] of [["lark-cli.exe","--version"],["wecom-cli.exe","--version"],["dws.exe","version"]]){
    const answer=execFileSync(path.join(pkg,"engine","tools",bin),[arg],{cwd:stage,windowsHide:true,timeout:10000,encoding:"utf8",env:{
      ...env,HOME:stage,USERPROFILE:stage,APPDATA:stage,LOCALAPPDATA:stage,LARKSUITE_CLI_CONFIG_DIR:path.join(stage,"lark-config")}});
    assert.match(answer,/\d+\.\d+/);
  }
  console.log(JSON.stringify({zip:path.basename(zip),files:files.filter(f=>!f.endsWith("/")).length,standalone:true,privateDirectory:true,origin,bots,platformClis:3}));
} finally {
  conn?.close(); if(lifecycle) await lifecycle.release(lifecycle.profileDirectory(env));
  if(path.dirname(stage)===temp && path.basename(stage).startsWith("codex-standalone-zip-")) await fs.rm(stage,{recursive:true,force:true,maxRetries:10,retryDelay:200});
}
