import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRemoteCodex, checkDesktopIndex } from "../src/remoteCodex.js";
import { runRemoteTurn } from "../src/remoteTurn.js";
import { parseRemote } from "../src/remoteSessions.js";
import { createPlatformRuntime } from "../src/platformRuntime.js";
import { createBridge } from "../plugins/codex-chat-bridge/bridge.mjs";

const later = () => new Promise(resolve => setTimeout(resolve, 10));
async function wait(done) {
  for (let i=0; i<300; i++) { if (done()) return; await later(); }
  assert.fail("Remote fixture did not settle");
}
const owner="user-local-123456";
const record = { id:"bot", platform:"wecom", appId:"app", appSecret:"fixture", createdAt:"2026-01-01T00:00:00.000Z",
  updatedAt:"2026-01-02T00:00:00.000Z", quickPrivate:true, sessionThreadsEnabled:true, requireAccessList:true, allowedOpenIds:[owner], allowedChatIds:[] };
const thread = { id:randomUUID(), name:"Personal thread", source:"vscode", cwd:path.resolve("fixture"), status:{type:"idle"} };
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),"bridge-remote-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
  const bot = { ...record }, sent=[], calls=[];
  const config = { bot, codex:{nativeChats:true,workdir:dir,timeoutMs:5000}, feishu:{appId:"app",appSecret:"fixture",allowedOpenIds:new Set([owner]),
    allowedChatIds:new Set(), allowPlainTextInP2P:true, commandPrefix:"/codex", streamingCardEnabled:true,sessionThreadsEnabled:true},
    runtime:{botsStateDir:dir,maxConcurrentJobs:1,sessionThreadStorePath:path.join(dir,"topics.json")} };
  const ctx = { bot, config, sent, calls, account:"one", list:[thread] };
  const client = async (c, opts, callback) => {
    assert.equal(opts.desktop,true);
    const events = {};
    return callback(async (method,p)=>{
      calls.push([method,p]);
      if (method === "account/read") return {account:{type:"chatgpt"},userId:ctx.account};
      if (method === "thread/list") {
        assert.equal(p.currentAccountOnly,true);
        if (ctx.indexError && p.useStateDbOnly) throw ctx.indexError;
        return {data:ctx.list.filter(t=>!p.includedThreadIds || p.includedThreadIds.includes(t.id)),nextCursor:null};
      }
      if (method === "thread/turns/list" && ctx.turns) return {data:ctx.turns.slice(0,p.limit)};
      if (method === "thread/turns/list") return {data:[{status:ctx.busy?"inProgress":"completed",items:[
        {type:"userMessage",content:[{type:"text",text:"public input"}]}, {type:"reasoning",text:"private"},
        {type:"agentMessage",phase:"commentary",text:"private"}, {type:"commandExecution",text:"private"},
        {type:"agentMessage",text:"public output"}]}]};
      if (method === "thread/resume") return {thread};
      if (method === "thread/start") return {thread:{...thread,id:randomUUID()}};
      if (method === "skills/list") return {data:[{skills:[{enabled:true,name:"notes",path:"fixture/SKILL.md"}]}]};
      if (method === "project/list") return {data:[{id:"p",name:"Project"}]};
      if (method === "project/read") return {project:{id:"p",name:"Project",roots:[{path:dir}]}};
      if (method === "turn/start") {
        const turn={id:"test-turn",status:"completed",items:[{id:"answer",type:"agentMessage",text:"done"}]};
        if (!ctx.hold) events.notify("turn/completed",{threadId:p.threadId,turn});
        return {turn};
      }
      if (method === "turn/steer") return {turnId:p.expectedTurnId};
      if (method === "turn/interrupt") {
        events.notify("turn/completed",{threadId:p.threadId,turn:{id:p.turnId,status:"interrupted"}});
        return {};
      }
      throw Error(method);
    },c,events);
  };
  const service = () => createRemoteCodex(config,{get:async()=>bot,list:async()=>[bot]},client);
  const remote = service();
  async function configure(enabled=true) {
    return remote.configure(bot,{enabled,revision:bot.updatedAt,version:(await remote.info(bot)).version});
  }
  const send = async (text,extra={},handler=remote) => {
    let task;
    const reply = async value=>{sent.push(value);};
    const handled=await handler.handle(config,{ chatType:"p2p",userId:owner,chatId:"dm",text,id:randomUUID(),reply,
      enqueue:fn=>(task=fn()),reporter:()=>({acknowledge:async()=>{},start:()=>{},event:()=>{},success:reply,failure:reply}),...extra});
    if (task) { await task; await later(); }
    return handled;
  };
  return Object.assign(ctx,{configure,send,remote,service});
}

