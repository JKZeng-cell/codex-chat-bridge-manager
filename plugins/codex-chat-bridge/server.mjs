import { requestConsent } from "./consent.mjs";
import os from "node:os";
import manifest from "./.codex-plugin/plugin.json" with {type:"json"};
import { createBridge } from "./bridge.mjs";
import { tools, validate } from "./tools.mjs";
import { bridgeIcons, isPanelURI, panelResource, readPanel } from "./panel-resource.mjs";
import { createSupervisor, ipcBase } from "./lifecycle.mjs";

// A long-lived Windows stdio process must not lock the versioned plugin cache directory during updates.
process.chdir(os.tmpdir());
const supervisor = createSupervisor();
const call = createBridge({baseUrl:ipcBase,displayOrigin:"codex-plugin-ipc",fetcher:supervisor.fetcher});
const robot = process.env.CODEX_CHAT_BRIDGE_CHILD === "1";
const wake = () => supervisor.ensure().catch(() => ({ state: "unavailable" }));
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const pending = new Map(), active = new Map();
let capabilities, version;
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\n");

async function handle(req) {
  if (!req || req.jsonrpc !== "2.0") return;
  if (!req.method) { pending.get(req.id)?.(req); return; }
  if (req.id == null) {
    if (req.method === "notifications/cancelled") active.get(req.params?.requestId)?.abort();
    return;
  }
  const id = req.id;
  const ok = (result) => send({ id, result });
  const fail = (code, message) => send({ id, error: { code, message } });
  if (req.method === "initialize") {
    if (capabilities) return fail(-32600, "Already initialized");
    capabilities = req.params?.capabilities || {};
    version = versions.includes(req.params?.protocolVersion) ? req.params.protocolVersion : versions[0];
    if (!robot) void wake();
    return ok({ protocolVersion: version, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "chat-bridge", title:"机器人连接", version: manifest.version, icons: bridgeIcons } });
  }
  if (req.method === "ping") return ok({});
  if (!capabilities) return fail(-32002, "Not initialized");
  if (req.method === "tools/list") return ok({ tools: robot ? [] : tools });
  if (req.method === "resources/list") return ok({ resources: robot ? [] : [panelResource] });
  if (req.method === "resources/templates/list") return ok({ resourceTemplates: [] });
  if (req.method === "resources/read") {
    if (robot || !isPanelURI(req.params?.uri)) return fail(-32002, "Unknown resource");
    return ok({ contents: [await readPanel(req.params.uri)] });
  }
  if (req.method !== "tools/call") return fail(-32601, "Method not found");
  if (active.size >= 16 || active.has(id)) return fail(-32000, "Too many concurrent calls");
  const controller = new AbortController(); active.set(id, controller);
  try {
    if (robot) throw new Error("机器人任务不能使用操作员管理工具");
    if (req.params?.name === "bridge_open") {
      validate("bridge_open", req.params.arguments ?? {});
      const runtime = await wake();
      return ok({ content: [{ type: "text", text: "机器人连接面板" }], structuredContent: { runtimeState: runtime.state } });
    }
    if (req.params?.name === "bridge_pair_prepare" ||
        (req.params?.name === "bridge_panel_directory" && ["prepare","close"].includes(req.params.arguments?.action)))
      return ok(await call(req.params.name, req.params.arguments ?? {}));
    const state = (await wake()).state;
    if (state !== "ready") throw new Error(state === "occupied" ? "无法验证本机插件服务，未启动其他实例。" :
      process.env.CODEX_CHAT_BRIDGE_AUTOSTART === "0" ? "当前已禁用插件服务自动启动，请检查插件的启动配置。" :
      "插件服务未能启动，可在面板中重试。");
    ok(await call(req.params?.name, req.params?.arguments ?? {}, message =>
      requestConsent(message, {signal:controller.signal, capabilities, version, pending, send})));
  } catch (err) { ok({ isError: true, content: [{ type: "text", text: err.message }], ...(err.consent ? {_meta:{"chat-bridge/consent":err.consent}} : {}) }); }
  finally { active.delete(id); }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const i = buffer.indexOf("\n");
    if (i < 0) break;
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
    if (!line.trim()) continue;
    if (line.length > 262144) { process.stdin.destroy(); break; }
    try { void handle(JSON.parse(line)).catch(() => send({ id: null, error: { code: -32603, message: "Internal error" } })); }
    catch { send({ id: null, error: { code: -32700, message: "Parse error" } }); }
  }
  if (buffer.length > 262144) process.stdin.destroy();
});
process.stdin.on("close", () => { for (const controller of active.values()) controller.abort(); });
