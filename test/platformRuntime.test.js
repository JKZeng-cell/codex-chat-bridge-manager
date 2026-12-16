import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { loadManagerConfig, buildRuntimeConfigFromBot } from "../src/config.js";
import { createPlatformRuntime } from "../src/platformRuntime.js";
import { createThreadStore } from "../src/threadStore.js";
import { createBotStore } from "../src/botStore.js";
import { compressSessionRecord } from "../src/sessionCompression.js";
import { createPlatformAdapter } from "../src/platformAdapters.js";
import { EventEmitter } from "node:events";
import { createCodexRunner } from "../src/codexRunner.js";
import {randomUUID} from "node:crypto";

async function fixture(t, runner, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "platform-runtime-"));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const managerConfig = loadManagerConfig();
  managerConfig.runtime.botsStateDir = dir;
  const config = buildRuntimeConfigFromBot({ id: "wecom-test", platform: "wecom", name: "Team", appId: "app", appSecret: "secret", maxConcurrentJobs: 2 }, managerConfig);
  const store = createThreadStore(config.runtime.sessionThreadStorePath);
  let handlers;
  const runtime = createPlatformRuntime(config, { ...options, runner, store, adapterFactory(_config, hooks) {
    handlers = hooks;
    return { async start() { hooks.onState("running"); }, async stop() {} };
  } });
  const replies = [];
  const message = (id, text, chatId = "chat-one") => ({ id, text, chatId, userId: "owner", chatType: "p2p", async reply(content, finish) { replies.push({ content, finish }); } });
  async function drain() {
    for (let i = 0; i < 200; i++) {
      const queue = runtime.getStatus().queue;
      if (!queue.activeCount && !queue.pendingCount) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Queue did not drain");
  }
  await runtime.start();
  return { config, store, runtime, handlers, replies, message, drain, dir };
}

test("a native completed-but-hung Codex process delivers its final reply and releases the platform queue", async (t) => {
  let f;
  f = await fixture(t, { run(input) { return createCodexRunner(f.config, { completionGraceMs: 30 }).run(input); } }, { replyIntervalMs: 1 });
  f.config.codex = { cliMode: "local", cliBin: process.execPath, localCliPath: path.resolve("test/fixtures/codex-process.mjs"),
    workdir: f.dir, addDirs: [], extraArgs: ["--fixture-scenario", "complete-hang"], timeoutMs: 5000 };
  f.config.runtime.logDir = path.join(f.dir, "runs");
  await f.handlers.onMessage({ ...f.message("native-hang", "fixture"), streamingMode: "replace" });
  await f.drain();
  const record = (await f.store.get("p2p:chat-one")).history[0];
  assert.equal(record.status, "completed");
  assert.equal(record.deliveryStatus, "sent");
  assert.equal(f.replies.at(-1).content, "最终答复：中文🙂");
  assert.equal(f.replies.at(-1).finish, true);
  await f.runtime.stop();
});

test("new platform runtime deduplicates messages, resumes per-chat threads, and stores readable history", async (t) => {
  const calls = [];
  const f = await fixture(t, { async run(input) { calls.push(input); return { message: "answer", threadId: "thread-1", durationMs: 1 }; } });
  await f.handlers.onMessage(f.message("one", "first")); await f.drain();
  await f.handlers.onMessage(f.message("one", "first"));
  await f.handlers.onMessage(f.message("two", "/codex second")); await f.drain();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].resumeSessionId, "thread-1");
  assert.equal(calls[1].prompt, "second");
  const record = await f.store.get("p2p:chat-one");
  assert.equal(record.history.length, 2);
  assert.equal(record.history[1].responseText, "answer");
  await f.runtime.stop();
});

test("same-chat jobs serialize while different chats may run concurrently", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = [];
  const f = await fixture(t, { async run(input) { started.push(input.prompt); if (input.prompt === "first") await gate; return { message: input.prompt, threadId: input.prompt }; } });
  await f.handlers.onMessage(f.message("one", "first"));
  await f.handlers.onMessage(f.message("two", "second"));
  await f.handlers.onMessage(f.message("three", "other", "chat-two"));
  for (let i = 0; i < 100 && !started.includes("other"); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(started.sort(), ["first", "other"]);
  await assert.rejects(f.runtime.stop(), /任务/);
  release(); await f.drain();
  assert.equal(started.includes("second"), true);
  await f.runtime.stop();
});