test("desktop access requires a reviewed single-owner DM, pinned account and bot revision",async t=>{
  const f=await fixture(t);
  assert.equal(await f.send("ordinary"),false);
  assert.equal(await f.send("/sessions"),true);
  assert.equal(f.calls.length,0);
  for (const patch of [{allowedOpenIds:[]},{allowedOpenIds:[owner,"stranger"]},{allowedChatIds:["group"]},{quickPrivate:false},{sessionThreadsEnabled:false}])
    await assert.rejects(f.remote.configure({...f.bot,...patch},{enabled:true,revision:f.bot.updatedAt,version:"off"}));
  const enabled=await f.configure();
  assert.ok(enabled.enabled);
  await assert.rejects(f.remote.configure(f.bot,{enabled:true,revision:f.bot.updatedAt,version:"off"}));
  assert.equal(await f.send("/sessions",{chatType:"group"}),false);
  await f.send("/sessions",{userId:"stranger"});
  assert.ok(!f.calls.some(([m])=>m==="thread/list"));
  f.account="changed";
  await f.send("/sessions");
  assert.match(f.sent.at(-1),/账号已变化/);
  f.account="one";
  await f.send("/sessions");
  assert.match(f.sent.at(-1),/Personal thread/);
  f.bot.updatedAt="2026-01-03T00:00:00.000Z";
  assert.equal((await f.remote.info(f.bot)).enabled,false);
  await f.send("/sessions");
  assert.doesNotMatch(f.sent.at(-1),/Personal/);
});

test("desktop diagnostics count only valid grants on the signed-in account and expose no identifiers",async t=>{
  const f = await fixture(t);
  assert.equal((await f.remote.diagnose()).authorizedBots,0);
  await f.configure();
  const result=await f.remote.diagnose();
  assert.equal(result.authorizedBots,1);
  assert.doesNotMatch(JSON.stringify(result),/user-local|Personal|one|fixture/);
  f.account="another";
  assert.equal((await f.remote.diagnose()).authorizedBots,0);
  f.account="one";
  f.bot.updatedAt="changed";
  assert.equal((await f.remote.diagnose()).authorizedBots,0);
});

test("queries and turns wait for a single acknowledgement before opening a Codex client",async t=>{
  const f = await fixture(t);
  await f.configure();
  for (const text of ["/sessions","请查询这个项目"]) {
    const gate = Promise.withResolvers(), log = [];
    f.calls.length = 0;
    const pending = f.send(text,{reporter:()=>({
      acknowledge:async()=>{log.push("receipt");await gate.promise;},
      start:()=>log.push("start"), progress:value=>log.push(value), event:()=>{},
      success:async()=>log.push("done"),query:async()=>log.push("done")
    })});
    await wait(()=>log.length);
    assert.deepEqual(log,["receipt"]);
    assert.equal(f.calls.length,0);
    gate.resolve();
    await pending;
    assert.equal(log[1],"start");
    assert.ok(log.includes(text==="/sessions"?"正在读取会话列表":"正在提交任务"));
    assert.equal(log.at(-1),"done");
  }
});

