import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { parseArgs, validateBaseUrl, readStatus, projectResource } from "../.agents/skills/codex-chat-bridge-manager/scripts/status.mjs";
import { loadManagerConfig, buildRuntimeConfigFromBot } from "../src/config.js";
import { createManagerServer } from "../src/managerServer.js";
import { createBotStore } from "../src/botStore.js";
import { createThreadStore } from "../src/threadStore.js";

const root = path.resolve(import.meta.dirname, "..");
const script = path.join(root, ".agents/skills/codex-chat-bridge-manager/scripts/status.mjs");

async function serve(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

function cli(args, cwd = os.tmpdir(), executableScript = script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executableScript, ...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("agent status rejects remote/credential URLs and write-like arguments before fetching", async () => {
  for (const url of ["https://127.0.0.1:3210", "http://example.com", "http://127.0.0.1.example.com", "http://user:secret@localhost", "file:///tmp", "http://localhost/api", "http://localhost?token=private", "http://localhost/#secret"]) {
    assert.throws(() => validateBaseUrl(url));
    await assert.rejects(readStatus({ baseUrl: url }, { fetch() { assert.fail("Invalid URL must not fetch"); } }));
  }
  for (const url of ["http://127.0.0.1:3210", "http://localhost:3211", "http://[::1]:3210"]) assert.equal(validateBaseUrl(url), url);
  for (const args of [["--method", "POST"], ["--resource", "restart"], ["--resource", "sessions"], ["--resource", "bots", "--bot-id", "one"], ["--base-url"], ["--resource", "bots", "--resource", "skills"], ["--resource", "sessions", "--bot-id", "../escape"]]) assert.throws(() => parseArgs(args));
  assert.deepEqual(parseArgs(["--help"]), { help: true });
});

test("agent status applies GET-only, redirect rejection, timeout and metadata projection", async (t) => {
  const methods = [];
  const baseUrl = await serve(t, (req, res) => {
    methods.push(req.method);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ bots: [{ id: "one", name: "Demo", platform: "wecom", appSecret: "private-secret", appId: "private-id", workdir: "private-path" }] }));
  });
  let settings;
  const result = await readStatus({ baseUrl, resource: "bots" }, { fetch(url, init) { settings = init; return fetch(url, init); } });
  assert.deepEqual(result, { ok: true, resource: "bots", data: { bots: [{ id: "one", name: "Demo", platform: "wecom" }] } });
  assert.deepEqual(methods, ["GET"]);
  assert.equal(settings.redirect, "error");
  assert.ok(settings.signal instanceof AbortSignal);
  assert.equal(JSON.stringify(result).includes("private"), false);
  const projected = projectResource("system", { system: { state: "running", cwd: "private-path" }, codex: { state: "ready", token: "private-token" },
    services: [{ bot: { id: "one", appSecret: "private-secret" }, service: { state: "running", queue: { activeCount: 2, pendingCount: 3 }, lastError: "private-error" }, logs: ["private-log"] }] });
  assert.deepEqual(projected.services[0].queue, { activeCount: 2, pendingCount: 3 });
  assert.equal(projected.codex.modelConnectivity, "not-checked");
  assert.equal(JSON.stringify(projected).includes("private"), false);
  assert.throws(() => projectResource("bots", { bots: {} }), /shape/);
});

test("standalone installed Skill works outside the checkout and never follows redirects or reveals raw failures", async (t) => {
  const installed = await fs.mkdtemp(path.join(os.tmpdir(), "installed-bridge-skill-"));
  await fs.cp(path.dirname(path.dirname(script)), installed, { recursive: true });
  t.after(() => fs.rm(installed, { recursive: true, force: true }));
  const installedScript = path.join(installed, "scripts/status.mjs");
  let externalRequests = 0;
  const target = await serve(t, (_req, res) => { externalRequests++; res.end("private-response"); });
  const baseUrl = await serve(t, (_req, res) => { res.writeHead(302, { Location: target }); res.end(); });
  await assert.rejects(readStatus({ baseUrl, resource: "bots" }), /Cannot read/);
  assert.equal(externalRequests, 0);
  const failed = await serve(t, (_req, res) => { res.writeHead(500); res.end("private-secret"); });
  const result = await cli(["--base-url", failed, "--resource", "bots"]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, "");
  assert.equal(JSON.parse(result.stderr).ok, false);
  assert.equal(result.stderr.includes("private"), false);
  const successful = await serve(t, (_req, res) => { res.setHeader("Content-Type", "application/json"); res.end('{"bots":[]}'); });
  const success = await cli(["--base-url", successful, "--resource", "bots"], installed, installedScript);
  assert.equal(success.code, 0);
  assert.deepEqual(JSON.parse(success.stdout).data.bots, []);
  const help = await cli(["--help"]);
  assert.equal(help.code, 0);
});

