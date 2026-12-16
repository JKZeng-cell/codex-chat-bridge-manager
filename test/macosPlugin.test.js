import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { macSocketPath } from "../plugins/codex-chat-bridge/channel.mjs";
import { createPluginCodexResolver } from "../src/pluginCodexExecutable.js";

const run = promisify(execFile);
const launcher = path.resolve("plugins/codex-chat-bridge/macos/launch.sh");
const mac = {skip:process.platform !== "darwin"};
const home = "/Users/Test User";
for (const file of ["/opt/homebrew/bin/codex","/usr/local/bin/codex","/Applications/Codex.app/Contents/Resources/codex",
  home + "/Applications/Codex.app/Contents/Resources/codex", home + "/.local/bin/codex"]) {
  test("macOS: launch from Finder without a shell PATH: " + file, async () => {
    const find = createPluginCodexResolver({platform:"darwin", env:{HOME:home,PATH:"/usr/bin:/bin:."}, exists:async p=>p===file});
    assert.deepEqual(await find(), {cliMode:"global",cliBin:file});
  });
}
test("macOS: a stale explicit Codex path cannot silently fall back to another installation", async () => {
  const find = createPluginCodexResolver({platform:"darwin",env:{HOME:home,CODEX_CHAT_BRIDGE_CODEX_BIN:"/removed/codex"},
    exists:async p=>p==="/usr/local/bin/codex"});
  await assert.rejects(find(), /指定的 Codex/);
});
test("macOS: shell entry does not require execute permissions or a login shell", async () => {
  const entry = JSON.parse(await fs.readFile("scripts/macos-plugin.mcp.json","utf8")).mcpServers["chat-bridge"];
  assert.equal(entry.command, "/bin/sh");
  assert.deepEqual(entry.args, ["./macos/launch.sh"]);
  assert.doesNotMatch(await fs.readFile(launcher, "utf8"), /\r/);
});
test("macOS: IPC stays under the UNIX path limit, rejects shared or symlinked directories", mac, async t => {
  const root = await fs.mkdtemp("/tmp/cb-");
  t.after(()=>fs.rm(root, {recursive:true,force:true}));
  const name = "codex-bridge-" + "a".repeat(32);
  const socket = await macSocketPath(name,{root});
  assert.ok(Buffer.byteLength(socket)<=103);
  const dir = path.dirname(socket);
  assert.equal((await fs.stat(dir)).mode & 0o777,0o700);
  await fs.chmod(dir,0o755);
  await assert.rejects(macSocketPath(name,{root}),/权限/);
  await fs.rmdir(dir);
  await fs.symlink(root,dir);
  await assert.rejects(macSocketPath(name,{root}),/权限/);
});
test("macOS: launcher works with a minimal environment and a spaced absolute Node path", mac, async t => {
  const root = await fs.mkdtemp("/tmp/bridge spaced ");
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const node = path.join(root,"node");
  await fs.symlink(process.execPath,node);
  const env = {PATH:"/usr/bin:/bin",HOME:root,CODEX_HOME:path.join(root,"profile"),CODEX_CHAT_BRIDGE_NODE:node};
  await assert.rejects(run("/bin/sh",[launcher,"status"],{env,timeout:12000}),
    err=>err.code===1 && err.stdout.trim()==="offline");
  await assert.rejects(run("/bin/sh",[launcher,"status"],{env:{...env,CODEX_CHAT_BRIDGE_NODE:"relative"}}),/22.12/);
});