test("the owner's natural active-session question checks only status metadata and starts no turn",async t=>{
  const f = await fixture(t);
  const question = "目前有哪些在进展中的会话？";
  for (const text of [question,"哪些会话在运行？","现在有哪些正在运行的 Codex 会话？","/进行中"])
    assert.equal(parseRemote(text).cmd,"active");
  for (const text of ["帮我写一篇有关进行中会话的文章","分析目前有哪些在进展中的会话？把结果发布出去","把这句话翻译成英文：哪些会话在运行？"])
    assert.equal(parseRemote(text).cmd,"chat");
  await f.send(question);
  assert.match(f.sent.at(-1),/电脑模式/);
  assert.equal(f.calls.length,0);
  await f.configure();
  f.calls.length = 0;
  await f.send(question,{userId:"stranger"});
  assert.equal(f.calls.length,0);
  f.list = [thread,{...thread,id:randomUUID(),name:"Build",status:{type:"active",activeFlags:["waitingOnApproval"]}},
    {...thread,id:randomUUID(),name:"hidden",parentThreadId:"parent"}];
  f.busy = true;
  await f.send(question);
  assert.match(f.sent.at(-1),/等待审批 · Build/);
  assert.match(f.sent.at(-1),/最近一轮显示进行中 · Personal/);
  assert.doesNotMatch(f.sent.at(-1),/private|hidden|public input/);
  assert.deepEqual(f.calls.map(([name])=>name),["account/read","thread/list","thread/turns/list"]);
  assert.equal(f.calls.at(-1)[1].itemsView,"notLoaded");
  assert.equal(f.calls.at(-1)[1].limit,1);
});

test("selection is a stable snapshot; only public messages survive, resume uses the project's cwd and never resubmits",async t=>{
  const f=await fixture(t);
  await f.configure();
  await f.send("/sessions");
  f.list.unshift({...thread,id:randomUUID(),name:"Different"});
  await f.send("/use 1");
  assert.match(f.sent.at(-1),/Personal/);
  await f.send("/history");
  assert.match(f.sent.at(-1),/public input[\s\S]*public output/);
  assert.doesNotMatch(f.sent.at(-1),/private/);
  await f.send("continue now",{id:"original"},f.service());
  assert.equal(f.sent.at(-1),"done");
  await f.send("continue now",{id:"original"},f.service());
  assert.equal(f.calls.filter(([m])=>m==="turn/start").length,1);
  assert.deepEqual(f.calls.find(([m])=>m==="thread/resume")[1],{threadId:thread.id,cwd:thread.cwd,excludeTurns:true});
  f.busy=true;
  await f.send("must not compete");
  assert.match(f.sent.at(-1),/仍在执行/);
  f.list=[];
  await f.send("/history");
  assert.match(f.sent.at(-1),/无法访问/);
  assert.equal(f.calls.filter(([m])=>m==="turn/start").length,1);
  const state=await fs.readFile(path.join(f.config.runtime.botsStateDir,"bot","desktop-link.json"),"utf8");
  assert.doesNotMatch(state,/Personal|public input|public output|continue now|user-local|fixture/);
  await f.configure(false);
  assert.equal(await f.send("ordinary"),false);
});

test("archive is read only; projects and skills resolve via server IDs, not arbitrary paths",async t=>{
  const f=await fixture(t);
  await f.configure();
  await f.send("/archive");await f.send("/use 1");await f.send("run");
  assert.match(f.sent.at(-1),/未归档/);
  await f.send("/projects");await f.send("/project 1");
  await f.send("/skill notes summarize");
  assert.equal(f.sent.at(-1),"done");
  assert.equal(f.calls.find(([m])=>m==="thread/start")[1].projectId,"p");
  assert.deepEqual(f.calls.find(([m])=>m==="turn/start")[1].input[0],{type:"skill",name:"notes",path:"fixture/SKILL.md"});
});

test("platform commands remain responsive while a native turn is running; only its own turn is stopped",async t=>{
  const f=await fixture(t);await f.configure();f.hold=true;
  let receive;
  const runtime=createPlatformRuntime(f.config,{remote:f.remote,cliManager:{},runner:{run:()=>assert.fail("isolated runner")},replyHeartbeatMs:0,
    adapterFactory:(config,hooks)=>({async start(){receive=hooks.onMessage;hooks.onState("running");},async stop(){}})});
  await runtime.start();
  const send=(text,userId=owner)=>receive({id:randomUUID(),chatType:"p2p",chatId:"dm",userId,text,reply:async x=>{f.sent.push(x);}});
  await send("/codex /sessions");await send("/use 1");await send("do work");
  await wait(()=>f.calls.some(([m])=>m==="turn/start"));
  await send("/stop","stranger");
  await send("/status");
  assert.match(f.sent.at(-1),/正在处理/);
  await send("/active");
  assert.match(f.sent.at(-1),/桥接处理中 · Personal/);
  await send("/steer keep the original");
  assert.match(f.sent.at(-1),/补充要求发给当前任务/);
  assert.deepEqual(f.calls.find(([m])=>m==="turn/steer")[1],{
    threadId:thread.id,expectedTurnId:"test-turn",input:[{type:"text",text:"keep the original",text_elements:[]}]
  });
  await send("/stop");
  await wait(()=>!runtime.getStatus().queue.activeCount);
  assert.deepEqual(f.calls.filter(([m])=>m==="turn/interrupt"),[["turn/interrupt",{threadId:thread.id,turnId:"test-turn"}]]);
  await send("/steer too late");
  assert.equal(f.calls.filter(([m])=>m==="turn/start" || m==="turn/steer").length,2);
  await runtime.stop();
});

