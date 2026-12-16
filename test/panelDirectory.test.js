import test from "node:test";
import assert from "node:assert/strict";
import { createPanelDirectory } from "../plugins/codex-chat-bridge/panel-directory.mjs";
import { createBridge } from "../plugins/codex-chat-bridge/bridge.mjs";
import { tools, validate } from "../plugins/codex-chat-bridge/tools.mjs";

const name="bridge_panel_directory", meta=r=>r._meta["chat-bridge/directory"];
const row={bot:{id:"demo",name:"私有测试名称",platform:"feishu",appId:"private-app",appSecret:"private-secret",model:"private-model",
  workdir:"private-path",sandbox:"read-only",quickPrivate:true,requireAccessList:true,allowedChatIds:[],allowedOpenIds:[],preferredSkills:["private-skill"]},
  service:{state:"running",queue:{activeCount:0},lastError:"private-error"},logs:["private-log"]};

test("sidebar view is app-only and its ticket cannot authorize the public directory, settings or writes",async()=>{
  const spec=tools.find(t=>t.name===name);
  assert.deepEqual(spec._meta.ui.visibility,["app"]);assert.equal(spec._meta["openai/visibility"],"private");
  assert.equal(spec.annotations.readOnlyHint,true);
  const requests=[];
  const call=createBridge({fetcher:async(url,opts)=>{
    requests.push([new URL(url).pathname,opts.method]);return Response.json({services:[row]});
  }});
  const prepared=await call(name,{action:"prepare"}),ticket=meta(prepared).ticket;
  assert.deepEqual(prepared.content,[]);assert.deepEqual(requests,[]);
  for(const args of [{action:"show"},{action:"refresh"},{action:"prepare",ticket},{action:"show",ticket,botId:"demo"}])
    assert.throws(()=>validate(name,args));
  await assert.rejects(call("bridge_connections",{botId:"demo"}),/确认/);
  await assert.rejects(call("bridge_connections",{ticket}),/无效/);
  assert.deepEqual(requests,[]);
  const visible=await call(name,{action:"show",ticket});
  assert.deepEqual(visible.content,[]);assert.equal(visible.structuredContent,undefined);
  assert.deepEqual(meta(visible).bots,[{id:"demo",name:row.bot.name,platform:"feishu",state:"running",busy:false,needsFirstChat:true}]);
  assert.doesNotMatch(JSON.stringify(visible),/private-|allowedOpenIds|preferredSkills/);
  assert.deepEqual(requests,[["/api/system/status","GET"]]);
  await assert.rejects(call(name,{action:"show",ticket}),/已结束/);
  await assert.rejects(call("bridge_connections",{botId:"demo"}),/确认/);
  assert.equal(requests.length,1);
});

test("cancel, expired or cross-instance tickets cannot read a roster; refresh cannot extend consent",async()=>{
  let clock=100,reads=0;
  const reader=async()=>{reads++;return [row];}, first=createPanelDirectory(reader,()=>clock), second=createPanelDirectory(reader,()=>clock);
  const prepare=async()=>meta(await first({action:"prepare"})).ticket;
  let ticket=await prepare();await first({action:"close",ticket});await assert.rejects(first({action:"show",ticket}));
  ticket=await prepare();clock+=90000;await assert.rejects(first({action:"show",ticket}));
  ticket=await prepare();await assert.rejects(second({action:"show",ticket}));assert.equal(reads,0);
  const results=await Promise.allSettled([first({action:"show",ticket}),first({action:"show",ticket})]);
  assert.deepEqual(results.map(r=>r.status),["fulfilled","rejected"]);
  const view=meta(results[0].value);clock+=20000;
  const updated=meta(await first({action:"refresh",ticket:view.ticket}));
  assert.notEqual(updated.ticket,view.ticket);assert.equal(updated.expiresAt,view.expiresAt);
  await assert.rejects(first({action:"refresh",ticket:view.ticket}));assert.equal(reads,2);
  clock=updated.expiresAt;await assert.rejects(first({action:"refresh",ticket:updated.ticket}));assert.equal(reads,2);
});

test("a local overview can show exactly two preference flags, without access lists, catalog or credentials",async()=>{
  const requestPaths=[];
  const call=createBridge({fetcher:async(url,opts)=>{
    requestPaths.push([new URL(url).pathname,opts.method]);
    return Response.json({services:[{...row,bot:{...row.bot,sessionThreadsEnabled:false,autoStart:true,allowedOpenIds:["private-user"]}}]});
  }});
  const prepared=meta(await call(name,{action:"prepare",preferences:true}));
  assert.deepEqual(requestPaths,[]);
  assert.throws(()=>validate(name,{action:"refresh",ticket:prepared.ticket,preferences:true}));
  const response=await call(name,{action:"show",ticket:prepared.ticket});
  assert.deepEqual(response.content,[]); assert.equal(response.structuredContent,undefined);
  const initial=meta(response),refreshed=meta(await call(name,{action:"refresh",ticket:initial.ticket}));
  for(const v of [initial,refreshed]){
    assert.deepEqual(v.bots[0].preferences,{memory:false,autoStart:true});
    assert.doesNotMatch(JSON.stringify(v),/private-|allowedOpenIds|preferredSkills/);
  }
  for(const tool of ["bridge_connections","bridge_catalog","bridge_sessions"])
    await assert.rejects(call(tool,{botId:"demo"}),/确认/);
  assert.deepEqual(requestPaths,[["/api/system/status","GET"],["/api/system/status","GET"]]);
});
