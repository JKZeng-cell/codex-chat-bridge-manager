import { panelTool } from "./panel-resource.mjs";

const str = (maxLength, pattern) => ({ type: "string", minLength: 1, maxLength, ...(pattern ? { pattern } : {}) });
const choice = (...values) => ({ type: "string", enum: values });
const list = (items, minItems = 0) => ({ type: "array", items, minItems, maxItems: 100, uniqueItems: true });
const botId = str(100, "^[a-zA-Z0-9_-]+$");
const sessionKey = str(300, "^[^\\x00-\\x1f\\x7f]+$");
const access = list(str(256, "^[^\\s,\\x00-\\x1f\\x7f]+$"), 1);
const platform = choice("feishu", "wecom", "weixin", "dingtalk");
const privateKey = str(32, "^[A-Za-z0-9_-]{32}$");
const bool = { type: "boolean" };
const settings = {
  model: str(120, "^[a-zA-Z0-9._:-]+$"), sandbox: choice("read-only", "workspace-write"),
  reasoningEffort: choice("default", "low", "medium", "high", "xhigh"), memory: bool,
  skills: list(str(150, "^[\\w.-]+:[\\w.-]+$")), allowedChatIds: access, allowedUserIds: access, autoStart: bool
};
const revision = str(24,"^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$");
const tool = (name, description, properties, required, readOnlyHint) => ({
  name, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
  _meta: { ui: { visibility: ["model", "app"] }, "openai/widgetAccessible": true },
  annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: name === "bridge_binding" || name === "bridge_service" }
});

export const tools = [
  panelTool,
  panelOnly(tool("bridge_panel_directory", "Show the operator-requested local overview in the sidebar. May include memory and auto-start switches, never access lists, model or skill catalogs, credentials, history or controls.", {
    action:choice("prepare","show","refresh","close"), ticket:privateKey, preferences:bool
  }, ["action"], true)),
  tool("bridge_status", "Read aggregate state from this Codex plugin's private runtime, never the desktop edition.", {}, [], true),
  tool("bridge_connections", "List bots, state, model, sandbox, reasoning, memory and pending changes. Specify botId for its access lists.", { botId }, [], true),
  tool("bridge_catalog", "List available local model IDs, reasoning options and assignable skills for one bot. Filter long skill lists by search.", { botId, search: str(100) }, ["botId"], true),
  tool("bridge_configure", "Save only supplied settings on one existing bot. Use exact catalog IDs (default = inherit); skill IDs are source:name. Nonempty access lists replace that dimension. Does not restart the bot.", {
    botId, ...settings
  }, ["botId"], false),
  panelOnly(tool("bridge_panel_read","Show only the selected bot's requested settings section or session titles in the sidebar. Never returns credentials or transcripts.",
    {botId,section:choice("access","catalog","sessions","remote","desktopCheck"),search:str(100)},["botId","section"],true)),
  panelOnly(tool("bridge_settings_prepare","Review exact changes for one bot at its displayed revision, without saving or reconnecting.",
    {botId,revision,...settings,service:choice("start","stop","restart"),publish:sessionKey,remote:bool},["botId","revision"],true)),
  panelOnly(tool("bridge_settings_apply","Apply only the change reviewed and confirmed in the sidebar. A ticket cannot be replayed.",
    {ticket:privateKey},["ticket"],false)),
  tool("bridge_service", "Start, stop or restart one bot only. Never interrupts an active or queued task.", { botId, action: choice("start", "stop", "restart") }, ["botId", "action"], false),
  tool("bridge_remove", "Remove one specified local plugin binding only after operator confirmation. Disconnects the bot; preserves platform accounts and chat history. Never use as a connectivity diagnostic.",{botId},["botId"],false),
  panelOnly(tool("bridge_remove_preview","Prepare a private removal confirmation for one existing bot, or dismiss that unused confirmation. Does not disconnect anything.",
    {botId,dismiss:privateKey},[],true)),
  panelOnly(tool("bridge_remove_confirm","Remove the one binding explicitly confirmed in the sidebar. Never deletes native threads or platform accounts.",
    {ticket:privateKey},["ticket"],false)),
  tool("bridge_sessions", "List native thread mappings for a bot, or inspect one chat. History is opt-in, bounded and private.", { botId, sessionKey, includeHistory: bool }, ["botId"], true),
  tool("bridge_compress", "Compress one idle conversation; preserve bridge history and start its next native thread from a summary.", { botId, sessionKey }, ["botId", "sessionKey"], false),
  tool("bridge_binding", "Create, poll or cancel a QR binding on this manager. New bots are staged offline for access setup. Poll only the active binding after the operator scans.", {
    action: choice("create", "poll", "cancel"), platform: choice("feishu", "wecom", "weixin", "dingtalk"),
    name: str(80, "^[^\\x00-\\x1f\\x7f]+$"), bindingId: str(36, "^[0-9a-fA-F-]{36}$")
  }, ["action"], false),
  panelOnly(tool("bridge_pair_prepare", "Prepare one sidebar pairing action. No platform request or change is made.", {
    action: choice("create", "poll", "cancel", "connect", "retry", "resume", "repair"), botId, mode:choice("quick"), platform, name: str(80, "^[^\\x00-\\x1f\\x7f]+$"),
    pairing: privateKey, allowedUserIds: access, allowedChatIds: access, autoStart: bool
  }, ["action"], true)),
  panelOnly(tool("bridge_pair_apply", "Apply one short-lived, single-use sidebar pairing ticket.", { ticket: privateKey }, ["ticket"], false))
];