test("turn events and interactive approvals are scoped, one-time, and never grant session-wide permissions",async()=>{
  const events={},job={},messages=[];
  const turn=runRemoteTurn({events,job,threadId:"t",input:[],rpc:async()=>({turn:{id:"a"}}),
    policy:{timeoutMs:1000},onEvent:()=>{},reply:async text=>messages.push(text)});
  await later();
  const approval="item/commandExecution/requestApproval";
  const p={threadId:"t",turnId:"a",kind:"command",command:"git status",cwd:"workspace"};
  assert.equal(await events.request(approval,{...p,threadId:"other"}),null);
  assert.deepEqual(await events.request(approval,{...p,additionalPermissions:{}}),{decision:"decline"});
  const result=events.request(approval,p);
  await wait(()=>messages.length>0);
  assert.match(messages[0],/git status[\s\S]*\/approve/);
  job.pending.respond("approve","");
  assert.deepEqual(await result,{decision:"accept"});
  assert.equal(job.pending,null);
  events.notify("turn/completed",{threadId:"other",turn:{id:"a",status:"completed"}});
  events.closed();
  await assert.rejects(turn,/不会自动重发/);
});

test("plain /sessions uses indexed local metadata and falls back only on an incompatible hint", async t=>{
  const f=await fixture(t);
  await f.configure();
  f.list = [{...thread, cwd:null, name:"Title\npreview"}, {...thread, id:"2", name:"Other",cwd:{}}];
  await f.send("/sessions");
  assert.match(f.sent.at(-1),/1\. Title preview\n2\. Other/);
  assert.equal(f.calls.at(-1)[1].useStateDbOnly,true);
  f.indexError = Object.assign(new Error("private failure details"),{failure:"incompatible",method:"thread/list"});
  await f.send("/sessions Title");
  assert.match(f.sent.at(-1),/Title preview/);
  const [first,retry] = f.calls.slice(-2).map(([,p])=>p);
  assert.deepEqual(first,{...retry,useStateDbOnly:true});
  assert.equal(retry.currentAccountOnly,true);
  assert.equal(retry.searchTerm,"Title");
  f.indexError.failure="timeout";
  const n=f.calls.length;
  await f.send("/sessions");
  assert.equal(f.calls.slice(n).filter(([m])=>m==="thread/list").length,1);
  assert.match(f.sent.at(-1),/读取会话列表超时/);
  assert.doesNotMatch(f.sent.at(-1),/private|登录/);
  f.indexError=null;
  await f.send("/use 1");
  assert.match(f.sent.at(-1),/请先发送/);
});

test("a failed menu delivery cannot retarget the next message; adjacent selection and follow-up are ordered",async t=>{
  const f=await fixture(t);
  await f.configure();
  let sends=0;
  await f.send("/sessions",{reply:async value=>{
    if (!sends++) throw Error("private transport error");
    f.sent.push(value);
  }});
  assert.match(f.sent.at(-1),/未确认查询结果送达/);
  await Promise.all([f.send("/use 1"),f.send("not on an old thread")]);
  assert.ok(!f.calls.some(([m])=>m==="turn/start"));
  await Promise.all([f.send("/sessions"),f.send("/use 1"),f.send("continue here")]);
  assert.equal(f.calls.filter(([m])=>m==="turn/start").length,1);
  assert.equal(f.calls.find(([m])=>m==="turn/start")[1].threadId,thread.id);
});

