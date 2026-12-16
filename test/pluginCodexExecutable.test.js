import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import {createPluginCodexResolver} from "../src/pluginCodexExecutable.js";
import {prepareNativeChat,checkNativeChat} from "../src/nativeChat.js";
import {createCodexRunner} from "../src/codexRunner.js";
import {createCodexStatusMonitor} from "../src/codexStatus.js";

const win=path.win32;
const packaged=v=>win.join("C:/Program Files/WindowsApps",`OpenAI.Codex_${v}_x64__2p2nqsd0c76g0/app/resources/codex.exe`);
const old=packaged("26.1.1.0"),next=packaged("26.2.1.0");
for(const pinned of [false,true])test("running worker follows a Store replacement with unchanged "+(pinned?"helper override":"PATH"),async()=>{
  const files=new Set([old]);let queries=0;
  const find=createPluginCodexResolver({platform:"win32",env:{Path:win.dirname(old),...(pinned?{CODEX_CHAT_BRIDGE_CODEX_BIN:old}:{})},
    exists:async f=>files.has(f),registered:async()=>{queries++;return next;}});
  assert.equal((await find()).cliBin,old);assert.equal(queries,0);
  files.delete(old);files.add(next);
  const results=await Promise.all([find(),find(),find()]);
  assert.ok(results.every(r=>r.cliBin===next && r.cliMode==="global"));assert.equal(queries,1);
  assert.equal((await find()).cliBin,next);assert.equal(queries,1);
});
test("a missing custom pin never selects another executable; an unavailable install is not cached forever",async()=>{
  let restored=false;
  const custom="D:\\Tools\\codex.exe";
  const find=createPluginCodexResolver({platform:"win32",env:{PATH:win.dirname(next),CODEX_CHAT_BRIDGE_CODEX_BIN:custom},
    exists:async f=>f===next || (f===custom && restored),registered:()=>assert.fail("must not switch pinned programs")});
  await assert.rejects(find(),/指定的 Codex/);restored=true;assert.equal((await find()).cliBin,custom);
  const invalid=createPluginCodexResolver({platform:"win32",env:{PATH:".",CODEX_CHAT_BRIDGE_CODEX_BIN:old},exists:async f=>f!==old,registered:async()=>"D:\\random\\codex.exe"});
  await assert.rejects(invalid(),/指定的 Codex/);
});
test("a Windows npm wrapper survives installations without the packaged executable",async()=>{
  const dir="C:\\Tools",wrapper=win.join(dir,"node_modules/@openai/codex/bin/codex.js");
  const find=createPluginCodexResolver({platform:"win32",env:{PATH:dir},exists:async f=>f===wrapper,node:process.execPath,registered:async()=>""});
  assert.deepEqual(await find(),{cliMode:"local",cliBin:process.execPath,localCliPath:wrapper});
});
test("startup errors report missing files, bad config and exit codes without leaking diagnostics",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"bridge-probe-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:80}));
  const input={name:"Fixture topic"},missing={workdir:root,cliMode:"global",cliBin:path.join(root,"missing-codex")};
  await assert.rejects(prepareNativeChat(missing,input),/找不到 Codex 程序或工作目录/);
  const fixture=path.join(root,"fixture.cjs"),cfg={workdir:root,cliBin:process.execPath,cliMode:"local",localCliPath:fixture};
  for(const [stderr,expected] of [["Error loading config.toml; PRIVATE_MARKER",/配置/],["unclassified PRIVATE_MARKER",/退出码 6/],
    ["unexpected argument PRIVATE_MARKER",/启动参数/]]){
    await fs.writeFile(fixture,"process.stderr.write("+JSON.stringify(stderr)+");process.exitCode=6;");
    await assert.rejects(prepareNativeChat(cfg,input),e=>expected.test(e.message) && !/PRIVATE_MARKER/.test(e.message));
  }
});
test("doctor only initializes and all launch paths use the live resolution rather than a dead initial path",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"bridge-launch-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:80}));
  const rpcFile=path.join(root,"rpc.cjs"),record=path.join(root,"methods");
  await fs.writeFile(rpcFile,`require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const m=JSON.parse(line);require("node:fs").appendFileSync(${JSON.stringify(record)},m.method+"\\n");
    if(m.id!=null){const result=m.method==="thread/start"?{thread:{id:"11111111-1111-4111-8111-111111111111"}}:{userAgent:"fixture"};
    console.log(JSON.stringify({id:m.id,result}));}
  });`);
  let actual=rpcFile,count=0;
  const c={workdir:root,cliBin:path.join(root,"stale"),cliMode:"global",addDirs:[],extraArgs:["--fixture-scenario","normal"],
    resolveExecutable:async()=>{count++;return {cliBin:process.execPath,cliMode:"local",localCliPath:actual};}};
  assert.deepEqual(await checkNativeChat(c),{state:"ready",handshake:true});
  assert.doesNotMatch(await fs.readFile(record,"utf8"),/thread|turn|tool/);
  assert.equal(await prepareNativeChat(c,{name:"Fixture"}),"11111111-1111-4111-8111-111111111111");
  actual=path.resolve("test/fixtures/codex-process.mjs");
  const runner=createCodexRunner({codex:c,runtime:{logDir:root}});
  for(const resumeSessionId of [undefined,"fixture-thread"]){
    const r=await runner.run({prompt:"fixture",messageId:"fixture",resumeSessionId});assert.equal(r.threadId,"fixture-thread");
  }
  const status=createCodexStatusMonitor({codex:c},{run:async(command,args)=>{
    assert.equal(command,process.execPath);assert.equal(args[0],actual);
    return {code:0,output:args.includes("--version")?"codex-cli 1.0.0":"Logged in"};
  }});
  assert.equal((await status.refresh()).state,"ready");assert.equal(count,5);
  assert.equal((await checkNativeChat({...c,workdir:path.join(root,"missing")})).handshake,false);
});
