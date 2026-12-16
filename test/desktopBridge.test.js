import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { registerBridgeIpc } from "../electron/bridge-ipc.js";
import { buildRuntimeConfigFromBot, loadManagerConfig } from "../src/config.js";
import { createManagerServer } from "../src/managerServer.js";
import { createBotStore } from "../src/botStore.js";
import { createThreadStore } from "../src/threadStore.js";

async function fixture(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-bridge-"));
  t.after(() => fs.rm(dir, { recursive:true, force:true, maxRetries:5, retryDelay:100 }));
  const cfg = loadManagerConfig();
  Object.assign(cfg.runtime, { managerStateDir:dir, botsStateDir:dir, stateDir:dir, logDir:dir });
  Object.assign(cfg.codex, { nativeChats:true, keepLegacyPolicy:true, workdir:dir, sandbox:"workspace-write" });
  Object.assign(cfg.manager, { host:"127.0.0.1", port:0 });
  cfg.feishu.appId = "";
  cfg.cli.configDir = path.join(dir,"cli");
  const store = createBotStore(path.join(dir, "bots.json"));
  const bot = await store.save({ id:"desk", platform:"wecom", appId:"app", appSecret:"fixture",
    allowedOpenIds:["verified-owner"], workdir:dir, autoStart:false, ...overrides });
  const ctx = { store, bot, cfg, account:"fixture", prepared:[] };
  function createRuntime(runtimeConfig, hooks) {
    ctx.hooks = hooks;
    let state = "stopped";
    return {
      getStatus: () => ({state, queue:{activeCount:0,pendingCount:0}}),
      async start() { state = "running"; },
      async stop() { state = "stopped"; }
    };
  }
  const server = createManagerServer(cfg, { desktopBridge:true, createRuntime,
    nativeClient: async (c, options, callback) => callback(async method => {
      if (method === "account/read") return { account:{type:"chatgpt"}, userId:ctx.account };
      assert.equal(method, "thread/list");
      return { data:[], nextCursor:null };
    }, c),
    async prepareNative(c, args) { ctx.prepared.push(args); return args.previousId; }
  });
  await server.start();
  t.after(() => server.stop());
  const base = "http://127.0.0.1:" + server.getAddress().port;
  ctx.request = (url, body) => fetch(base + url, body ? {method:"POST",body:JSON.stringify(body)} : {});
  ctx.bridge = server.desktopBridge;
  ctx.history = createThreadStore(path.join(dir, bot.id, "sessions.json"));
  return ctx;
}

test("desktop: legacy policy is preserved until explicit private conversion and account grant", async t => {
  const c = await fixture(t);
  const {bot, bridge} = c;
  assert.equal(buildRuntimeConfigFromBot(bot, c.cfg).codex.sandbox, "workspace-write");
  const before = await bridge.info(bot.id);
  assert.ok(before.canLock && !before.eligible && !before.enabled);
  assert.equal((await c.request("/api/plugin/info")).status, 404);
  assert.equal((await c.request("/api/plugin/bots/desk/remote", {})).status, 404);
  await bridge.change({ id:bot.id, revision:before.revision, action:"lock" });
  const locked = await c.store.get(bot.id);
  assert.equal(locked.appSecret, bot.appSecret);
  assert.equal(locked.sandbox, "read-only");
  assert.equal(locked.attachmentsEnabled, false);
  assert.equal(locked.grantRequesterManageAccess, false);
  const info = await bridge.info(bot.id);
  assert.ok(info.eligible && !info.enabled && !info.canLock);
  await assert.rejects(bridge.change({id:bot.id, revision:before.revision, action:"enable", version:"off"}));
  const grant = await bridge.change({id:bot.id, revision:info.revision, action:"enable", version:info.version});
  assert.equal(grant.enabled, true);
  assert.equal((await bridge.check(bot.id)).authorizedBots, 1);
  c.account = "different";
  assert.equal((await bridge.check(bot.id)).authorizedBots, 0);
  const saved = await c.request("/api/bots", {id:bot.id, allowedOpenIds:["other"], allowedChatIds:["group"],
    reasoningEffort:"high", sandbox:"workspace-write", expectedUpdatedAt:info.revision});
  assert.equal(saved.status, 200);
  const updated = (await saved.json()).bot;
  assert.equal(updated.reasoningEffort, "high");
  assert.deepEqual(updated.allowedOpenIds, bot.allowedOpenIds);
  assert.deepEqual(updated.allowedChatIds, []);
  assert.equal((await bridge.info(bot.id)).enabled, false);
});

