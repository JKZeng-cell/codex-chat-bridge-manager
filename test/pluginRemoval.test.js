import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import {once} from "node:events";
import {privateChannel} from "../plugins/codex-chat-bridge/channel.mjs";
import {createBridge} from "../plugins/codex-chat-bridge/bridge.mjs";
import {createRemoval} from "../plugins/codex-chat-bridge/removal.mjs";
import {createSupervisor,ipcBase,profileDirectory,release,upgrade} from "../plugins/codex-chat-bridge/lifecycle.mjs";
import {connectionKey,activeKeys,checkedKeys} from "../plugins/codex-chat-bridge/restore-plan.mjs";
import {tools,validate} from "../plugins/codex-chat-bridge/tools.mjs";
import {createBotStore} from "../src/botStore.js";
import {createServiceManager} from "../src/serviceManager.js";
import {createQuickClaims,quickInbound} from "../src/quickChat.js";
import {loadManagerConfig} from "../src/config.js";

async function isolated(t) {
  const root=await fs.realpath(os.tmpdir()), dir=await fs.mkdtemp(path.join(root,"bridge-remove-test-"));
  t.after(async()=>{if(path.dirname(dir)===root && path.basename(dir).startsWith("bridge-remove-test-"))await fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:120});});
  return dir;
}
const privateData=r=>r._meta["chat-bridge/removal"];
const fixture=(id,changes={})=>({id,name:id,platform:"wecom",appId:"fixture-"+id,appSecret:"fictional-only",autoStart:false,...changes});

test("removal is purpose-bound, single use and private: close, timeout, replay and denial never remove a bot",async()=>{
  let now=0, erased=[];
  const ops={now:()=>now,inspect:async id=>({botId:id,name:"demo",platform:"wecom",revision:new Date(0).toISOString()}),
    erase:async(id,rev)=>{erased.push([id,rev]);return {removed:true,botId:id};}};
  const r=createRemoval(ops), other=createRemoval(ops), offer=async()=>privateData(await r.preview({botId:"one"})).ticket;
  const t=await offer(); await assert.rejects(other.apply(t),/过期/);
  await r.preview({dismiss:t}); await assert.rejects(r.apply(t),/过期/);
  const late=await offer();now+=90000;await assert.rejects(r.apply(late),/过期/);
  await assert.rejects(r.confirmed("one",()=>{throw Error("decline");}),/decline/);
  assert.deepEqual(erased,[]);
  const good=await offer(), [first,again]=await Promise.allSettled([r.apply(good),r.apply(good)]);
  assert.equal(first.status,"fulfilled");assert.equal(again.status,"rejected");
  assert.deepEqual(first.value.content,[]);assert.equal(first.value.structuredContent,undefined);
  assert.deepEqual(privateData(first.value),{removed:true,botId:"one"}); assert.deepEqual(erased,[["one",new Date(0).toISOString()]]);
  for(const name of ["bridge_remove_preview","bridge_remove_confirm"]) assert.deepEqual(tools.find(t=>t.name===name)._meta.ui.visibility,["app"]);
  for(const bad of [{},{botId:"one",dismiss:t},{botId:"a/b"}])assert.throws(()=>validate("bridge_remove_preview",bad));
  assert.throws(()=>validate("bridge_remove_confirm",{ticket:t,botId:"two"})); assert.throws(()=>validate("bridge_remove",{ticket:t}));
});

test("packaged private worker unbinds only the confirmed revision; retains histories and other profiles",async t=>{
  const dir=await isolated(t),env={...process.env,CODEX_HOME:dir,CODEX_CHAT_BRIDGE_AUTOSTART:"1",CODEX_CHAT_BRIDGE_CHILD:"0",CODEX_CHAT_BRIDGE_CODEX_BIN:process.execPath};
  const supervisor=createSupervisor({env}), profile=profileDirectory(env);
  try {
    assert.equal((await supervisor.ensure()).state,"ready");
    const api=async(route,method="GET",v)=>supervisor.fetcher(ipcBase+route,{method,headers:{"Content-Type":"application/json"},...(v?{body:JSON.stringify(v)}:{})});
    const call=createBridge({fetcher:supervisor.fetcher});
    for(const id of ["one","two"])assert.ok((await api("/api/bots","POST",fixture(id))).ok);
    const store=createBotStore(path.join(profile,"state","manager","bots.json")), two=await store.get("two");
    const hist=path.join(profile,"state","bots","one","sessions.json");
    await fs.mkdir(path.dirname(hist),{recursive:true});await fs.writeFile(hist,'{"fixture":"native-thread-history"}');
    const stat=JSON.parse((await call("bridge_status")).content[0].text); assert.equal(stat.removeBot,true);assert.match(stat.runtimeVersion,/^\d+\.\d+\.\d+$/);
    assert.equal((await upgrade(env)).changed,false);
    assert.equal((await api("/api/plugin/bots/one/removal","POST",{})).status,400);
    const preview=await call("bridge_remove_preview",{botId:"one"});
    assert.deepEqual(preview.content,[]); assert.doesNotMatch(JSON.stringify(preview),/fictional-only|fixture-one|native-thread/);
    await store.update("one",{name:"renamed"}); const renamed=await store.get("one");
    await assert.rejects(call("bridge_remove_confirm",{ticket:privateData(preview).ticket}),/已变化/);
    await assert.rejects(call("bridge_remove",{botId:"one"},()=>{throw Error("declined");}),/declined/);
    assert.deepEqual(await store.get("one"),renamed);
    let confirmations=0;
    const removed=await call("bridge_remove",{botId:"one"},async m=>{assert.match(m,/renamed/);assert.match(m,/Codex 会话/);confirmations++;});
    assert.equal(confirmations,1);assert.deepEqual(JSON.parse(removed.content[0].text),{removed:true,botId:"one"});
    assert.equal(await store.get("one"),null);assert.deepEqual(await store.get("two"),two);
    assert.equal(await fs.readFile(hist,"utf8"),'{"fixture":"native-thread-history"}');
    assert.equal((await api("/api/plugin/bots/one/removal","POST",{expectedUpdatedAt:renamed.updatedAt})).status,404);
    const finalView=privateData(await call("bridge_remove_preview",{botId:"two"}));
    assert.deepEqual(privateData(await call("bridge_remove_confirm",{ticket:finalView.ticket})),{removed:true,botId:"two"});
    assert.equal(JSON.parse((await call("bridge_status")).content[0].text).bots,0);
  } finally { await release(profile); }
});

