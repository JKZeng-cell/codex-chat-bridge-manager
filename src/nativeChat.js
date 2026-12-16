import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { applyCompressedContext } from "./sessionCompression.js";
import { codexForLaunch, codexSpawnMessage } from "./pluginCodexExecutable.js";

const uuid=/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const missing=e=>/no rollout found for thread id|thread not found|thread .*?not found|no such thread/i.test(e.message);

function rpcError(method, error, reason) {
  const text = String(error?.message || "Codex request failed");
  const failure = reason || (/database or disk is full|no space left|disk full|ENOSPC|os error 112/i.test(text) ? "storage" :
    /database is locked|SQLITE_BUSY/i.test(text) ? "busy" :
    error?.code === -32601 || error?.code === -32602 || /unknown field|invalid params|unsupported/i.test(text) ? "incompatible" :
    /unauthori[sz]ed|not logged in|authentication required/i.test(text) ? "login" : "failed");
  return Object.assign(new Error(text), { method, failure });
}

// The metadata client stays isolated. Only a locally granted desktop session
// uses the user's Codex profile, excluding the bridge itself to avoid recursion.
export async function withNativeClient(config, options, work) {
  const c=await codexForLaunch(config);
  const flags=options.desktop ? ["-c",'plugins."codex-chat-bridge@codex-chat-bridge-local".enabled=false'] :
    ["--disable","plugins","-c","mcp_servers={}","-a","never"];
  const bin=c.cliBin, args=[...(c.cliMode==="local"?[c.localCliPath]:[]),...(options.overrides||[]),
    "--no-daemon",...flags,"app-server","--stdio"];
  const events={};
  const child=spawn(bin,args,{env:{...(options.env||process.env),CODEX_CHAT_BRIDGE_CHILD:"1"},cwd:c.workdir,windowsHide:true,stdio:["pipe","pipe","pipe"]});
  const closed = new Promise(resolve => child.once("close", resolve));
  const lines=createInterface({input:child.stdout}), pending=new Map();let seq=0,closedError,exiting,done=false,stderr="";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data",part=>{stderr=(stderr+part).slice(-4096);});
  const send=p=>child.stdin.write(JSON.stringify({jsonrpc:"2.0",...p})+"\n");
  function end(message){
    if(closedError || done)return;
    closedError=new Error(message);
    for(const cb of pending.values())cb({error:closedError, failure:"disconnected"});
    events.closed?.(closedError);
  }
  function ended(code,signal){
    const cause=/unexpected argument|unrecognized (?:option|argument)|unknown (?:option|flag)/i.test(stderr)?"当前 Codex 版本不支持插件所需的启动参数，请更新 Codex。":
      /error loading config|failed to load config|failed to parse.*toml|invalid configuration/i.test(stderr)?"Codex 未能读取启动配置，请先检查本机 Codex 的配置。":
      "Codex 会话进程提前退出"+(Number.isInteger(code)?"（退出码 "+code+"）":signal?"（被系统终止）":"")+"。";
    end(cause+(options.desktop?"请检查会话进度后再操作。":"任务未提交。"));
  }
  child.once("error",error=>end(codexSpawnMessage(error.code)));
  // EPIPE can precede the real spawn error or last stderr bytes. Prefer close
  // after stdio drains; bound waiting if a descendant holds a pipe open.
  child.stdin.on("error",error=>{if(error.code!=="EPIPE" && error.code!=="ERR_STREAM_DESTROYED")end("Codex 会话通信中断；任务未提交。");});
  child.once("exit",(code,signal)=>{if(!done)exiting=setTimeout(()=>ended(code,signal),250);});
  child.once("close",(code,signal)=>{clearTimeout(exiting);ended(code,signal);});
  lines.on("line",line=>{
    let msg;try{msg=JSON.parse(line);}catch{return;}
    if(done || closedError)return;
    if(msg.method && msg.id!=null){
      const respond=result=>{
        if(!closedError && !done)send({id:msg.id,...(result==null?
          {error:{code:-32601,message:"Interaction not supported by this client"}}:{result})});
      };
      Promise.resolve().then(()=>events.request?.(msg.method,msg.params)).then(respond,()=>respond(null));
      return;
    }
    if(msg.method){events.notify?.(msg.method,msg.params);return;}
    pending.get(msg.id)?.(msg);
  });
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    if(closedError || done)return reject(rpcError(method,closedError,"disconnected"));
    const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(rpcError(method,{message:"Codex 会话服务响应超时："+method},"timeout"));},12000);
    pending.set(id,r=>{clearTimeout(timer);pending.delete(id);r.error?reject(rpcError(method,r.error,r.failure)):resolve(r.result);});
    send({id,method,params});
  });
  try {
    await rpc("initialize",{clientInfo:{name:"codex_chat_bridge",version:"1"},capabilities:{experimentalApi:true}});
    send({method:"initialized"});
    return await work(rpc,c,events);
  } finally {
    done=true;
    for(const cb of pending.values())cb({error:new Error("Codex 会话已结束"),failure:"disconnected"});
    clearTimeout(exiting); lines.close(); child.stdin.end();
    // Let the server flush the last turn and release its writer lock before
    // the next short-lived client opens the same project. Bound inherited pipes.
    const kill = setTimeout(()=>{ if (child.exitCode == null && !child.signalCode) child.kill(); }, 350);
    let limit;
    await Promise.race([closed, new Promise(resolve=>{limit=setTimeout(resolve,1200);})]);
    clearTimeout(kill);
    clearTimeout(limit);
    child.stdout.destroy(); child.stderr.destroy(); child.stdin.destroy();
  }
}

