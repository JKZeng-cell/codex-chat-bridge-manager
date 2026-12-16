// Exercise the packaged CLI with a synthetic loopback model, no login or platform accounts.
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { buildCommand } from "../src/codexRunner.js";
import { peer } from "./verify-plugin.mjs";
import { prepareNativeChat, withNativeClient } from "../src/nativeChat.js";
import { navigate, submit } from "../src/remoteSessions.js";

const run = promisify(execFile);
const tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "bridge-native-threads-"));
const home = path.join(tmp, "home"), workdir = path.join(tmp, "work");
await fs.mkdir(home); await fs.mkdir(workdir);
const seen = [];
let holdResponse;
const mock = http.createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") { res.writeHead(404).end(); return; }
  const chunks = []; for await (const c of req) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString());
  seen.push({ model: input.model, effort: input.reasoning?.effort, input: JSON.stringify(input.input) });
  const id = "resp_" + randomUUID(), answer = "Local fixture reply " + seen.length;
  const item = { id: "msg_" + randomUUID(), type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: answer, annotations: [] }] };
  const response = { id, object: "response", status: "completed", model: input.model, output: [item], usage: { input_tokens: 4, output_tokens: 4, total_tokens: 8 } };
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  function event(type, payload) { res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...payload }) + "\n\n"); }
  event("response.created", { response: { ...response, status: "in_progress", output: [] } });
  if (holdResponse) await holdResponse();
  event("response.output_item.done", { output_index: 0, item }); event("response.completed", { response }); res.end();
});
mock.listen(0, "127.0.0.1"); await once(mock, "listening");
const origin = "http://127.0.0.1:" + mock.address().port;
const bin = process.argv[2] || path.resolve("build/runtime/codex/bin/codex.exe");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  /^(path|systemroot|windir|comspec|pathext|temp|tmp|programfiles(?:\(x86\))?|programdata|localappdata|appdata|userprofile|home|username|computername|systemdrive)$/i.test(k)));
Object.assign(env, { CODEX_HOME: home, CODEX_CHAT_BRIDGE_CHILD: "1", OPENAI_BASE_URL: origin + "/v1", OPENAI_API_KEY: "fixture-only" });
const overrides = ["-c", 'model_provider="localfixture"', "-c", 'model_providers.localfixture.name="Local fixture"',
  "-c", 'model_providers.localfixture.wire_api="responses"', "-c", "model_providers.localfixture.base_url=" + JSON.stringify(origin + "/v1"),
  "-c", "model_providers.localfixture.supports_websockets=false", "-c", 'windows.sandbox="unelevated"'];