function panelOnly(t) {
  t._meta.ui.visibility = ["app"];
  t._meta["openai/visibility"] = "private";
  if (!t.annotations.readOnlyHint) t.annotations.openWorldHint = true;
  return t;
}

function check(schema, value) {
  if (schema.type === "string") return typeof value === "string" &&
    (!schema.enum || schema.enum.includes(value)) && (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
    (!schema.minLength || value.length >= schema.minLength) && (!schema.maxLength || value.length <= schema.maxLength);
  if (schema.type === "boolean") return typeof value === "boolean";
  if (schema.type === "array") return Array.isArray(value) && value.length >= schema.minItems && value.length <= schema.maxItems &&
    new Set(value).size === value.length && value.every((v) => check(schema.items, v));
  return value && typeof value === "object" && !Array.isArray(value) && schema.required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => Object.hasOwn(schema.properties, key) && check(schema.properties[key], value[key]));
}

export function validate(name, args) {
  const spec = tools.find((t) => t.name === name);
  if (!spec || !check(spec.inputSchema, args)) throw new Error("无效工具参数；请使用工具声明中的字段和类型。");
  if (name === "bridge_panel_directory" && (args.action === "prepare" ? args.ticket !== undefined : !args.ticket || args.preferences !== undefined))
    throw new Error("连接概况需要当前面板的查看确认。");
  if (name === "bridge_remove_preview" && Object.keys(args).length!==1) throw new Error("请选择一个机器人或取消当前确认。");
  if (name === "bridge_panel_read" && args.search && args.section!=="catalog") throw new Error("仅技能目录支持搜索。");
  if (name === "bridge_settings_prepare" && (Object.keys(args).length<3 || ((args.service || args.publish || args.remote!==undefined) && Object.keys(args).length!==3)))
    throw new Error("请分别确认设置变更和连接操作。");
  if (name === "bridge_configure" && Object.keys(args).length === 1) throw new Error("未指定要修改的设置");
  if (args.includeHistory && !args.sessionKey) throw new Error("读取历史必须指定单个会话");
  if (name === "bridge_binding" && (args.action === "create" ? (!args.platform || args.bindingId) : (!args.bindingId || args.platform || args.name))) {
    throw new Error("创建需要 platform，查询或取消只接受 bindingId");
  }
  if (name === "bridge_pair_prepare") {
    if (["resume","repair"].includes(args.action)) {
      if (!args.botId || Object.keys(args).length !== 2) throw new Error("继续验证需要且只接受当前机器人标识。");
      return;
    }
    if (args.botId) throw new Error("此操作不接受机器人标识。");
    const { action, pairing, platform, name: label, allowedChatIds, allowedUserIds, autoStart } = args;
    const listCount = Number(Boolean(allowedChatIds)) + Number(Boolean(allowedUserIds));
    if (action === "create" ? !platform || pairing || listCount || (autoStart !== undefined && args.mode !== "quick") :
        !pairing || platform || label || args.mode || (action === "connect" ? listCount !== 1 : listCount || autoStart !== undefined)) {
      throw new Error("请选择平台，或为本次扫码指定有效的操作和访问名单。");
    }
  }
}
