import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { createBridge, loopback } from "../plugins/codex-chat-bridge/bridge.mjs";
import { profileDirectory, release } from "../plugins/codex-chat-bridge/lifecycle.mjs";
import {privateChannel} from "../plugins/codex-chat-bridge/channel.mjs";
import { validate } from "../plugins/codex-chat-bridge/tools.mjs";
import { bridgeIcons, panelURI } from "../plugins/codex-chat-bridge/panel-resource.mjs";
import { requestConsent } from "../plugins/codex-chat-bridge/consent.mjs";
import { createManagerServer } from "../src/managerServer.js";
import { loadManagerConfig, buildRuntimeConfigFromBot } from "../src/config.js";
import { createBotStore } from "../src/botStore.js";
import { createThreadStore } from "../src/threadStore.js";
import { buildCommand } from "../src/codexRunner.js";
import { peer } from "../scripts/verify-plugin.mjs";
import { resolveSkillInvocation } from "../src/skillInvocation.js";
import { createServiceManager } from "../src/serviceManager.js";

const content = (r) => JSON.parse(r.content[0].text);
const allow = async () => {};
async function fixture(t,prepareNative) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-plugin-"));
  const config = loadManagerConfig();
  config.manager = { host: "127.0.0.1", port: 0 };
  config.feishu.appId = ""; config.feishu.appSecret = "";
  config.runtime = { ...config.runtime, stateDir: dir, managerStateDir: path.join(dir, "manager"), botsStateDir: path.join(dir, "bots"), logDir: path.join(dir, "runs") };
  config.codex.workdir = dir;
  config.skills = { ...config.skills, roots: [path.join(dir, "skills")], bundledRoots: [] };
  const skillPath = path.join(config.skills.roots[0], "notes", "SKILL.md");
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.writeFile(skillPath, "---\nname: notes\ndescription: fixture\n---\nSummarize notes.");
  const store = createBotStore(path.join(config.runtime.managerStateDir, "bots.json"));
  for (const id of ["alpha", "beta"]) await store.save({ id, name: id, platform: "wecom", appId: "app-" + id, appSecret: "fixture-secret", autoStart: false });
  const ipc=prepareNative?await privateChannel(dir):null;
  if(ipc)config.codex.nativeChats=true;
  const server = createManagerServer(config,ipc?{prepareNative,pluginQuickChat:true,socketPath:ipc.socketPath,privateRequest:(req,res)=>!ipc.authenticate(req,res)}:{}); await server.start();
  const baseUrl = ipc?"http://127.0.0.1":"http://127.0.0.1:" + server.getAddress().port;
  t.after(async () => { await server.stop(); if(path.dirname(dir)===path.resolve(os.tmpdir()) && path.basename(dir).startsWith("bridge-plugin-"))
    await fs.rm(dir, { recursive: true, force: true, maxRetries:10, retryDelay:150 }); });
  return { config, store, skillPath, baseUrl, call: createBridge({ baseUrl,...(ipc?{fetcher:ipc.fetcher}:{}) }) };
}

test("adding a legacy chat is opt-in, scoped to its stored id, idempotent and keeps its original history",async t=>{
  const old="01234567-89ab-4cde-8123-456789abcdef",newId="51234567-89ab-4cde-8123-456789abcdef";let n=0;
  const {config,store,call}=await fixture(t,async(c,{previousId,requireHistory})=>{assert.equal(previousId,old);assert.equal(requireHistory,true);n++;return newId;});
  const bot=await store.get("alpha"),s=createThreadStore(buildRuntimeConfigFromBot(bot,config).runtime.sessionThreadStorePath);
  const key="p2p:demo",history=[{userPrompt:"fixture report",status:"completed"}];
  await s.set(key,{sessionKey:key,threadId:old,history});
  const args={botId:bot.id,revision:bot.updatedAt,publish:key},meta=r=>r._meta["chat-bridge/settings"];
  const prepare=async()=>meta(await call("bridge_settings_prepare",args));
  const review=await prepare();assert.equal(n,0);assert.deepEqual((await s.get(key)).history,history);
  await assert.rejects(call("bridge_settings_prepare",{...args,botId:"beta",revision:(await store.get("beta")).updatedAt}),/未找到/);
  const joined=meta(await call("bridge_settings_apply",{ticket:review.ticket}));assert.equal(joined.threadId,newId);
  assert.deepEqual((await s.get(key)).history,history);assert.deepEqual((await s.get(key)).archivedThreadIds,[old]);
  await call("bridge_settings_apply",{ticket:(await prepare()).ticket});assert.equal(n,1);
});