export async function checkNativeChat(c) {
  // Handshake only: no thread/start, history reads, model request or bot message.
  try {return await withNativeClient(c,{},()=>({state:"ready",handshake:true}));}
  catch {return {state:"unavailable",handshake:false};}
}

export async function prepareNativeChat(config,{previousId,name,requireHistory=false},options={}) {
  return withNativeClient(config,options,async(rpc,c)=>{
    const policy={cwd:c.workdir,modelProvider:options.provider||"openai",...(c.model?{model:c.model}:{}),
      sandbox:"read-only",approvalPolicy:"never",ephemeral:false,threadSource:"chat_bridge"};
    let thread,legacy=false;
    if(previousId && uuid.test(previousId)){
      try {
        const {thread:old}=await rpc("thread/read",{threadId:previousId,includeTurns:false});
        if(old?.status?.type==="active")throw new Error("该 Codex 会话正忙，未提交新任务。");
        if(old?.id!==previousId)throw new Error("Codex 返回了不同的会话，未提交任务。");
        if(["vscode","cli","appServer"].includes(old.source))return old.id;
        legacy=true;
      } catch(e){if(!missing(e))throw e;if(requireHistory)throw new Error("未找到旧会话的原生记录，未创建空会话。");}
    }
    if(legacy) ({thread}=await rpc("thread/fork",{...policy,threadId:previousId,excludeTurns:true}));
    else ({thread}=await rpc("thread/start",policy));
    if(!uuid.test(thread?.id||""))throw new Error("Codex 未返回有效的原生会话编号。");
    await rpc("thread/name/set",{threadId:thread.id,name});
    return thread.id;
  });
}

export async function ensureNativeMapping({config,store,key,title,prepare=prepareNativeChat,missingId,requireHistory=false,expectedId}){
  const platform={feishu:"飞书",wecom:"企业微信",weixin:"微信",dingtalk:"钉钉"}[config.bot.platform]||"机器人";
  // Serialize first registration with manual adoption and compression in the same bot store.
  return store.update(key,async r=>{
    if(!r || r.temporary)throw new Error("未找到可加入 Codex 的会话。");
    if(expectedId && r.threadId!==expectedId)throw new Error("会话已变化，请刷新后再试。");
    if(r.nativePrepared && r.threadId && r.threadId!==missingId)return r;
    const previousId=r.threadId;
    if(requireHistory && !uuid.test(previousId||""))throw new Error("旧会话没有原生线程编号。");
    const name=platform+" · "+(config.bot.name||"机器人")+" · "+title;
    const id=await prepare(config.codex,{previousId:previousId===missingId?undefined:previousId,name:name.slice(0,144),requireHistory});
    return {...r,title,threadId:id,nativePrepared:true,
      ...(previousId && previousId!==id?{archivedThreadIds:[...new Set([...(r.archivedThreadIds||[]),previousId])]}:{})};
  });
}

export async function runNativeTopic({config,store,key,title,runner,request,prepare=prepareNativeChat}){
  const params={config,store,key,title,prepare};
  const record=await ensureNativeMapping(params),id=record.threadId;
  const run=async threadId=>{
    const result=await runner.run({...request,prompt:applyCompressedContext(request.prompt,record),resumeSessionId:threadId});
    if(result.threadId!==threadId)throw new Error("Codex 未在选定的会话中执行，请检查该会话后再继续。");
    return result;
  };
  try {return await run(id);}
  catch(e){
    // Only an explicit missing-thread failure before turn acceptance can be retried.
    if(e.details?.turnAccepted!==false || !missing(new Error(e.details?.stderrTail||"")))throw e;
    return run((await ensureNativeMapping({...params,missingId:id})).threadId);
  }
}
