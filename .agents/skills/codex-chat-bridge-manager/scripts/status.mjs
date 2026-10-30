import { pathToFileURL } from "node:url";

const resources = {
  system: "/api/system/status", bots: "/api/bots", sessions: "/api/sessions", skills: "/api/skills"
};
const help = `Usage: node status.mjs [--base-url http://127.0.0.1:3210] [--resource system|bots|sessions|skills] [--bot-id ID]
Read-only local manager inspection. Desktop default: http://127.0.0.1:3211.
Sessions require --bot-id. No service is started and no write request is made.`;

export function validateBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("Invalid manager base URL"); }
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Use an HTTP loopback origin without credentials, path, query or fragment");
  }
  return url.origin;
}

export function parseArgs(args) {
  const options = { baseUrl: "http://127.0.0.1:3210", resource: "system" };
  const seen = new Set();
  const keys = { "--base-url": "baseUrl", "--resource": "resource", "--bot-id": "botId" };
  if (args.length === 1 && args[0] === "--help") return { help: true };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!Object.hasOwn(keys, flag) || seen.has(flag) || !args[i + 1] || args[i + 1].startsWith("--")) {
      throw new Error("Invalid arguments; use --help");
    }
    seen.add(flag);
    options[keys[flag]] = args[++i];
  }
  options.baseUrl = validateBaseUrl(options.baseUrl);
  if (!Object.hasOwn(resources, options.resource)) throw new Error("Unsupported resource");
  if (options.resource === "sessions" && !options.botId) throw new Error("Sessions require --bot-id");
  if (options.botId && (!["sessions", "skills"].includes(options.resource) || !/^[a-zA-Z0-9_-]{1,100}$/.test(options.botId))) {
    throw new Error("Use a valid --bot-id only with sessions or skills");
  }
  return options;
}

function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Unexpected manager response shape");
  return value;
}

function list(value) {
  if (!Array.isArray(value)) throw new Error("Unexpected manager response shape");
  return value;
}

const text = (value) => typeof value === "string" ? value.slice(0, 1024) : "";
const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const bot = (value) => ({ id: text(object(value).id), name: text(value.name), platform: text(value.platform) });

export function projectResource(resource, payload) {
  object(payload);
  if (resource === "system") {
    const system = object(payload.system), codex = object(payload.codex);
    if (typeof system.state !== "string") throw new Error("Unexpected manager response shape");
    return {
      system: { state: text(system.state), uptimeMs: count(system.uptimeMs), nodeVersion: text(system.nodeVersion), platform: text(system.platform) },
      codex: { state: text(codex.state), version: text(codex.version), authMode: text(codex.authMode),
        checkedAt: text(codex.checkedAt), checking: codex.checking === true, modelConnectivity: "not-checked" },
      services: list(payload.services).map((entry) => ({ bot: bot(object(entry).bot),
        state: text(object(entry.service).state),
        queue: { activeCount: count(entry.service.queue?.activeCount), pendingCount: count(entry.service.queue?.pendingCount) } }))
    };
  }
  if (resource === "bots") return { bots: list(payload.bots).map(bot) };
  if (resource === "skills") return { skills: list(payload.skills).map((entry) => ({
    name: text(object(entry).name), source: text(entry.source), selected: entry.selected === true
  })) };
  if (resource === "sessions") return { sessions: list(payload.sessions).map((entry) => ({
    sessionKey: text(object(entry).sessionKey), chatType: text(entry.chatType), updatedAt: text(entry.updatedAt),
    historyCount: Array.isArray(entry.history) ? entry.history.length : 0,
    latestStatus: text(Array.isArray(entry.history) ? entry.history.at(-1)?.status : "")
  })) };
  throw new Error("Unsupported resource");
}

async function readJson(response) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new Error("Manager response exceeds 1 MiB; use the local UI for larger datasets");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("Manager returned invalid JSON"); }
}

export async function readStatus(options, dependencies = {}) {
  // Revalidate at the call boundary; importing this helper must not bypass its URL policy.
  const args = ["--base-url", options.baseUrl || "http://127.0.0.1:3210", "--resource", options.resource || "system"];
  if (options.botId != null) args.push("--bot-id", options.botId);
  const parsed = parseArgs(args);
  const url = new URL(resources[parsed.resource], parsed.baseUrl);
  if (parsed.botId) url.searchParams.set("botId", parsed.botId);
  let response;
  try {
    response = await (dependencies.fetch || fetch)(url, {
      method: "GET", redirect: "error", signal: AbortSignal.timeout(dependencies.timeoutMs ?? 5000), headers: { Accept: "application/json" }
    });
  } catch {
    throw new Error("Cannot read the selected local manager; confirm it is running on the intended port (no automatic fallback)");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Manager request failed (HTTP ${response.status})`);
  }
  let payload;
  try { payload = await readJson(response); }
  catch (error) {
    if (["TimeoutError", "AbortError"].includes(error.name)) throw new Error("Manager response timed out");
    throw error;
  }
  return { ok: true, resource: parsed.resource, data: projectResource(parsed.resource, payload) };
}

export async function main(args = process.argv.slice(2)) {
  try {
    const options = parseArgs(args);
    if (options.help) console.log(help);
    else console.log(JSON.stringify(await readStatus(options), null, 2));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