test("plugin settings round trip through an isolated manager without touching another bot or leaking credentials", async (t) => {
  const { call, store, skillPath, config } = await fixture(t);
  assert.equal(content(await call("bridge_status")).apiVersion, 1);
  await assert.rejects(call("bridge_connections"), /确认/);
  const catalog = content(await call("bridge_catalog", { botId: "alpha" }, allow));
  assert.deepEqual(catalog.current,{model:"default",sandbox:"inherit",reasoningEffort:"default"});
  assert.ok(catalog.skills.some((s) => s.id === "codex:notes"));
  await assert.rejects(call("bridge_configure", { botId: "alpha", skills: ["codex:unknown"] }, allow), /技能/);
  await assert.rejects(call("bridge_configure", { botId: "alpha", model: "not-a-catalog-model" }, allow), /目录/);
  const beta = await store.get("beta");
  const saved = content(await call("bridge_configure", { botId: "alpha", sandbox: "read-only", skills: ["codex:notes"], memory: false,
    allowedUserIds: ["user-A"], allowedChatIds: ["chat-A"] }, allow));
  assert.equal(saved.saved, true); assert.equal(saved.connection.state, "stopped");
  const filtered = content(await call("bridge_catalog", { botId:"alpha", search:"does-not-match" }, allow));
  assert.equal(filtered.skills.length,0); assert.deepEqual(filtered.selectedSkillIds,["codex:notes"]);
  const a = await store.get("alpha"); assert.equal(a.appSecret, "fixture-secret"); assert.deepEqual(a.preferredSkills, [skillPath]);
  assert.deepEqual(await store.get("beta"), beta);
  config.codex.addDirs = ["other-directory"]; config.codex.extraArgs = ["--untrusted-override"];
  const runtime = buildRuntimeConfigFromBot(a, config);
  assert.deepEqual(runtime.codex.addDirs, []); assert.deepEqual(runtime.codex.extraArgs, []); assert.equal(runtime.codex.ephemeral, true);
  const args = buildCommand(runtime, "out", "--looks-like-a-flag", null).args;
  assert.ok(args.includes("--ignore-user-config")); assert.ok(args.includes("never")); assert.ok(args.includes("read-only"));
  assert.deepEqual(args.slice(-2), ["--", "--looks-like-a-flag"]);
  assert.match(await resolveSkillInvocation("/skill notes do this", runtime), /explicitly requested local skill \$notes/);
  await assert.rejects(resolveSkillInvocation("/skill ..\\notes task", runtime), /用法/);
  assert.doesNotMatch(JSON.stringify(await call("bridge_connections", { botId: "alpha" }, allow)), /fixture-secret|app-alpha|SKILL.md/);
});

test("protected writes are not applied after decline or a competing operator edit", async (t) => {
  const { call, store } = await fixture(t);
  await assert.rejects(call("bridge_configure", { botId: "alpha", memory: false }, async () => { throw new Error("declined"); }), /declined/);
  assert.equal((await store.get("alpha")).sessionThreadsEnabled, true);
  await assert.rejects(call("bridge_configure", { botId: "alpha", memory: false }, async () => { await store.update("alpha", { name: "other edit" }); }), /配置已变化/);
  assert.equal((await store.get("alpha")).sessionThreadsEnabled, true);
});