test("a single private message can select and submit, but never to an archived or unlisted ID",async t=>{
  const f=await fixture(t);
  await f.configure();
  await f.send("/sessions");
  await f.send("/use 2 must not run");
  await f.send("/切换 1 接着做\n第二段");
  assert.equal(f.sent.at(-1),"done");
  assert.equal(f.calls.at(-1)[1].input[0].text,"接着做\n第二段");
  await f.send("/archive");
  await f.send("/use 1 not writable");
  assert.match(f.sent.at(-1),/未归档/);
  await f.send("/projects");
  await f.send("/project 1 project task");
  assert.equal(f.sent.at(-1),"done");
  assert.equal(f.calls.find(([m])=>m==="thread/start")[1].projectId,"p");
  assert.equal(f.calls.filter(([m])=>m==="turn/start").length,2);
});

test("history pagination relocates the same public turn after desktop activity, without splicing new answers",async t=>{
  const f=await fixture(t);
  await f.configure();
  await f.send("/sessions");
  await f.send("/use 1");
  const turn=(id,text)=>({id,items:[{type:"agentMessage",text}]});
  f.turns=[turn("old","x".repeat(600)+"original ending")];
  await f.send("/last");
  f.turns.unshift(turn("new","z".repeat(600)+"unrelated"));
  await f.send("/more");
  assert.match(f.sent.at(-1),/original ending/);
  assert.doesNotMatch(f.sent.at(-1),/unrelated/);
  await f.send("/last");
  f.turns=[];
  await f.send("/more");
  assert.match(f.sent.at(-1),/已变化/);
});

test("requests received before turn/start wait for its exact ID and never accept other turns",async()=>{
  const events={},job={},messages=[];
  let start;
  const task=runRemoteTurn({events,job,threadId:"t",input:[],rpc:async()=>new Promise(resolve=>{start=resolve;}),
    policy:{timeoutMs:3000},onEvent:()=>{},reply:async value=>messages.push(value)});
  const prompt={threadId:"t",turnId:"right",questions:[{id:"q",question:"choose",isSecret:false}]};
  const other=events.request("item/tool/requestUserInput",{...prompt,turnId:"other"});
  const requested=events.request("item/tool/requestUserInput",prompt);
  assert.equal(messages.length,0);
  start({turn:{id:"right"}});
  assert.equal(await other,null);
  await wait(()=>messages.length===1);
  assert.equal(job.pending.respond("answer","yes"),true);
  assert.deepEqual(await requested,{answers:{q:{answers:["yes"]}}});
  events.notify("turn/completed",{threadId:"t",turn:{id:"right",status:"completed",items:[{type:"agentMessage",text:"ok"}]}});
  assert.equal(await task,"ok");
});

test("desktop doctor uses only a nonexistent project and emits no account or thread identifiers", async()=>{
  const methods=[];
  const health=await checkDesktopIndex({workdir:path.resolve("fixture")},async(c,options,run)=>run(async(m,p)=>{
    methods.push(m);
    if(m==="account/read")return {account:{email:"secret@example.test"}};
    assert.equal(p.currentAccountOnly,true);assert.equal(p.useStateDbOnly,true);
    assert.match(p.cwd,/bridge-check-[a-f0-9-]{36}$/);
    return {data:[thread]};
  },c));
  assert.deepEqual(methods,["account/read","thread/list"]);
  assert.equal(health.state,"ready");
  assert.doesNotMatch(JSON.stringify(health),/secret|Personal|fixture/);
});

test("desktop link cannot be enabled through generic configuration or a replayed sidebar ticket",async()=>{
  let writes=0;
  const call=createBridge({fetcher:async (url,options)=>{
    if(url.endsWith("/remote")){
      if(options.method==="POST"){writes++;assert.equal(JSON.parse(options.body).version,"off");}
      return Response.json({enabled:writes===1,eligible:true,owner:"…123456",version:"off"});
    }
    return Response.json({services:[{bot:record,service:{state:"running"}}]});
  }});
  const args={botId:record.id,revision:record.updatedAt,remote:true};
  await assert.rejects(call("bridge_configure",{botId:record.id,remote:true}));
  await assert.rejects(call("bridge_settings_prepare",{...args,memory:true}));
  const result=await call("bridge_settings_prepare",args);
  assert.equal(writes,0);assert.deepEqual(result.content,[]);
  const {ticket}=result._meta["chat-bridge/settings"];
  await call("bridge_settings_apply",{ticket});
  await assert.rejects(call("bridge_settings_apply",{ticket}));
  assert.equal(writes,1);
});