test("agent status caps response bytes and bounds waiting without switching profiles", async (t) => {
  const large = await serve(t, (_req, res) => { res.end(JSON.stringify({ bots: [], padding: "x".repeat(1024 * 1024) })); });
  await assert.rejects(readStatus({ baseUrl: large, resource: "bots" }), /exceeds 1 MiB/);
  let requests = 0;
  const slow = await serve(t, () => { requests++; });
  await assert.rejects(readStatus({ baseUrl: slow, resource: "bots" }, { timeoutMs: 30 }), /Cannot read/);
  assert.equal(requests, 1);
  const stalledBody = await serve(t, (_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"bots":['); });
  await assert.rejects(readStatus({ baseUrl: stalledBody, resource: "bots" }, { timeoutMs: 50 }), /timed out/);
  const invalid = await serve(t, (_req, res) => { res.end("private invalid JSON"); });
  await assert.rejects(readStatus({ baseUrl: invalid, resource: "bots" }), /invalid JSON/);
});

test("OpenAPI read-only operations match a real isolated manager and preserve private session/skill data", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-api-"));
  const config = loadManagerConfig();
  config.manager = { host: "127.0.0.1", port: 0 };
  config.feishu = { ...config.feishu, appId: "", appSecret: "" };
  config.runtime = { ...config.runtime, managerStateDir: path.join(dir, "manager"), botsStateDir: path.join(dir, "bots") };
  config.cli = { ...config.cli, configDir: path.join(dir, "cli") };
  config.skills = { ...config.skills, roots: [path.join(dir, "skills")], bundledRoots: [] };
  const skillPath = path.join(dir, "skills", "fixture", "SKILL.md");
  await fs.mkdir(path.dirname(skillPath), { recursive: true });
  await fs.writeFile(skillPath, "---\nname: fixture\ndescription: private description\n---\nLocal fixture");
  const bots = createBotStore(path.join(config.runtime.managerStateDir, "bots.json"));
  const bot = await bots.save({ id: "fixture-bot", name: "Demo", platform: "wecom", appId: "fixture", appSecret: "private-secret", autoStart: false });
  const runtime = buildRuntimeConfigFromBot(bot, config);
  const store = createThreadStore(runtime.runtime.sessionThreadStorePath);
  await store.set("p2p:fixture", { sessionKey: "p2p:fixture", chatType: "p2p", history: [{ status: "completed", userPrompt: "private-prompt", responseText: "private-answer" }] });
  const server = createManagerServer(config, { codexStatus: { getStatus: () => ({ state: "unchecked" }), refresh: async () => ({ state: "unchecked" }) } });
  t.after(async () => { await server.stop(); await fs.rm(dir, { recursive: true, force: true }); });
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.getAddress().port}`;
  const spec = JSON.parse(await fs.readFile(path.join(root, "docs/openapi.json"), "utf8"));
  const ids = new Set();
  for (const [route, operations] of Object.entries(spec.paths)) {
    assert.deepEqual(Object.keys(operations), ["get"]);
    assert.equal(ids.has(operations.get.operationId), false); ids.add(operations.get.operationId);
    const url = new URL(route, baseUrl);
    if (route === "/api/sessions") url.searchParams.set("botId", bot.id);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    const payload = await response.json();
    let schema = operations.get.responses["200"].content["application/json"].schema;
    if (schema.$ref) schema = schema.$ref.slice(2).split("/").reduce((value, key) => value[key], spec);
    for (const key of schema.required) assert.ok(Object.hasOwn(payload, key), `${route}: ${key}`);
  }
  for (const resource of ["system", "bots", "sessions", "skills"]) {
    const data = await readStatus({ baseUrl, resource, ...(["sessions", "skills"].includes(resource) ? { botId: bot.id } : {}) });
    assert.equal(data.ok, true);
    assert.equal(JSON.stringify(data).includes("private"), false);
    if (resource === "sessions") assert.equal(data.data.sessions[0].historyCount, 1);
    if (resource === "skills") assert.equal(data.data.skills[0].name, "fixture");
  }
});

test("agent discovery links resolve locally, OpenAPI refs exist and repository metadata is valid", async () => {
  const files = ["README.md", "README.en.md", "AGENTS.md", "llms.txt", "docs/AGENT_GUIDE.md", "docs/LOCAL_API.md", ".agents/skills/codex-chat-bridge-manager/SKILL.md"];
  const prefix = "https://raw.githubusercontent.com/JKZeng-cell/codex-chat-bridge-manager/main/";
  for (const file of files) {
    const content = await fs.readFile(path.join(root, file), "utf8");
    for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
      const href = match[1].split("#")[0];
      if (!href) continue;
      const target = href.startsWith(prefix) ? path.join(root, href.slice(prefix.length)) : /^https?:/.test(href) ? null : path.resolve(root, path.dirname(file), href);
      if (target) await fs.access(target);
    }
  }
  const spec = JSON.parse(await fs.readFile(path.join(root, "docs/openapi.json"), "utf8"));
  function refs(value) {
    if (!value || typeof value !== "object") return;
    if (value.$ref) assert.ok(value.$ref.slice(2).split("/").reduce((item, key) => item?.[key], spec), value.$ref);
    for (const item of Object.values(value)) refs(item);
  }
  refs(spec);
  for (const server of spec.servers) validateBaseUrl(server.url);
  const meta = JSON.parse(await fs.readFile(path.join(root, ".github/repository-metadata.json"), "utf8"));
  assert.ok(meta.description.length <= 350);
  assert.ok(meta.topics.length <= 20);
  assert.equal(new Set(meta.topics).size, meta.topics.length);
  assert.ok(meta.topics.every((topic) => /^[a-z0-9-]{1,50}$/.test(topic)));
});