test("sidebar edits are scoped, preview-only until confirmed, guarded against stale edits and single use", async t=>{
  const {call,store}=await fixture(t), read=r=>{assert.deepEqual(r.content,[]);return r._meta["chat-bridge/settings"];};
  const alpha=await store.get("alpha"),beta=await store.get("beta");
  const access=read(await call("bridge_panel_read",{botId:"alpha",section:"access"}));
  assert.deepEqual(Object.keys(access).sort(),["allowedChatIds","allowedUserIds"]);
  const catalog=read(await call("bridge_panel_read",{botId:"alpha",section:"catalog"}));
  assert.ok(catalog.skills.some(s=>s.id==="codex:notes"));assert.doesNotMatch(JSON.stringify(catalog),/fixture-secret|allowedUserIds/);
  const changes={botId:"alpha",revision:alpha.updatedAt,memory:false,autoStart:true,allowedUserIds:["owner"],sandbox:"workspace-write",skills:["codex:notes"]};
  const first=read(await call("bridge_settings_prepare",changes));
  assert.deepEqual(await store.get("alpha"),alpha);
  const saved=read(await call("bridge_settings_apply",{ticket:first.ticket}));
  assert.equal(saved.saved,true);assert.equal(saved.connection.memory,false);
  assert.deepEqual((await store.get("alpha")).allowedOpenIds,["owner"]);assert.deepEqual(await store.get("beta"),beta);
  await assert.rejects(call("bridge_settings_apply",{ticket:first.ticket}),/过期/);
  await assert.rejects(call("bridge_settings_prepare",changes),/变化/);
  const stale=read(await call("bridge_settings_prepare",{...changes,revision:saved.revision}));
  await store.update("alpha",{name:"different edit"});
  await assert.rejects(call("bridge_settings_apply",{ticket:stale.ticket}),/变化/);
  await assert.rejects(call("bridge_configure",{botId:"alpha",memory:true}),/确认/);
});

test("session indexes are private and bot-scoped; compression rotates only the selected native thread", async (t) => {
  const { config, store, call } = await fixture(t);
  const id = "01234567-89ab-4cde-8123-456789abcdef";
  for (const key of ["alpha", "beta"]) {
    const s = createThreadStore(buildRuntimeConfigFromBot(await store.get(key), config).runtime.sessionThreadStorePath);
    await s.set("p2p:same", { sessionKey: "p2p:same", threadId: key === "alpha" ? id : "", history: [{ userPrompt: "private-" + key, responseText: "private reply", transcriptPath: "private path" }] });
  }
  const index = content(await call("bridge_sessions", { botId: "alpha" }, allow));
  assert.equal(index.sessions[0].openInCodex, "codex://threads/" + id);
  assert.equal(index.sessions[0].resume, "codex resume " + id); assert.doesNotMatch(JSON.stringify(index), /private/);
  const detail = content(await call("bridge_sessions", { botId: "alpha", sessionKey: "p2p:same", includeHistory: true }, allow));
  assert.match(JSON.stringify(detail), /private-alpha/); assert.doesNotMatch(JSON.stringify(detail), /private-beta|private path/);
  const compressed = content(await call("bridge_compress", { botId: "alpha", sessionKey: "p2p:same" }, allow));
  assert.equal(compressed.resume, null); assert.equal(compressed.compressed, true);
  assert.equal(content(await call("bridge_sessions", { botId: "beta" }, allow)).sessions[0].compressed, false);
});

test("unsafe endpoints, widened access and unsupported legacy settings are rejected before a write", async () => {
  for (const s of ["https://127.0.0.1:3211", "http://127.0.0.1.example.com", "http://user@localhost", "http://localhost/other", "http://localhost/?x"]) assert.throws(() => loopback(s));
  for (const inputs of [{ botId: "../escape", memory: true }, { botId: "x", sandbox: "danger-full-access" }, { botId: "x", allowedUserIds: [] },
    { botId: "x", command: "not-a-control" }, { botId: "x", skills: ["/some/path"] }]) assert.throws(() => validate("bridge_configure", inputs));
  assert.throws(() => validate("bridge_sessions", { botId: "x", includeHistory: true }));
  const requests = [];
  const legacy = createBridge({ fetcher: async (url, opts) => {
    requests.push(opts.method);
    if (url.endsWith("/api/plugin/info")) return new Response("Not found", { status: 404 });
    return Response.json({ services: [{ bot: { id: "alpha" }, service: { state: "stopped" } }] });
  } });
  await assert.rejects(legacy("bridge_configure", { botId: "alpha", sandbox: "read-only" }, allow), /升级/);
  await assert.rejects(legacy("bridge_binding", { action: "create", platform: "wecom" }, allow), /升级/);
  assert.ok(requests.every((r) => r === "GET"));
});

test("a staged robot cannot open a transport until an allowlist exists", async (t) => {
  const { store, config } = await fixture(t);
  await store.save({ id: "staged", appId: "new", appSecret: "fixture", requireAccessList: true, autoStart: false });
  const services = createServiceManager(config, store, { createRuntime() { assert.fail("no transport should open"); } });
  await assert.rejects(services.start("staged"), /允许的用户或会话/);
});

