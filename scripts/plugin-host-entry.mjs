import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { privateChannel, profileDirectory } from "../plugins/codex-chat-bridge/channel.mjs";
import { loadManagerConfig } from "../src/config.js";
import { createManagerServer } from "../src/managerServer.js";
import {createPluginCodexResolver} from "../src/pluginCodexExecutable.js";
import {checkNativeChat} from "../src/nativeChat.js";
import manifest from "../plugins/codex-chat-bridge/.codex-plugin/plugin.json" with {type:"json"};
import { checkedKeys, connectionKey } from "../plugins/codex-chat-bridge/restore-plan.mjs";

const { values }=parseArgs({options:{ profile:{type:"string"} }});
const profile=profileDirectory();
if (values.profile!==profile) throw new Error("This runtime only uses its own Codex plugin profile");
const handoff=process.env.CODEX_CHAT_BRIDGE_UPGRADE_HANDOFF;
delete process.env.CODEX_CHAT_BRIDGE_UPGRADE_HANDOFF;
const restore=handoff === undefined ? null : checkedKeys(JSON.parse(handoff));
const channel=await privateChannel(profile);
const state=path.join(profile,"state"), workdir=path.join(profile,"workspace"), logs=path.join(profile,"runs");
for (const dir of [state,workdir,logs]) await fs.mkdir(dir,{recursive:true,mode:0o700});
process.chdir(profile);
const exists=async p=>{try{return (await fs.stat(p)).isFile();}catch{return false;}};
const c=loadManagerConfig();
const binName=process.platform==="win32"?"codex.exe":"codex";
const tools=path.join(import.meta.dirname,"tools"), win=process.platform==="win32" && process.arch==="x64";
const lark=win && await exists(path.join(tools,"lark-cli.exe")) ? path.join(tools,"lark-cli.exe") : c.cli.bin;
c.manager={host:"127.0.0.1",port:0};
c.feishu={...c.feishu,appId:"",appSecret:"",cliBin:lark};
c.cli={...c.cli,bin:lark,configDir:path.join(state,"lark-cli")};
c.codex={...c.codex,nativeChats:true,cliBin:binName,cliMode:"global",resolveExecutable:createPluginCodexResolver(),workdir};
c.runtime={...c.runtime,stateDir:state,logDir:logs,managerStateDir:path.join(state,"manager"),botsStateDir:path.join(state,"bots"),
  feishuAttachmentDir:path.join(state,"attachments"),sessionThreadStorePath:path.join(state,"sessions.json")};
c.platformClis={wecom:{...c.platformClis.wecom,bundledBin:win?path.join(tools,"wecom-cli.exe"):""},
  dingtalk:{...c.platformClis.dingtalk,bundledBin:win?path.join(tools,"dws.exe"):""}};
const skills=path.join(tools,"skills"), codexHome=process.env.CODEX_HOME||path.join(os.homedir(),".codex");
c.skills={...c.skills,bundledRoots:[skills],roots:[skills,path.join(codexHome,"skills"),path.join(os.homedir(),".agents","skills")]};
let stopping=false;
let checkingCodex;
let checkingDesktop;
async function canStop() {
  if(stopping)return false;
  stopping=true;
  try { if(!(await manager.getShutdownStatus()).busy)return true; }
  catch(e){stopping=false;throw e;}
  stopping=false;return false;
}
const manager=createManagerServer(c,{ socketPath:channel.socketPath, pluginQuickChat:true, pluginVersion:manifest.version,
  restoreConnection:restore ? bot=>restore.has(connectionKey(bot)) : undefined, async privateRequest(req,res,url){
  if(!channel.authenticate(req,res))return true;
  if(req.method==="GET" && url.pathname==="/runtime/identity"){
    res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({kind:"codex-chat-bridge-plugin",protocol:1,version:manifest.version}));return true;
  }
  if(!stopping && req.method==="GET" && url.pathname==="/runtime/codex-check"){
    checkingCodex ||= checkNativeChat(c.codex).finally(()=>{checkingCodex=null;});
    const answer=await checkingCodex;
    res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify(answer));return true;
  }
  if(!stopping && req.method==="GET" && url.pathname==="/runtime/desktop-check"){
    checkingDesktop ||= manager.checkDesktopIndex().finally(()=>{checkingDesktop=null;});
    const answer=await checkingDesktop;
    res.writeHead(200,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify(answer));return true;
  }
  if(req.method==="GET" && url.pathname==="/runtime/upgrade-plan"){
    res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(await manager.getShutdownStatus({connectionKey})));return true;
  }
  if(req.method==="POST" && url.pathname==="/runtime/release"){
    if(!await canStop()){res.writeHead(409).end();return true;}
    res.writeHead(200,{Connection:"close"}).end("releasing",()=>{void manager.stop().catch(()=>{stopping=false;});});return true;
  }
  if(stopping || !url.pathname.startsWith("/api/")){res.writeHead(stopping?503:404).end();return true;}
  return false;
}});
// The actual listener is acquired before the first bot transport starts, including under simultaneous MCP launches.
try { await manager.start(); } catch(e) {
  if (["EADDRINUSE","EACCES"].includes(e.code)) {
    const owner = await channel.fetcher("http://127.0.0.1/runtime/identity",{signal:AbortSignal.timeout(1600)}).then(r=>r.json()).catch(()=>null);
    if (owner?.kind==="codex-chat-bridge-plugin") process.exit(0);
  }
  throw e;
}
for (const signal of ["SIGINT","SIGTERM"]) process.on(signal,()=>{void canStop().then(ok=>ok && manager.stop()).catch(()=>{stopping=false;});});