test("plugin chooses topics after queued predecessors, can revisit a topic and never carries memory into a temporary or different chat",async t=>{
  const calls=[],f=await fixture(t,{async run(a){calls.push(a); return {threadId:a.resumeSessionId,message:"fixture answer"};}},{prepareNative:async()=>randomUUID()});
  f.config.codex.nativeChats=true;
  for(const [i,p] of ["写一份旅行预算","再短一点","另一个问题：帮我修复登录报错","回到之前的旅行预算，增加经费","/new 写一份旅行预算"].entries())
    await f.handlers.onMessage(f.message(String(i),p));
  await f.drain();
  assert.equal(calls.length,5);
  const ids=calls.map(a=>a.resumeSessionId);assert.equal(ids[0],ids[1]);assert.notEqual(ids[0],ids[2]);assert.equal(ids[3],ids[0]);assert.notEqual(ids[4],ids[0]);
  await f.handlers.onMessage(f.message("other","继续","another"));await f.drain();assert.ok(!ids.includes(calls.at(-1).resumeSessionId));
  assert.equal((await f.store.list()).length,4);
  f.config.feishu.sessionThreadsEnabled=false;
  await f.handlers.onMessage(f.message("temp","继续"));await f.drain();assert.equal(calls.at(-1).resumeSessionId,undefined);
  assert.ok((await f.store.list()).some(r=>r.temporary && !r.threadId));await f.runtime.stop();
});

test("compressed context and selected skills are supplied on the next platform message", async (t) => {
  const calls = [];
  const f = await fixture(t, { async run(input) { calls.push(input); return { message: "answer", threadId: "thread" }; } });
  f.config.bot.preferredSkills = ["C:/skills/test/SKILL.md"];
  await f.handlers.onMessage(f.message("one", "prior request")); await f.drain();
  await f.store.update("p2p:chat-one", (record) => compressSessionRecord(record));
  await f.handlers.onMessage(f.message("two", "continue")); await f.drain();
  assert.equal(calls[1].resumeSessionId, "");
  assert.match(calls[1].prompt, /prior request/);
  assert.match(calls[1].prompt, /C:\/skills\/test\/SKILL.md/);
  await f.runtime.stop();
});

test("group prefix and allowlists protect local command execution", async (t) => {
  let count = 0;
  const f = await fixture(t, { async run() { count++; return { message: "ok" }; } });
  await f.handlers.onMessage({ ...f.message("one", "unprefixed"), chatType: "group" });
  f.config.feishu.allowedOpenIds = new Set(["allowed"]);
  await f.handlers.onMessage(f.message("two", "not allowed"));
  await f.drain(); assert.equal(count, 0);
  await f.runtime.stop();
});

test("all three non-Feishu transports dispatch assigned skills once, reject unknown skills and suppress memory when disabled", async (t) => {
  const calls = [];
  const f = await fixture(t, { async run(input) { calls.push(input); return { message: "fixture", threadId: "thread-new" }; } });
  const root = path.join(f.dir, "skills"), file = path.join(root, "notes", "SKILL.md");
  await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, "---\nname: notes\n---\nFixture");
  f.config.skills = { roots: [root] }; f.config.bot.preferredSkills = [file];
  f.config.feishu.sessionThreadsEnabled = false;
  for (const platform of ["wecom", "weixin", "dingtalk"]) {
    f.config.bot.platform = platform;
    await f.store.set("p2p:" + platform, { sessionKey: "p2p:" + platform, threadId: "prior-thread", compressedSummary: "private-old-summary", history: [] });
    await f.handlers.onMessage(f.message(platform + "-one", "/codex /skill notes hello", platform));
    await f.handlers.onMessage(f.message(platform + "-two", "/codex /skill hidden hello", platform)); await f.drain();
    const records = (await f.store.get("p2p:" + platform)).history;
    assert.deepEqual(records.map((h) => h.status), ["completed", "failed"]);
  }
  assert.equal(calls.length, 3);
  for (const c of calls) { assert.equal(c.resumeSessionId, undefined); assert.match(c.prompt, /\$notes/); assert.doesNotMatch(c.prompt, /private-old-summary/); }
  await f.runtime.stop();
});

test("execution failure is stored and replied without marking transport offline", async (t) => {
  const f = await fixture(t, { async run() { throw new Error("execution failed"); } });
  await f.handlers.onMessage(f.message("one", "test")); await f.drain();
  assert.equal((await f.store.get("p2p:chat-one")).history[0].status, "failed");
  assert.match(f.replies.at(-1).content, /execution failed/);
  assert.equal(f.runtime.getStatus().state, "running");
  await f.runtime.stop();
});

test("accepted messages acknowledge while queued, but duplicate and forbidden messages do not", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  let calls = 0;
  const f = await fixture(t, { async run() { calls++; await gate; return { message: "answer" }; } });
  for (const platform of ["wecom", "dingtalk", "weixin"]) {
    f.config.bot.platform = platform;
    await f.handlers.onMessage(f.message(platform, "request"));
  }
  await f.handlers.onMessage(f.message("wecom", "duplicate"));
  f.config.feishu.allowedOpenIds = new Set(["other"]);
  await f.handlers.onMessage(f.message("forbidden", "request"));
  for (let i = 0; i < 100 && f.replies.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(f.replies.length, 3);
  assert.equal(f.replies.every((reply) => reply.finish === false && /收到/.test(reply.content)), true);
  assert.equal(calls, 1);
  release(); await f.drain(); await f.runtime.stop();
});