test("sidebar pairing saves an actual staged record and starts only after the selected scope is stored", async (t) => {
  const {baseUrl,store} = await fixture(t);
  const before = await store.get("alpha");
  let channel, starts = 0;
  const bridge = createBridge({baseUrl, fetcher:async (url, opts) => {
    const route = new URL(url).pathname;
    if (route === "/api/bindings") {
      const a = JSON.parse(opts.body); assert.equal(a.configureFirst,true); assert.equal(a.platform,channel);
      return Response.json({id:"pair-"+channel,platform:channel,state:"waiting",expiresAt:Date.now()+60000});
    }
    const id = "pair-"+channel;
    if (route === "/api/bindings/"+id+"/poll") {
      await store.save({id,platform:channel,name:"fixture",appId:id,appSecret:"fixture",sandbox:"read-only",requireAccessList:true,autoStart:false});
      return Response.json({id,botId:id,platform:channel,state:"connected"});
    }
    if (route === "/api/bots/"+id+"/service") {
      const saved = await store.get(id); assert.deepEqual(saved.allowedChatIds,["fixture-room"]);
      assert.deepEqual(saved.allowedOpenIds,[]); assert.equal(saved.requireAccessList,true); assert.equal(saved.sandbox,"read-only");
      assert.deepEqual(JSON.parse(opts.body),{action:"start"}); starts++;
      return Response.json({service:{state:"starting"}});
    }
    assert.ok(["/api/plugin/info","/api/system/status","/api/bots"].includes(route));
    return fetch(url,opts);
  }});
  async function act(a) {
    const grant=await bridge("bridge_pair_prepare",a);
    return bridge("bridge_pair_apply",{ticket:grant._meta["chat-bridge/pairing"].ticket});
  }
  for (channel of ["feishu","wecom","weixin","dingtalk"]) {
    const qr=await act({action:"create", platform:channel}), {pairing}=qr._meta["chat-bridge/pairing"];
    await assert.rejects(bridge("bridge_binding",{action:"poll",bindingId:"01234567-89ab-4cde-8123-456789abcdef"}),/确认/);
    const scan=await act({action:"poll",pairing}); assert.equal(scan._meta["chat-bridge/pairing"].canConnect,true);
    assert.equal((await store.get("pair-"+channel)).autoStart,false);
    const r=await act({action:"connect",pairing,allowedChatIds:["fixture-room"],autoStart:channel==="wecom"});
    assert.equal(content(r).state,"starting"); assert.equal((await store.get("pair-"+channel)).autoStart,channel==="wecom");
  }
  assert.equal(starts,4); assert.deepEqual(await store.get("alpha"),before);
});

test("only an affirmative native confirmation can create a staged QR binding", async () => {
  const writes = [], calls = [];
  const bridge = createBridge({fetcher:async (url, opts) => {
    if (url.endsWith("/api/plugin/info")) return Response.json({apiVersion:1});
    assert.ok(url.endsWith("/api/bindings")); assert.equal(opts.method, "POST"); writes.push(JSON.parse(opts.body));
    return Response.json({id:"fixture", platform:"feishu", state:"waiting",expiresAt:Date.now()+60000,qrDataUrl:"data:image/png;base64,ZmFrZQ=="});
  }});
  const run = (reply, {capabilities={elicitation:{form:{}}}, abort=false}={}) => {
    const pending = new Map(), ctl = new AbortController();
    return bridge("bridge_binding", {action:"create", platform:"feishu"}, message =>
      requestConsent(message,{capabilities, version:"2025-11-25", signal:ctl.signal, pending, timeoutMs:reply || abort ? 1000 : 8,
        send:request=>{
          calls.push(request); assert.deepEqual(request.params.requestedSchema, {type:"object",properties:{}});
          assert.match(request.params.message,/飞书/);
          if (abort) { ctl.abort(); assert.equal(pending.size,0); }
          else if (reply) { pending.get(request.id)(reply); assert.equal(pending.size,0); }
        }}));
  };
  for (const [result,consent] of [[{action:"decline"},"declined"],[{action:"cancel"},"cancelled"],[{action:"accept",content:{approve:false}},"invalid"],
    [{action:"accept",content:"true"},"invalid"],[{action:"accept",content:[]},"invalid"],[{},"invalid"],[{action:"other"},"invalid"]]) {
    await assert.rejects(run({result}),{consent});
  }
  await assert.rejects(run({error:{code:-32601,message:"Not supported"}}),{consent:"unavailable"});
  await assert.rejects(run(null),{consent:"timeout"}); await assert.rejects(run(null,{abort:true}),{consent:"cancelled"});
  const before=calls.length;
  await assert.rejects(run(null,{capabilities:{elicitation:{url:{}}}}),{consent:"unavailable"});
  assert.equal(calls.length,before); assert.equal(writes.length,0);
  for (const content of [undefined,null,{}, {approve:true}]) {
    const reply=await run({result:{action:"accept",content}}); assert.equal(reply.content[1].type,"image");
  }
  assert.deepEqual(writes, Array(4).fill({platform:"feishu", configureFirst:true}));
});

