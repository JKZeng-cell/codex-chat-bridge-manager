// Read-only smoke: check native app-server discovery and call the installed stdio tool.
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { panelURI, readPanel } from "../plugins/codex-chat-bridge/panel-resource.mjs";

export function peer(bin, argv, options = {}, onServerRequest) {
  const child = spawn(bin, argv, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], ...options });
  const closed = new Promise(resolve=>child.once("close",resolve));
  const pending = new Map();
  let next = 0;
  const send = (p) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...p }) + "\n");
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let p; try { p = JSON.parse(line); } catch { return; }
    if (p.method && p.id != null) {
      // Never grant a real operator confirmation in a diagnostic.
      onServerRequest?.(p.method);
      send({ id: p.id, result: { action: "decline", content: null, _meta: null } }); return;
    }
    if (p.id == null) return;
    pending.get(p.id)?.(p);
  });
  const end = () => { for (const fn of pending.values()) fn({ error: { message: "RPC transport closed" } }); };
  child.once("exit", end); child.once("error", end); child.stdin.on("error", end);
  return {
    request(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ": timeout")); }, 40000);
        pending.set(id, (p) => {
          clearTimeout(timer); pending.delete(id);
          if (p.error) reject(new Error(method + ": " + p.error.message)); else resolve(p.result);
        });
        send({ id, method, params });
      });
    },
    notify(method) { send({ method }); },
    async close() {
      lines.close(); child.stdin.end();
      const kill = setTimeout(()=>{ if (child.exitCode == null && !child.signalCode) child.kill(); },350);
      let timer;
      await Promise.race([closed,new Promise(resolve=>{timer=setTimeout(resolve,1500);})]);
      clearTimeout(kill);
      clearTimeout(timer);
      // Descendants of the test server can still have a duplicate pipe handle.
      child.stdout.destroy();
      child.stdin.destroy();
    }
  };
}