test("authorized voice questions wait for receipt; empty, sensitive and duplicate transcripts cannot run",async t=>{
  const prompts = [];
  const f = await fixture(t,{async run({prompt}) {prompts.push(prompt);return {message:"answer"};}});
  const gate = Promise.withResolvers();
  const msg = {...f.message("voice1","整理这次会议"),voice:true};
  f.config.feishu.allowedOpenIds.add("owner");
  await f.handlers.onMessage({...msg,userId:"someone"});
  assert.equal(f.replies.length,0);
  await f.handlers.onMessage({...msg,async reply(text,finish) {
    await msg.reply(text,finish);
    if (!finish) await gate.promise;
  }});
  await f.handlers.onMessage(msg);
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.deepEqual(prompts,[]);
  assert.equal(f.replies.length,1);
  assert.match(f.replies[0].content,/收到语音/);
  gate.resolve();
  await f.drain();
  for (const text of ["","/approve 123","/pair ABCDE-23456","/codex /stop"])
    await f.handlers.onMessage({...msg,id:randomUUID(),text});
  await f.drain();
  assert.deepEqual(prompts,["整理这次会议"]);
  await f.runtime.stop();
});

test("failed acknowledgement and final delivery do not rerun Codex or mark completed execution failed", async (t) => {
  let count = 0;
  const f = await fixture(t, { async run() { count++; return { message: "answer" }; } });
  const message = { ...f.message("one", "request"), async reply() { throw new Error("unavailable transport"); } };
  await f.handlers.onMessage(message); await f.drain();
  await f.handlers.onMessage(message); await f.drain();
  const record = (await f.store.get("p2p:chat-one")).history[0];
  assert.equal(count, 1);
  assert.equal(record.status, "completed");
  assert.equal(record.deliveryStatus, "failed");
  assert.match(record.deliveryError, /unavailable transport/);
  assert.match(record.deliveryWarning, /接收确认/);
  await f.runtime.stop();
});

test("a stalled acknowledgement settles before execution, without pinning the task queue", async (t) => {
  let ran = false;
  let timedOut = false;
  const f = await fixture(t, { async run() { assert.ok(timedOut); ran = true; return { message: "answer" }; } }, { replyTimeoutMs: 20 });
  const message = { ...f.message("slow-ack", "request"), async reply(content, finish, { signal }) {
    if (!finish) return new Promise((_, reject) => signal.addEventListener("abort", () => { timedOut = true; reject(signal.reason); }, { once: true }));
    f.replies.push({ content, finish });
  } };
  await f.handlers.onMessage(message);
  await f.drain();
  assert.equal(ran, true);
  const record = (await f.store.get("p2p:chat-one")).history[0];
  assert.equal(record.status, "completed");
  assert.equal(record.deliveryStatus, "sent");
  assert.equal(f.replies.at(-1).content, "answer");
  await f.runtime.stop();
});

test("platform CLI instructions require explicit opt-in and verified per-bot authorization", async (t) => {
  const calls = [];
  let authorized = false;
  let checks = 0;
  const f = await fixture(t, { async run(input) { calls.push(input.prompt); return { message: "ok" }; } }, {
    cliManager: { async getStatus(bot) { checks++; assert.equal(bot.id, "wecom-test"); return { supported: true, authorized }; } }
  });
  const binary = path.join(f.dir, "fake-cli.exe");
  await fs.writeFile(binary, "fixture only");
  f.config.platformClis = { wecom: { bin: binary } };
  await f.handlers.onMessage(f.message("one", "ordinary request")); await f.drain();
  assert.equal(calls[0], "ordinary request");
  assert.equal(checks, 0);
  f.config.bot.platformCliEnabled = true;
  await f.handlers.onMessage(f.message("two", "platform request")); await f.drain();
  assert.match(calls[1], /not authorized for this bot/);
  assert.doesNotMatch(calls[1], /native executable/);
  authorized = true;
  await f.handlers.onMessage(f.message("three", "platform request")); await f.drain();
  assert.match(calls[2], /WECOM_CLI_CONFIG_DIR/);
  assert.match(calls[2], /Request user confirmation for writes/);
  assert.equal(checks, 2);
  await f.runtime.stop();
});