async function turn(prompt, effort, resume) {
  const config = { codex: { cliMode: "global", cliBin: bin, model: "fixture-native-model", workdir, sandbox: effort==="high" ? "read-only" : "workspace-write", explicitSandbox: true,
    reasoningEffort: effort, extraArgs: [], addDirs: [], skipGitRepoCheck: true } };
  const out = path.join(tmp, effort + ".txt");
  const { args } = buildCommand(config, out, prompt, resume);
  const launched = run(bin, [...overrides, ...args], { env, cwd: workdir, windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024 });
  launched.child.stdin.end();
  const { stdout } = await launched;
  const events = stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === "turn.completed"));
  assert.match(await fs.readFile(out, "utf8"), /Local fixture reply/);
  return events.find((e) => e.type === "thread.started")?.thread_id;
}
try {
  const native = async (fn) => {
    const rpc = peer(bin, [...overrides,"--no-daemon","--disable","plugins","app-server","--stdio"], {env,cwd:workdir});
    try {
      await rpc.request("initialize",{clientInfo:{name:"chat_bridge",version:"1"},capabilities:{experimentalApi:true}});
      rpc.notify("initialized"); return await fn(rpc);
    } finally { await rpc.close(); }
  };
  const prepare=(previousId,name)=>prepareNativeChat({cliMode:"global",cliBin:bin,workdir,model:"fixture-native-model"},
    {previousId,name},{env,overrides,provider:"localfixture"});
  const fresh = await prepare(null,"Bridge fixture");
  const id = await turn("synthetic bridge first turn", "medium", fresh);
  assert.equal(id,fresh);
  const visible=await native(rpc=>rpc.request("thread/list",{}));
  assert.ok(visible.data.some(t=>t.id===id && t.name==="Bridge fixture"),JSON.stringify(visible.data.map(t=>[t.source,t.name])));
  assert.match(id, /^[\da-f-]{36}$/i);
  assert.equal(await turn("synthetic bridge continuation", "high", id), id);
  assert.equal(seen.length, 2); assert.ok(seen.every((c) => c.model === "fixture-native-model"));
  assert.deepEqual(seen.map((c) => c.effort), ["medium", "high"]);
  assert.match(seen[1].input, /synthetic bridge first turn/);
  const sessions = path.join(home, "sessions");
  const rollout = (await fs.readdir(sessions, { recursive: true })).find((p) => p.endsWith(id + ".jsonl"));
  assert.ok(rollout);
  const contexts = (await fs.readFile(path.join(sessions, rollout), "utf8")).trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((e) => e.type === "turn_context");
  assert.ok(contexts.length >= 2);
  assert.ok(contexts.every(({ payload }) => payload.approval_policy === "never"));
  assert.equal(contexts[0].payload.sandbox_policy?.type, "workspace-write");
  assert.equal(contexts.at(-1).payload.sandbox_policy?.type, "read-only");
  const legacy=await turn("legacy fixture unrelated to first topic","medium");
  const promoted=await prepare(legacy,"Historical fixture");
  assert.notEqual(promoted,legacy);
  assert.ok((await native(rpc=>rpc.request("thread/list",{}))).data.some(t=>t.id===promoted && t.name==="Historical fixture"),"Historical thread visible without re-executing the old task");
  assert.equal(await turn("follow up on legacy","high",promoted),promoted);
  assert.match(seen.at(-1).input,/legacy fixture unrelated/);
  assert.doesNotMatch(seen.at(-1).input,/synthetic bridge first turn/);
  const listed=(await native(rpc=>rpc.request("thread/list",{}))).data;
  assert.ok(listed.some(t=>t.id===promoted && t.name==="Historical fixture"));
  assert.equal(await prepare(promoted,"unused"),promoted);
  const state = {}, pages = {};
  const remote = (cmd,arg="",execute=false) => withNativeClient({cliMode:"global",cliBin:bin,workdir},
    {desktop:true,env,overrides:[...overrides,"-c",'model="fixture-native-model"',"-c",'approval_policy="on-request"',"-c",'sandbox_mode="workspace-write"']},
    async (rpc,c,events) => (execute?submit:navigate)({rpc,events,cmd,arg,state,pages,workdir,save:async patch=>Object.assign(state,patch),
      job:{},jobs:new Set(),policy:{timeoutMs:30000},onEvent:()=>{},reply:async()=>{}}));
  assert.match(await remote("sessions"),/Bridge fixture/);
  assert.match(await remote("sessions","Bridge fixture"),/Bridge fixture/);
  await remote("use","1");
  assert.equal(state.target.id,id);
  assert.match(await remote("history"),/synthetic bridge continuation/);
  let release;
  const received = Promise.withResolvers();
  holdResponse = () => new Promise(resolve => {release=resolve; received.resolve();});
  const running = remote("chat","from phone",true);
  try {
    await Promise.race([received.promise,running.then(()=>assert.fail("turn ended too early"))]);
    const status = await remote("active");
    assert.match(status, /(?:运行中|显示进行中|尚无结束记录，需核实) · Bridge fixture/);
  } finally {
    holdResponse = null;
    release?.();
    assert.match(await running,/Local fixture reply/);
  }
  assert.doesNotMatch(await remote("active"),/Bridge fixture/);
  assert.match(seen.at(-1).input,/synthetic bridge continuation/);
  const reread=await native(rpc=>rpc.request("thread/turns/list",{threadId:id,limit:1,sortDirection:"desc"}));
  assert.match(JSON.stringify(reread.data[0].items),/from phone/);
  const folder=path.join(tmp,"desktop-project");
  await fs.mkdir(folder);
  const {project}=await native(rpc=>rpc.request("project/create",{
    name:"Desktop fixture",roots:[{path:folder}],idempotencyKey:randomUUID()
  }));
  assert.match(await remote("projects"),/Desktop fixture/);
  await remote("project","1");
  assert.match(await remote("new","fresh on phone",true),/Local fixture reply/);
  assert.notEqual(state.target.id,id);
  assert.doesNotMatch(seen.at(-1).input,/from phone/);
  assert.match(await remote("last"),/fresh on phone/);
  const newEntry=(await native(rpc=>rpc.request("thread/list",{}))).data.find(t=>t.id===state.target.id);
  assert.equal(newEntry.projectId,project.id);
  assert.equal(path.resolve(newEntry.cwd),path.resolve(folder));
  const newRollout=(await fs.readdir(sessions,{recursive:true})).find(p=>p.endsWith(state.target.id+".jsonl"));
  const actual=(await fs.readFile(path.join(sessions,newRollout),"utf8")).trim().split(/\r?\n/).map(l=>JSON.parse(l))
    .find(e=>e.type==="turn_context").payload;
  assert.equal(actual.approval_policy,"on-request");
  assert.equal(actual.sandbox_policy.type,"workspace-write");
  await remote("skills");
  console.log(JSON.stringify({desktopToPhoneAndBack:true,nativeNew:true,nativeHistory:true,project:true,nativePolicy:true}));
  console.log(JSON.stringify({ visibleInDefaultList:true, historicalContinuationVisible:true, topicsIsolated:true, resumedSameId:true, previousTurnInContext:true, modelAndEffortApplied:true, sandboxTightenedOnResume:true, approval:"never", provider:"loopback-fixture" }));
} finally {
  mock.closeAllConnections(); await new Promise((r) => mock.close(r));
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
