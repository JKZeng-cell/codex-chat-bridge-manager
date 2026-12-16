import path from "node:path";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { privateChannel, profileDirectory } from "./channel.mjs";
import { activeKeys, checkedKeys } from "./restore-plan.mjs";
import manifest from "./.codex-plugin/plugin.json" with {type:"json"};
export { profileDirectory };

// This origin is only a request parser base. Every byte travels over a private OS pipe.
export const ipcBase = "http://127.0.0.1";
export async function probe(channel) {
  if (!channel) return "offline";
  try {
    const r = await channel.fetcher(ipcBase+"/runtime/identity",{signal:AbortSignal.timeout(1700)});
    const value = await r.json();
    return r.ok && value.kind==="codex-chat-bridge-plugin" && value.protocol===1 ? "ready" : "occupied";
  } catch (e) { return ["ENOENT","ECONNREFUSED"].includes(e.code) ? "offline" : "occupied"; }
}
function hostEnvironment(env) {
  const names = /^(path|pathext|systemroot|windir|systemdrive|comspec|temp|tmp|tmpdir|userprofile|home|username|computername|programdata|programfiles(?:\(x86\))?|localappdata|appdata|lang|lc_all|https?_proxy|no_proxy|ssl_cert_file|node_extra_ca_certs|codex_home|openai_api_key|openai_base_url|codex_chat_bridge_codex_bin|codex_bridge_python|codex_bridge_whisper_model|feishu_cli_bin|wecom_cli_bin|dingtalk_cli_bin)$/i;
  return Object.fromEntries(Object.entries(env).filter(([k]) => names.test(k)));
}
async function launch(profile,env,keys) {
  const entry = path.join(import.meta.dirname,"engine","host.mjs"); await fs.access(entry);
  const childEnv=hostEnvironment(env);
  if (keys) childEnv.CODEX_CHAT_BRIDGE_UPGRADE_HANDOFF=JSON.stringify([...checkedKeys(keys)]);
  const worker = spawn(process.execPath,[entry,"--profile",profile],{cwd:import.meta.dirname,env:childEnv,detached:true,windowsHide:true,stdio:"ignore"});
  await new Promise((ok,bad)=>{worker.once("spawn",ok);worker.once("error",bad);}); worker.unref();
}
export function createSupervisor({ env=process.env, channel=privateChannel, inspect=probe, start=launch, delay=wait }={}) {
  let flight, connection;
  const profile=profileDirectory(env);
  async function ensure() {
    if (env.CODEX_CHAT_BRIDGE_CHILD==="1") return {state:"disabled"};
    const ipc = await (connection ||= channel(profile).catch(e=>{connection=null;throw e;}));
    let state = await inspect(ipc);
    if (state!=="offline" || env.CODEX_CHAT_BRIDGE_AUTOSTART==="0") return {state};
    await start(profile,env);
    for(let i=0;i<70;i++) { await delay(140); state=await inspect(ipc); if(state!=="offline") break; }
    return {state};
  }
  return {
    ensure() { return flight ||= ensure().finally(()=>{flight=null;}); },
    async fetcher(url,opts) {
      if (env.CODEX_CHAT_BRIDGE_CHILD==="1" || !connection) throw new Error("插件运行时未连接");
      return (await connection).fetcher(url,opts);
    }
  };
}
export async function release(profile=profileDirectory()) {
  const ipc=await privateChannel(profile,{create:false}), state=await probe(ipc);
  if(state==="offline") return "not-owned";
  if(state!=="ready") throw new Error("未能确认插件身份，未停止任何进程");
  const r=await ipc.fetcher(ipcBase+"/runtime/release",{method:"POST",signal:AbortSignal.timeout(8000)});
  await r.arrayBuffer();
  if(r.status===409) return "busy";
  if(!r.ok) throw new Error("未能释放插件运行时");
  for(let i=0;i<60;i++){ if(await probe(ipc)==="offline") return "released"; await wait(100); }
  throw new Error("插件运行时仍在退出");
}
export async function checkRunningCodex(env=process.env,desktop=false) {
  if(env.CODEX_CHAT_BRIDGE_CHILD==="1")return {state:"disabled",handshake:false};
  const ipc=await privateChannel(profileDirectory(env),{create:false}),state=await probe(ipc);
  if(state!=="ready")return {state,handshake:false};
  const r=await ipc.fetcher(ipcBase+(desktop?"/runtime/desktop-check":"/runtime/codex-check"),{signal:AbortSignal.timeout(desktop?55000:20000)});
  if(!r.ok){await r.body?.cancel();return {state:r.status===404?"unsupported":"unavailable",handshake:false};}
  const reply=await r.json();
  if(desktop) return reply;
  return reply.state==="ready" && reply.handshake===true?{state:"ready",handshake:true}:{state:"unavailable",handshake:false};
}
export async function upgrade(env=process.env) {
  if (env.CODEX_CHAT_BRIDGE_CHILD==="1" || env.CODEX_CHAT_BRIDGE_AUTOSTART==="0") return {state:"disabled"};
  const profile=profileDirectory(env), ipc=await privateChannel(profile), state=await probe(ipc);
  if (state==="occupied") return {state};
  const read=async route=>{
    const res=await ipc.fetcher(ipcBase+route,{signal:AbortSignal.timeout(8000)});
    if(!res.ok){await res.body?.cancel(); throw new Error("未能核对插件后台，未强制启停。");}
    return res.json();
  };
  let keys;
  if(state==="ready"){
    const identity=await read("/runtime/identity");
    if(identity.version===manifest.version) return {state:"ready",version:identity.version,changed:false};
    if(identity.version) {
      const parts=s=>/^\d+\.\d+\.\d+$/.test(s) ? s.split(".").map(Number) : [];
      const running=parts(identity.version), desired=parts(manifest.version), diff=running.findIndex((n,i)=>n!==desired[i]);
      if(!running.length || !desired.length || (diff>=0 && running[diff]>desired[diff])) throw new Error("已有不同或更新的后台，未执行降级。");
      const plan=await read("/runtime/upgrade-plan");
      if(plan.busy!==false) return {state:"busy"};
      keys=[...checkedKeys(plan.keys)];
    } else {
      // Older workers have no maintenance projection. Keep only opaque revision
      // fingerprints in memory; never print, store or send roster data to Codex.
      const {services}=await read("/api/system/status");
      if(services.some(r=>r.service?.queue?.activeCount || r.service?.queue?.pendingCount)) return {state:"busy"};
      keys=[...checkedKeys(activeKeys(services))];
    }
    const released=await release(profile); // the worker itself rechecks QR, claims, auth and queued tasks
    if(released!=="released") return {state:released};
  }
  const boot=await createSupervisor({env,start:(p,e)=>launch(p,e,keys)}).ensure();
  if(boot.state!=="ready") return boot;
  const identity=await read("/runtime/identity");
  if(identity.version!==manifest.version) throw new Error("另一实例已接管，请重新检查后台版本；未强制重启。");
  return {state:"ready",changed:true,version:identity.version,previouslyListening:keys?.length};
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try {
    const arg=process.argv[2];
    if(!["ensure","release","status","upgrade","doctor"].includes(arg)) throw new Error("Usage: node lifecycle.mjs ensure|release|status|upgrade|doctor");
    if(arg==="upgrade" || arg==="doctor") {const r=arg==="doctor"?await checkRunningCodex(process.env,process.argv.includes("--desktop")):await upgrade();console.log(JSON.stringify(r));if(r.state!=="ready")process.exitCode=1;}
    else {
    const value=arg==="status"?await probe(await privateChannel(profileDirectory(),{create:false})):
      arg==="release"?await release():(await createSupervisor().ensure()).state;
    console.log(value); if(!["ready","released","not-owned"].includes(value)) process.exitCode=1;
    }
  } catch(e){ console.error(e.message); process.exitCode=1; }
}