test("platform records retain existing Feishu defaults and validate safe storage IDs", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "platform-store-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createBotStore(path.join(dir, "bots.json"));
  const bot = await store.save({ name: "Legacy", appId: "app", appSecret: "secret" });
  assert.equal(bot.platform, "feishu");
  await assert.rejects(store.save({ id: "../escape", name: "Bad", appId: "x", appSecret: "x" }), /标识/);
  await assert.rejects(store.save({ platform: "weixin", appId: "wx", appSecret: "secret", platformConfig: { baseUrl: "https://evil.test" } }), /不可信/);
});

test("WeCom adapter only reports running after authentication and forwards replies through SDK", async () => {
  const client = Object.assign(new EventEmitter(), { connect() {}, disconnect() {}, async replyStream(...args) { client.replied = args; } });
  const states = [];
  let message;
  const adapter = createPlatformAdapter({ bot: { platform: "wecom" }, feishu: { appId: "app", appSecret: "secret" } }, {
    onState: (value) => states.push(value), onError() {}, async onMessage(value) { message = value; }
  }, { wecomFactory: () => client });
  await adapter.start();
  assert.deepEqual(states, []);
  client.emit("authenticated"); assert.deepEqual(states, ["running"]);
  client.emit("message", { body: { msgid: "one", text: { content: "hello" }, from: { userid: "owner" } } });
  await message.reply("answer");
  assert.equal(client.replied[2], "answer");
  assert.equal(client.replied[3], true);
  client.emit("message",{body:{msgid:"voice",msgtype:"voice",voice:{content:"你好"},from:{userid:"owner"}}});
  assert.equal(message.voice,true);
  assert.equal(message.text,"你好");
  await adapter.stop();
});

test("DingTalk adapter acknowledges callbacks and rejects untrusted reply webhooks", async () => {
  let callback;
  let message;
  let requests = 0;
  let acknowledgements = 0;
  const client = { connected: true, registerCallbackListener(_topic, handler) { callback = handler; },
    async connect() {}, disconnect() {}, socketCallBackResponse() { acknowledgements++; } };
  const adapter = createPlatformAdapter({ bot: { platform: "dingtalk" }, feishu: { appId: "app", appSecret: "secret" } }, {
    onState() {}, onError() {}, async onMessage(value) { message = value; }
  }, { dingtalkFactory: () => client, async fetch() { requests++; throw new Error("Unexpected request"); } });
  await adapter.start();
  callback({ headers: { messageId: "callback" }, data: JSON.stringify({ msgId: "one", senderId: "owner", text: { content: "hello" }, sessionWebhook: "https://attacker.test/reply" }) });
  assert.equal(acknowledgements, 1);
  assert.equal(message.text, "hello");
  await assert.rejects(message.reply("answer"), /不可信/);
  assert.equal(requests, 0);
  callback({headers:{messageId:"voice"},data:JSON.stringify({
    msgtype:"audio",senderId:"owner",content:{recognition:"会议纪要",downloadCode:"private"}
  })});
  assert.equal(message.voice,true);
  assert.equal(message.text,"会议纪要");
  await adapter.stop();
});

test("WeChat adapter receives messages, sends context-bound replies and persists its own cursor", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "weixin-adapter-"));
  const requests = [];
  let messages = 0;
  let updates = 0;
  const adapter = createPlatformAdapter({ bot: { platform: "weixin", platformConfig: {} }, feishu: { appSecret: "test-token" },
    runtime: { sessionThreadStorePath: path.join(dir, "sessions.json") } }, {
    onState() {}, onError(error) { throw error; }, async onMessage(message) {
      messages++;
      if (message.voice) assert.equal(message.text,"语音转写");
      await message.reply("answer");
    }
  }, { async fetch(url, options) {
    requests.push({ url, options });
    const value = url.endsWith("getupdates") ? { get_updates_buf: "cursor-one", msgs: updates++ === 0 ? [{
      message_type: 1, message_id: "one", from_user_id: "owner", context_token: "context", item_list: [{ type: 1, text_item: { text: "hello" } }]
    },{
      message_type: 1, message_id: "two", from_user_id: "owner", context_token:"next", item_list:[{type:3,voice_item:{text:"语音转写"}}]
    }] : [] } : { errcode: 0 };
    return { ok: true, json: async () => value };
  } });
  t.after(async () => { await adapter.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  await adapter.start();
  for (let i = 0; i < 100 && !requests.some((request) => request.url.endsWith("sendmessage")); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  await adapter.stop();
  assert.equal(messages, 2);
  const sent = requests.find((request) => request.url.endsWith("sendmessage"));
  assert.equal(sent.options.headers.Authorization, "Bearer test-token");
  const body = JSON.parse(sent.options.body);
  assert.equal(body.msg.context_token, "context");
  assert.equal(body.msg.item_list[0].text_item.text, "answer");
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, "weixin-cursor.json"), "utf8")).cursor, "cursor-one");
});