test("desktop: one-time DM verification can resume but is never returned by public endpoints", async t => {
  const ctx = await fixture(t, { allowedOpenIds:[] });
  const {bridge, request, bot} = ctx;
  const {pairing} = await bridge.change({id:bot.id, revision:bot.updatedAt, action:"lock"});
  let status = await bridge.status(pairing.id);
  for (let i=0; i<100 && status.quick.phase==="starting"; i++) {
    await new Promise(resolve => setTimeout(resolve,10));
    status = await bridge.status(pairing.id);
  }
  assert.equal(status.quick.phase, "claim");
  assert.ok(status.quick.code);
  assert.equal((await bridge.resume(bot.id)).quick.code, status.quick.code);
  assert.equal((await request("/api/plugin/quick/" + pairing.id)).status, 404);
  const response = await request("/api/bindings/" + pairing.id);
  assert.equal((await response.text()).includes(status.quick.code), false);
  assert.equal((await request("/api/bots", {id:bot.id,allowedOpenIds:["unverified"]})).status, 423);
  const answer = await ctx.hooks.claimQuick("verified-user", "/pair " + status.quick.code + " hello");
  assert.equal(answer.question, "hello");
  assert.equal((await bridge.status(pairing.id)).quick.phase, "ready");
  assert.equal((await bridge.info(bot.id)).eligible, true);
});

test("desktop: multi-user and group bots cannot be converted or granted computer access", async t => {
  const {bridge, bot, store} = await fixture(t, {allowedChatIds:["group"]});
  for (const record of [bot, await store.save({id:"second",appId:"app2",appSecret:"fixture",allowedOpenIds:["a","b"],autoStart:false})]) {
    assert.equal((await bridge.info(record.id)).canLock, false);
    for (const action of ["lock","enable"])
      await assert.rejects(bridge.change({id:record.id, revision:record.updatedAt, version:"off", action}));
    assert.equal((await store.get(record.id)).updatedAt, record.updatedAt);
  }
});

test("desktop: adopting old threads is idempotent and opening requires the exact stored mapping", async t => {
  const {bridge, history, bot, prepared} = await fixture(t);
  const data = {botId:bot.id, revision:bot.updatedAt, sessionKey:"p2p:fixture", expectedId:randomUUID()};
  await history.set(data.sessionKey,{threadId:data.expectedId, title:"Fixture"});
  await assert.rejects(bridge.thread(data));
  await bridge.publish(data);
  await bridge.publish(data);
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].requireHistory, true);
  assert.equal(await bridge.thread(data), data.expectedId);
  await assert.rejects(bridge.thread({...data, expectedId:randomUUID()}));
});

test("desktop IPC: only the trusted main frame can approve a current revision or open a mapped UUID", async () => {
  const origin = "http://127.0.0.1:3211";
  const contents = {mainFrame:{url:origin + "/"}};
  const event = {sender:contents, senderFrame:contents.mainFrame};
  const info = {id:"fixture", revision:"a", version:"off", eligible:true, enabled:false};
  let handle, granted = 0, response = 0, thread = "invalid";
  const opened = [];
  registerBridgeIpc({
    getWindow:()=>({webContents:contents}), origin,
    ipcMain:{handle(channel, listener) {handle = listener;}},
    bridge:{info:async()=>info, change:async()=>++granted, thread:async()=>thread},
    dialog:{showMessageBox:async()=>({response})}, shell:{openExternal:async url=>opened.push(url)}
  });
  const change = {...info,action:"enable"};
  await assert.rejects(handle({...event,senderFrame:{url:origin}}, "info", info.id));
  await assert.rejects(handle(event,"change",{...change,version:"old"}));
  assert.deepEqual(await handle(event,"change",change),{cancelled:true});
  assert.equal(granted,0);
  response = 1;
  assert.equal(await handle(event,"change",change),1);
  await assert.rejects(handle(event,"open",{}));
  thread = randomUUID();
  await handle(event,"open",{});
  assert.deepEqual(opened,["codex://threads/"+thread]);
});