async function smoke() {
  const root = path.resolve(import.meta.dirname, "..");
  const args=process.argv.slice(2), keepWorker=args.includes("--keep-existing-worker"), aggregateOnly=keepWorker || args.includes("--installed-aggregate");
  const workspace = path.resolve(args.find(a=>!a.startsWith("--")) || root);
  const marketplacePath = path.join(process.env.BRIDGE_TEST_MARKETPLACE || root, ".agents", "plugins", "marketplace.json");
  const plugin = "codex-chat-bridge", market = plugin + "-local";
  const manifest = JSON.parse(await fs.readFile(path.join(root, "plugins", plugin, ".codex-plugin", "plugin.json"), "utf8"));
  const dir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "plugins", "cache", market, plugin, manifest.version);
  const hostRequests = [];
  const cli = peer(process.env.CODEX_NATIVE_BIN || (process.platform === "win32" ? "codex.exe" : "codex"), ["app-server", "--stdio"], { cwd: workspace }, (m) => hostRequests.push(m));
  try {
    await cli.request("initialize", { clientInfo: { name: "bridge_plugin_smoke", version: "1.0.0" }, capabilities: { experimentalApi: true } });
    cli.notify("initialized");
    const { plugin: p } = await cli.request("plugin/read", { marketplacePath, pluginName: plugin });
    assert.equal(p.summary.enabled, true); assert.equal(p.summary.installed, true);
    assert.ok(p.skills.some((s) => s.name === plugin + ":bridge-operator" && s.enabled));
    assert.ok(p.mcpServers.includes("chat-bridge"));
    const { data } = await cli.request("mcpServerStatus/list", { serverName: "chat-bridge", detail: "toolsAndAuthOnly" });
    const inventory = data.find((s) => s.name === "chat-bridge");
    assert.ok(inventory?.tools?.bridge_status, "Native Codex cannot discover the installed MCP tools");
    assert.deepEqual(inventory.tools.bridge_panel_directory?._meta?.ui?.visibility,["app"]);
    for (const name of ["bridge_remove_preview","bridge_remove_confirm"]) assert.deepEqual(inventory.tools[name]?._meta?.ui?.visibility,["app"]);
    assert.equal(inventory.tools.bridge_remove?.annotations?.destructiveHint,true);
    const meta = inventory.tools.bridge_open?._meta;
    assert.equal(meta?.ui?.resourceUri, panelURI);
    assert.deepEqual(meta["openai/ui"].entrypoints.map(v => v.type), ["global","thread"]);
    const icons=inventory.tools.bridge_open.icons;
    assert.deepEqual(icons.map(i=>i.theme),["light","dark"]);
    assert.ok(icons.every(i=>i.mimeType==="image/png" && i.src.startsWith("data:image/png;base64,")));
    const { thread } = await cli.request("thread/start", { cwd: workspace, ephemeral: true, sandbox: "read-only", approvalPolicy: "on-request" });
    const rpc = (tool) => cli.request("mcpServer/tool/call", { threadId: thread.id, server: "chat-bridge", tool, arguments: {} });
    const status = await rpc("bridge_status");
    assert.ok(!status.isError, status.content?.[0]?.text);
    assert.equal(JSON.parse(status.content[0].text).origin,"codex-plugin-ipc");
    assert.equal(JSON.parse(status.content[0].text).quickPrivateChat,true);
    const recovery=JSON.parse(status.content[0].text).recoverPrivateChat;
    if (!keepWorker) {
      const s=JSON.parse(status.content[0].text); assert.equal(recovery,true); assert.equal(s.runtimeVersion,manifest.version); assert.equal(s.removeBot,true);
    }
    const opened = await rpc("bridge_open");
    assert.equal(opened.structuredContent?.runtimeState, "ready");
    if (!aggregateOnly) {
      const prepared = await cli.request("mcpServer/tool/call", {threadId:thread.id, server:"chat-bridge", tool:"bridge_pair_prepare",
        arguments:{action:"create",mode:"quick",platform:"feishu"}, mcpAppScope:{originResourceUri:panelURI}});
      assert.deepEqual(prepared.content,[]);
      assert.match((prepared._meta ?? prepared.meta)?.["chat-bridge/pairing"]?.ticket ?? "", /^[A-Za-z0-9_-]{32}$/, "Native host did not return panel-only metadata");
      const directory = args => cli.request("mcpServer/tool/call",{threadId:thread.id,server:"chat-bridge",tool:"bridge_panel_directory",
        arguments:args,mcpAppScope:{originResourceUri:panelURI}});
      const openedView=await directory({action:"prepare"}), ticket=(openedView._meta??openedView.meta)?.["chat-bridge/directory"]?.ticket;
      assert.deepEqual(openedView.content,[]);assert.match(ticket??"",/^[A-Za-z0-9_-]{32}$/);
      const cancelled=await directory({action:"close",ticket});assert.equal((cancelled._meta??cancelled.meta)?.["chat-bridge/directory"]?.closed,true);
    }
    const resource = await cli.request("mcpServer/resource/read", { threadId:thread.id, server:"chat-bridge", uri:panelURI });
    assert.equal(resource.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
    assert.ok(resource.contents[0].text.includes("ui/initialize"));
    assert.ok(resource.contents[0].text === (await readPanel()).text, "Codex served a different version of the panel");
    if (!aggregateOnly) {
      const blocked = await rpc("bridge_connections");
      assert.equal(blocked.isError, true, "No operator approval was granted");
      assert.ok(hostRequests.includes("mcpServer/elicitation/request"), "Native client did not display a consent request: " + blocked.content?.[0]?.text);
    }
    console.log(JSON.stringify({ nativePlugin: p.summary.name, version:manifest.version, enabled: true, skill: "bridge-operator", nativeTools: Object.keys(inventory.tools).length, nativeConsentChecked: !aggregateOnly,
      privateDirectory:!aggregateOnly, privatePairMetadata:!aggregateOnly, workerSupportsRecovery:recovery===true, entrypoints: ["global","thread"], sidebarIcons:icons.map(i=>i.theme), nativePanelBytes: Buffer.byteLength(resource.contents[0].text) }));
  } finally { await cli.close(); }
  const m = JSON.parse(await fs.readFile(path.join(dir, ".mcp.json"), "utf8")).mcpServers["chat-bridge"];
  const mcp = peer(m.command, m.args, { cwd: dir });
  try {
    await mcp.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "bridge-smoke", version: "1" } });
    mcp.notify("notifications/initialized");
    const all = (await mcp.request("tools/list")).tools;
    const answer = await mcp.request("tools/call", { name: "bridge_status", arguments: {} });
    if (answer.isError) throw new Error(answer.content[0].text);
    if (!aggregateOnly) {
      const denied = await mcp.request("tools/call", { name: "bridge_connections", arguments: {} });
      assert.equal(denied.isError, true);
    }
    console.log(JSON.stringify({ installedCache: dir, tools: all.length, withoutConsentChecked: !aggregateOnly, ...JSON.parse(answer.content[0].text) }));
  } finally { await mcp.close(); }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await smoke();
