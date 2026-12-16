import test from "node:test";
import assert from "node:assert/strict";
import { createPanelPairing } from "../plugins/codex-chat-bridge/panel-pairing.mjs";
import { tools, validate } from "../plugins/codex-chat-bridge/tools.mjs";

const secret = r => r._meta["chat-bridge/pairing"];
const req = { action:"create", platform:"wecom" }, id = "new-bot";
function fixture() {
  const f = { time:100, reads:0, creates:0, saves:0, starts:0, bound:id,
    bot:{ id, updatedAt:"v1", requireAccessList:true, sandbox:"read-only", allowedOpenIds:[], allowedChatIds:[], autoStart:false },
    service:{state:"stopped", queue:{}} };
  const flow = createPanelPairing({ now:() => f.time,
    create:async a => { f.creates++; return {id, platform:a.platform, state:"waiting",expiresAt:60000}; },
    resume:async (botId,action) => { f.lastResume={botId,action}; return {id:"resume-session",botId,state:"connected",quick:{phase:"claim",code:"TEST2-DEMO3"}}; },
    read:async (_, action) => { f.reads++; return {id, state:action==="cancel"?"cancelled":"connected",botId:f.bound}; },
    readQuick:async (_,retry) => { f.reads++;if(retry)f.phase="starting";
      return {id, botId:id, state:"connected",quick:{phase:f.phase, ...(f.phase==="claim"?{code:"TEST2-DEMO3"}:{})}}; },
    present:x => ({content:[{type:"text",text:JSON.stringify(x)}]}),
    get:async () => ({bot:f.bot, service:f.service}),
    save:async p => { f.saves++; assert.equal(p.expectedUpdatedAt, f.bot.updatedAt); Object.assign(f.bot, p, {updatedAt:"v2"}); return {bot:f.bot}; },
    start:async () => { f.starts++; if(f.failStart) throw Error("offline"); return f.service={state:"running"}; }
  });
  const act = a => { validate("bridge_pair_prepare",a); return flow.apply(secret(flow.prepare(a)).ticket); };
  return { f, flow, act };
}
test("sidebar tickets are component-only, action-bound, expiring and consumed before a concurrent submit", async () => {
  const {f, flow} = fixture();
  for (const n of ["bridge_pair_prepare","bridge_pair_apply"]) assert.deepEqual(tools.find(t=>t.name===n)._meta.ui.visibility,["app"]);
  const a = {...req}, prepared = flow.prepare(a), {ticket} = secret(prepared); a.platform = "dingtalk";
  assert.deepEqual(prepared.content,[]); assert.equal(prepared.structuredContent,undefined); assert.equal(f.creates,0);
  const first = flow.apply(ticket);
  await assert.rejects(flow.apply(ticket),/过期|提交/);
  const created = await first;
  assert.equal(JSON.parse(created.content[0].text).platform,"wecom"); assert.equal(f.creates,1);
  assert.ok(!JSON.stringify(created.content).includes(secret(created).pairing));
  const expired = secret(flow.prepare(req)).ticket; f.time += 30001;
  await assert.rejects(flow.apply(expired),/过期/); assert.equal(f.creates,1);
});
test("reopening a bot card restores only its private first message, without a new platform QR",async()=>{
  const {f,act}=fixture();
  for(const action of ["resume","repair"]) {
    for(const args of [{action},{action,botId:id,platform:"feishu"},{action,botId:id,autoStart:true}]) assert.throws(()=>validate("bridge_pair_prepare",args));
    const r=await act({action,botId:id});
    assert.deepEqual(f.lastResume,{action,botId:id});assert.equal(secret(r).quick.code,"TEST2-DEMO3");
    assert.ok(!JSON.stringify(r.content).includes("TEST2-DEMO3"));assert.equal(f.creates,0);
  }
});
test("quick binding keeps its first-message proof out of content and keeps polling after platform binding",async()=>{
  const {act,f}=fixture(), {pairing}=secret(await act({...req,mode:"quick"}));
  const poll=()=>act({action:"poll",pairing});
  f.phase="error";assert.equal(secret(await poll()).quick.phase,"error");
  assert.equal(secret(await act({action:"retry",pairing})).quick.phase,"starting");
  f.phase="claim";const waiting=await poll();
  assert.equal(secret(waiting).quick.code,"TEST2-DEMO3");assert.ok(!JSON.stringify(waiting.content).includes("TEST2-DEMO3"));
  assert.equal(secret(waiting).canConnect,false);
  await assert.rejects(act({action:"connect",pairing,allowedUserIds:["other"]}));
  f.phase="ready";assert.equal(secret(await poll()).quick.phase,"ready");
  assert.equal(secret(await poll()).quick.code,undefined);assert.equal(f.saves,0);
});
test("only the scanner's fresh staged bot can be activated; a missed final poll can be recovered", async () => {
  const {f, act} = fixture(); const {pairing} = secret(await act(req));
  const activate = {action:"connect",pairing,allowedUserIds:["user-one"]};
  await assert.rejects(act(activate),/本次新绑定/);
  assert.equal(secret(await act({action:"poll",pairing})).canConnect,true);
  assert.equal(secret(await act({action:"poll",pairing})).canConnect,true);
  assert.equal(f.reads,1); assert.equal(f.starts,0); assert.equal(f.saves,0);
  f.failStart = true; await assert.rejects(act(activate),/名单已保存/);
  await assert.rejects(act({...activate,allowedUserIds:["different"]}),/不同的名单/);
  f.failStart = false; await act(activate); assert.deepEqual(f.bot.allowedOpenIds,["user-one"]);
  assert.equal(f.bot.autoStart,false); assert.equal(f.saves,1); assert.equal(f.starts,2);
  await act(activate); assert.equal(f.starts,2); f.time += 61000;
  await assert.rejects(async()=>act(activate),/已结束/);
});
test("duplicate scan, competing changes, missing scopes and a foreign pairing cannot start a listener", async () => {
  for (const scenario of ["duplicate","changed","busy"]) {
    const {f, act} = fixture(); if(scenario==="duplicate") f.bound="existing";
    const {pairing} = secret(await act(req)); await act({action:"poll",pairing});
    if(scenario==="changed") f.bot.updatedAt="manual";
    if(scenario==="busy") f.service.queue.pendingCount=1;
    for(const extra of [{},{allowedUserIds:[]},{allowedChatIds:["c"],allowedUserIds:["u"]},{allowedUserIds:["u"],sandbox:"workspace-write"}])
      assert.throws(()=>validate("bridge_pair_prepare",{action:"connect",pairing,...extra}));
    await assert.rejects(act({action:"connect",pairing,allowedChatIds:["room"],autoStart:true}));
    await assert.rejects(async()=>act({action:"poll",pairing:"x".repeat(32)}));
    assert.equal(f.saves,0); assert.equal(f.starts,0);
  }
});