test("stdio MCP negotiates tools, rejects a declined confirmation and hides control tools from robots", async (t) => {
  const { baseUrl, store, config } = await fixture(t);
  const env = {...process.env,CODEX_HOME:path.join(config.runtime.stateDir,"isolated-codex"), CODEX_CHAT_BRIDGE_URL:baseUrl, CODEX_CHAT_BRIDGE_AUTOSTART:"1"};
  try { for (const child of ["0", "1"]) {
    const conn = peer(process.execPath, [path.resolve("plugins/codex-chat-bridge/server.mjs")], { env: { ...env, CODEX_CHAT_BRIDGE_CHILD: child } });
    try {
      const hello = await conn.request("initialize", { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } }, clientInfo: { name: "fixture", version: "1" } });
      assert.equal(hello.protocolVersion, "2025-11-25");
      const inventory = (await conn.request("tools/list")).tools;
      assert.equal(inventory.length, child === "1" ? 0 : 18);
      assert.deepEqual(hello.serverInfo.icons, bridgeIcons);
      const resources = (await conn.request("resources/list")).resources;
      assert.equal(resources.length, child === "1" ? 0 : 1);
      if (child === "0") {
        for(const n of ["bridge_panel_directory","bridge_panel_read","bridge_settings_prepare","bridge_settings_apply"])
          assert.deepEqual(inventory.find(t=>t.name===n)._meta.ui.visibility, ["app"]);
        assert.equal(resources[0].uri, panelURI); assert.deepEqual(resources[0].icons, bridgeIcons);
        assert.deepEqual(inventory.find(t=>t.name==="bridge_open").icons, bridgeIcons);
        assert.deepEqual(bridgeIcons.map(i=>i.theme),["light","dark"]);
        for (const i of bridgeIcons) {
          const png=Buffer.from(i.src.split(",")[1],"base64");
          assert.equal(png.subarray(1,4).toString(),"PNG"); assert.equal(png.readUInt32BE(16),96); assert.equal(png.readUInt32BE(20),96);
        }
        assert.notEqual(bridgeIcons[0].src,bridgeIcons[1].src);
      }
      for (const uri of [panelURI,"ui://chat-bridge/connections-v8.html","ui://chat-bridge/connections-v4.html","ui://chat-bridge/connections-v3.html"]) {
        const panel = conn.request("resources/read", {uri});
        if (child === "1") await assert.rejects(panel, /Unknown resource/);
        else {
          const [item] = (await panel).contents;
          assert.equal(item.uri, uri); assert.equal(item.mimeType, "text/html;profile=mcp-app");
          assert.deepEqual(item._meta.ui.csp.connectDomains, []); assert.doesNotMatch(item.text, /__PANEL_VERSION__|__BRIDGE_MASK__/);
        }
      }
      await assert.rejects(conn.request("resources/read", {uri:"ui://chat-bridge/unknown.html"}), /Unknown resource/);
      if(child==="0") {
        const summary=content(await conn.request("tools/call",{name:"bridge_status",arguments:{}}));
        assert.equal(summary.bots,0); assert.equal(summary.origin,"codex-plugin-ipc");
      }
      const denied = await conn.request("tools/call", { name: "bridge_connections", arguments: {} });
      assert.equal(denied.isError, true); assert.equal((await store.get("alpha")).sessionThreadsEnabled, true);
    } finally { conn.close(); }
  } } finally { await release(profileDirectory(env)); }
});