test("upgrade restores only previously listening unchanged bots; removal checks live queues, claims and simultaneous starts",async t=>{
  const dir=await isolated(t),store=createBotStore(path.join(dir,"bots.json")),config=loadManagerConfig(),runs=new Map();
  const claims=createQuickClaims(store);
  const services=createServiceManager(config,store,{quickClaims:claims,createRuntime:(cfg,hooks)=>{
    const q={activeCount:0,pendingCount:0}, r={q,cfg,hooks,starts:0,stops:0,state:"stopped",getStatus:()=>({state:r.state,queue:q}),
      async start(){r.starts++;r.state="running";return r.getStatus();},async stop(){r.stops++;r.state="stopped";return r.getStatus();}};
    runs.set(cfg.bot.id,r);return r;
  }});
  const a=await store.save(fixture("manual")), paused=await store.save(fixture("paused",{autoStart:true}));
  const pending=await store.save(fixture("unclaimed",{quickPrivate:true,sandbox:"read-only",requireAccessList:true}));
  const changed=await store.save(fixture("changed")), rows=[[a,"running"],[paused,"stopped"],[pending,"running"],[changed,"starting"]];
  const keys=checkedKeys(activeKeys(rows.map(([bot,state])=>({bot,service:{state}}))));
  assert.throws(()=>checkedKeys(["raw-bot-identity"])); assert.throws(()=>activeKeys([{service:{state:"unknown"}}]));
  await store.update("changed",{name:"other revision"});
  await services.restoreConnections(b=>keys.has(connectionKey(b)));assert.deepEqual([...runs.keys()].sort(),["manual","unclaimed"]);
  const u=runs.get("unclaimed");assert.equal(claims.waiting(pending.id),false);
  assert.deepEqual(await quickInbound(u.cfg,{userId:"fixture",chatId:"p",chatType:"p2p",text:"run"},u.hooks.claimQuick,()=>false),null);
  assert.deepEqual(await store.get("unclaimed"),pending); assert.deepEqual(await store.get("manual"),a);
  const r=runs.get("manual"),forget=key=>claims.forget(key);
  for(const k of ["activeCount","pendingCount"]){r.q[k]=1;await assert.rejects(services.remove(a.id,a.updatedAt,()=>{},forget),{statusCode:423});r.q[k]=0;}
  await assert.rejects(services.remove(a.id,a.updatedAt,()=>{throw Error("CLI active");},forget),/CLI/);assert.equal(r.stops,0);
  await assert.rejects(services.remove(a.id,paused.updatedAt+"wrong",()=>{},forget),{statusCode:409});assert.equal(r.stops,0);
  const first=services.remove(a.id,a.updatedAt,()=>{},forget);const restart=services.start(a.id);
  await first;await assert.rejects(restart,/not found/);assert.equal(r.stops,1);assert.equal(r.starts,1);
  const pendingView=claims.arm(pending,false);await services.remove(pending.id,pending.updatedAt,()=>{},forget);
  assert.equal(pendingView().phase,"expired");assert.equal(claims.waiting(pending.id),false);assert.deepEqual(await store.get("paused"),paused);
});

test("an idle snapshot cannot overrule the live worker's busy gate; a newer or occupied worker is left alone",async t=>{
  const dir=await isolated(t), env={...process.env,CODEX_HOME:dir,CODEX_CHAT_BRIDGE_CHILD:"0",CODEX_CHAT_BRIDGE_AUTOSTART:"1"};
  const ipc=await privateChannel(profileDirectory(env));let version,active=1,releases=0;
  const server=http.createServer((req,res)=>{
    if(!ipc.authenticate(req,res))return;
    if(req.url==="/runtime/identity")return res.end(JSON.stringify({kind:"codex-chat-bridge-plugin",protocol:1,version}));
    if(req.url==="/api/system/status")return res.end(JSON.stringify({services:[{bot:{id:"fixture",updatedAt:"r1"},service:{state:"running",queue:{activeCount:active}}}]}));
    if(req.url==="/runtime/release"){releases++;return res.writeHead(409).end();}
    return res.writeHead(404).end();
  });
  server.listen(ipc.socketPath);await once(server,"listening");
  try{
    assert.equal((await upgrade(env)).state,"busy");assert.equal(releases,0);
    active=0;assert.equal((await upgrade(env)).state,"busy");assert.equal(releases,1);
    version="100.0.0";await assert.rejects(upgrade(env),/降级/);
    assert.equal((await upgrade({...env,CODEX_CHAT_BRIDGE_CHILD:"1"})).state,"disabled");assert.equal(releases,1);
  } finally {await new Promise(ok=>server.close(ok));}
});
