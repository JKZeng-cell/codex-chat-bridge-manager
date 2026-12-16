import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import * as Lark from "@larksuiteoapi/node-sdk";
import { createBridgeRuntime } from "../src/bridgeRuntime.js";
import { buildRuntimeConfigFromBot, loadManagerConfig } from "../src/config.js";
import { createThreadStore } from "../src/threadStore.js";
import {createQuickClaims} from "../src/quickChat.js";
import {createBotStore} from "../src/botStore.js";
import {createCodexRunner} from "../src/codexRunner.js";
import {createRemoteCodex} from "../src/remoteCodex.js";
import {randomUUID} from "node:crypto";

test("Feishu events resolve assigned skills, preserve the same native thread and do not dispatch unauthorized skills", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-feishu-plugin-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  let handler, requests = 0;
  t.mock.method(Lark.WSClient.prototype, "start", async () => {});
  let transport="connecting";
  t.mock.method(Lark.WSClient.prototype, "getConnectionStatus", () => ({state:transport}));
  t.mock.method(Lark.WSClient.prototype, "close", () => {});
  t.mock.method(Lark.EventDispatcher.prototype, "register", function (events) {
    handler = events["im.message.receive_v1"] || handler; return this;
  });
  for (const method of ["request", "post", "get", "put", "patch", "delete"]) {
    t.mock.method(Lark.defaultHttpInstance, method, async () => {
      requests++; return { code: 0, tenant_access_token: "fixture-token", expire: 7200, data: { message_id: "fixture-message", reaction_id: "fixture-reaction", card_id: "fixture-card" } };
    });
  }
  const base = loadManagerConfig();
  base.runtime = { ...base.runtime, botsStateDir: dir, logDir: path.join(dir, "logs") };
  const root = path.join(dir, "skills"), skill = path.join(root, "notes", "SKILL.md");
  await fs.mkdir(path.dirname(skill), { recursive: true }); await fs.writeFile(skill, "---\nname: notes\n---\nFixture");
  base.skills = { ...base.skills, roots: [root], bundledRoots: [] };
  const bots=createBotStore(path.join(dir,"records.json"));
  const bot=await bots.save({ id: "feishu-fixture", appId: "fixture-app", appSecret: "fixture-secret", quickPrivate:true,
    requireAccessList:true,sandbox:"read-only",autoStart:false,workdir: dir, preferredSkills: [skill], attachmentsEnabled: false, replySkillEnabled: false, streamingCardEnabled: false });
  const claims=createQuickClaims(bots), claim=claims.arm(bot,false);
  const config = buildRuntimeConfigFromBot(bot, base);
  config.codex = { ...config.codex, cliBin: process.execPath, cliMode: "local", localCliPath: path.resolve("test/fixtures/codex-process.mjs"), extraArgs: ["--fixture-scenario", "normal"] };
  const routed=[];
  const controls=[], summaries=[];
  const desktop=createRemoteCodex(base,bots,async(c,options,run)=>run(async(method,args)=>{
    if(method==="account/read")return {userId:"fixture-user",account:{type:"chatgpt"}};
    assert.equal(method,"thread/list");
    assert.equal(args.useStateDbOnly,true);
    assert.equal(args.currentAccountOnly,true);
    return {data:[{id:randomUUID(),name:"Fixture notes",source:"vscode",cwd:dir,status:{type:"active"}}]};
  },c,{}));
  const runtime = createBridgeRuntime(config,{remote:{async handle(c,m){
    if(!c.codex.nativeChats)return false;
    if(m.text.startsWith("/sessions"))controls.push([m.userId,m.chatType,m.text]);
    return desktop.handle(c,{...m,reply:async text=>{await m.reply(text);summaries.push(text);}});
  }},prepareNative:async()=>randomUUID(),runner:{async run(a){
    if(!config.codex.nativeChats)return createCodexRunner(config).run(a);
    routed.push(a);return {threadId:a.resumeSessionId,message:"synthetic result",durationMs:1};
  }},async claimQuick(sender,text){
    const r=await claims.redeem(bot.id,sender,text);if(r)config.feishu.allowedOpenIds=new Set(r.saved.allowedOpenIds);return r;
  }});
  await runtime.start(); t.after(() => runtime.stop());
  assert.equal(runtime.getStatus().state,"starting"); transport="connected"; assert.equal(runtime.getStatus().state,"running");
  const store = createThreadStore(config.runtime.sessionThreadStorePath);
  const send = (id, text, user="owner", type="p2p") => handler({ sender: { sender_type: "user", sender_id: { open_id: user } }, message: {
    message_id: id, chat_id: "fixture", chat_type: type, message_type: typeof text==="string"?"text":"post", content: JSON.stringify(typeof text==="string"?{text}:text) } });
  async function wait(check) {
    for (let i = 0; i < 300; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 10)); }
    assert.fail("Fixture did not finish");
  }
  const code=claim().code;
  await send("stranger","unauthorized","other"); await send("group","/pair "+code,"owner","group");
  assert.ok(runtime.getStatus().lastPrivateEventAt); assert.equal(runtime.getStatus().lastMessageAt,"");
  for (const [n, text] of [{zh_cn:{content:[[{tag:"text",text:"/pair"}],[{tag:"text",text:code+" /codex /skill notes summarize this"}]]}},
    {content:[[{tag:"text",text:"continue"}]]}].entries()) {
    await send("msg-" + n, text);
    await wait(async () => (await store.get("p2p:fixture"))?.history?.filter((h) => h.status === "completed" && h.deliveryStatus==="delivered").length === n + 1 && !runtime.getStatus().queue.activeCount);
  }
  const priorRequests=requests;
  await send("denied", "/codex /skill unknown do not run"); await wait(() => requests > priorRequests);
  assert.deepEqual((await bots.get(bot.id)).allowedOpenIds,["owner"]);
  assert.ok(!JSON.stringify(await store.list()).includes(code));
  const metas = (await fs.readdir(config.runtime.logDir)).filter((s) => s.endsWith(".metadata.json")).sort();
  assert.equal(metas.length, 2);
  const [first, second] = await Promise.all(metas.map(async (p) => JSON.parse(await fs.readFile(path.join(config.runtime.logDir, p), "utf8"))));
  assert.match(first.args.at(-1), /\$notes/);
  assert.ok(second.args.includes("resume")); assert.ok(second.args.includes("fixture-thread"));
  assert.equal((await store.get("p2p:fixture")).threadId, "fixture-thread");
  config.codex.nativeChats=true;
  const paired=await bots.get(bot.id);
  const grant=await desktop.configure(paired,{enabled:true,revision:paired.updatedAt,version:"off"});
  await send("remote-stranger","/sessions","other");
  await send("remote-group","/codex /sessions","owner","group");
  await send("remote","/sessions");
  await send("remote-prefix","/codex /sessions notes");
  await wait(()=>summaries.length===2 && !runtime.getStatus().queue.pendingCount);
  assert.deepEqual(controls,[["owner","p2p","/sessions"],["owner","p2p","/sessions notes"]]);
  for(const response of summaries)assert.match(response,/Fixture notes[\s\S]*\/use/);
  const voice = (id,user,text) => handler({ sender:{sender_type:"user",sender_id:{open_id:user}},
    message:{message_id:id,chat_id:"fixture",chat_type:"p2p",message_type:"audio",content:JSON.stringify({text})}});
  await voice("stranger-v","other","目前有哪些在进展中的会话？");
  await voice("v","owner","目前有哪些在进展中的会话？");
  await voice("v","owner","重复的消息");
  await voice("blocked-v","owner","/send-file secret");
  await wait(()=>!runtime.getStatus().queue.pendingCount);
  assert.equal(summaries.length,3);
  assert.match(summaries.at(-1),/运行中 · Fixture notes/);
  await desktop.configure(paired,{enabled:false,revision:paired.updatedAt,version:grant.version});
  assert.equal(routed.length,0);
  for(const [i,text] of ["/new 整理旅行预算","再详细一点","修复数据库连接超时","回到之前的旅行经费"].entries()){
    await send("topic-"+i,text);
    await wait(()=>routed.length===i+1 && !runtime.getStatus().queue.activeCount);
  }
  const ids=routed.map(a=>a.resumeSessionId);
  assert.equal(ids[1],ids[0]);assert.notEqual(ids[2],ids[0]);assert.equal(ids[3],ids[0]);
  assert.ok((await store.list()).some(r=>r.title==="整理旅行预算" && r.history.length===3));
});
