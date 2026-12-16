import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import {createBindingManager} from "../src/bindingManager.js";
import {createBotStore} from "../src/botStore.js";
import {createQuickClaims, quickInbound, verifiedScanner} from "../src/quickChat.js";
import {createServiceManager} from "../src/serviceManager.js";
import {createPlatformRuntime} from "../src/platformRuntime.js";
import {createThreadStore} from "../src/threadStore.js";
import {loadManagerConfig} from "../src/config.js";

async function until(check) {
  for (let i=0; i<220; i++) { const result=await check(); if (result) return result; await new Promise(r=>setTimeout(r,7)); }
  assert.fail("Quick chat fixture did not settle");
}
async function lab(t, platform) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"codex-quick-chat-"));
  const config=loadManagerConfig(); config.codex.workdir=root;
  config.runtime={...config.runtime,managerStateDir:root,botsStateDir:path.join(root,"bots"),logDir:path.join(root,"logs")};
  const store=createBotStore(path.join(root,"records.json")), claims=createQuickClaims(store), calls=[], replies=[];
  let incoming,history;
  const service=createServiceManager(config,store,{quickClaims:claims,createRuntime(cfg,hooks) {
    history=createThreadStore(cfg.runtime.sessionThreadStorePath);
    return createPlatformRuntime(cfg,{...hooks,store:history,runner:{async run(input) { calls.push(input);return {message:"fixture answer",threadId:"fixture-thread"}; }},
      adapterFactory(_,h) {incoming=h.onMessage; return {async start(){h.onState("running");},async stop(){}};}});
  }});
  const responses=platform==="weixin" ? [{qrcode:"device",qrcode_img_content:"https://example.com/qr"},
    {status:"confirmed",ilink_bot_id:"bot-b",bot_token:"test-only",ilink_user_id:"owner",baseurl:"https://ilinkai.weixin.qq.com"}] :
    platform==="wecom" ? [{data:{scode:"dev",auth_url:"https://example.com/qr"}},{data:{status:"success",bot_info:{botid:"bot-b",secret:"test-only"}}}] :
    [{nonce:"dev"},{device_code:"dev",verification_uri_complete:"https://example.com/qr"},{status:"success",client_id:"bot-b",client_secret:"test-only"}];
  const bind=createBindingManager(config,store,service,{quickClaims:claims,quickPollMs:4,qr:async()=>"fixture",
    fetch:async()=>{assert.ok(responses.length); return {ok:true,json:async()=>responses.shift()};}});
  t.after(async()=>{bind.close();await service.stopAll();if(path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith("codex-quick-chat-")) await fs.rm(root,{recursive:true,force:true});});
  const s=bind.start({platform,quick:true,autoStart:true});
  const bound=await until(async()=>{const r=await bind.quickStatus(s.id);return ["claim","ready"].includes(r.quick?.phase)&&r;});
  let n=0;
  const send=(text,userId="owner",chatType="p2p")=>incoming({text,userId,chatType,chatId:"chat",id:String(++n),reply:async(v,final)=>replies.push({v,final})});
  const drain=()=>until(async()=>{const {service:s}=(await service.listStatuses())[0];return !s.queue.activeCount&&!s.queue.pendingCount;});
  return {bound,bind,store,service,calls,replies,send,drain,history};
}
for (const platform of ["weixin","wecom","dingtalk"]) test(platform+": mobile authorization to private conversation, without a panel poll or a typed ID",async t=>{
  const f=await lab(t,platform), {id,quick}=f.bound, direct=platform==="weixin";
  assert.equal(quick.phase,direct?"ready":"claim"); assert.equal(quick.transport,"running");
  const code=quick.code;
  await f.send("抢先发言","stranger"); await f.send("群消息","owner","group"); assert.equal(f.calls.length,0);
  if(!direct){
    assert.equal((await f.store.get(id)).autoStart,false);
    assert.match(code,/^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    assert.ok(!JSON.stringify(await f.bind.get(id)).includes(code));
    assert.ok(!JSON.stringify(await f.store.list()).includes(code));
    await f.send("/pair "+code+" 不执行","owner","group");
    await f.send("/pair XXXXX-XXXXX 不执行"); await f.send("/pair "+code+" 不执行","","p2p");
    assert.equal(f.calls.length,0);
  }
  await f.send(direct?"你好":"/pair "+code+" 你好"); await f.drain();
  assert.equal(f.calls[0].prompt,"你好"); assert.equal((await f.bind.quickStatus(id)).quick.phase,"ready");
  if(!direct) { await f.send("/pair "+code+" 重放"); await f.send("/pair "+code+" 重放","stranger"); }
  await f.send("第二条"); await f.drain(); assert.equal(f.calls.length,2);assert.equal(f.calls[1].resumeSessionId,"fixture-thread");
  assert.deepEqual((await f.store.get(id)).allowedOpenIds,["owner"]);assert.equal((await f.store.get(id)).autoStart,true);
  const history=(await f.history.get("p2p:chat")).history;
  assert.deepEqual(history.map(h=>h.userPrompt),["你好","第二条"]);assert.equal(f.replies.at(-1).v,"fixture answer");
  await f.service.stop(id); await f.service.startAutoStartBots(); await f.send("还在吗");await f.drain();
  assert.equal(f.calls[2].resumeSessionId,"fixture-thread");
});
test("a proof is private, expires, and cannot override a competing change, cross bot or be redeemed twice",async()=>{
  let clock=100,saves=0,competing=false;
  const bot={id:"fixture",quickPrivate:true,requireAccessList:true,sandbox:"read-only",updatedAt:"first"};
  const claims=createQuickClaims({async claimQuick(id,sender,rev){saves++;assert.equal(rev,"first");if(competing)throw Error("changed");return {...bot,allowedOpenIds:[sender]};}},{now:()=>clock,ttl:60});
  const view=claims.arm(bot,true); const cmd="/pair "+view().code+" 你好";
  assert.equal(await claims.redeem("another","owner",cmd),null);
  clock+=61; assert.equal(await claims.redeem(bot.id,"owner",cmd),null); assert.equal(view().code,undefined);
  const again=claims.arm(bot,false);const second="/pair "+again().code;
  competing=true;await assert.rejects(claims.redeem(bot.id,"owner",second));assert.equal(again().phase,"expired");
  competing=false;const third=claims.arm(bot,false), proof="/pair "+third().code;
  const [a,b]=await Promise.all([claims.redeem(bot.id,"one",proof),claims.redeem(bot.id,"two",proof)]);
  assert.deepEqual(a.saved.allowedOpenIds,["one"]);assert.equal(b,null);assert.equal(saves,2);
  assert.equal(verifiedScanner("wecom",{platformConfig:{ownerId:"guess"}}),"");
  assert.equal(verifiedScanner("weixin",{platformConfig:{ownerId:" "}}),"");
  for(const chatType of ["unknown","group","p2p"]) {
    const conf={bot:{quickPrivate:true},feishu:{allowedOpenIds:new Set(),allowedChatIds:new Set()}};
    assert.equal(await quickInbound(conf,{chatId:"a",userId:"foo",chatType,text:"/codex status"}),null);
  }
});
