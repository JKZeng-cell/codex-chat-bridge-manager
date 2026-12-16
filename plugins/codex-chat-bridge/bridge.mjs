import { validate } from "./tools.mjs";
import { createPanelPairing } from "./panel-pairing.mjs";
import { createPanelDirectory } from "./panel-directory.mjs";
import { createRemoval } from "./removal.mjs";
import { randomBytes } from "node:crypto";

const legacy = { apiVersion: 0 };
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const txt = (v, max = 300) => typeof v === "string" ? v.slice(0, max) : "";
const skillId = (s) => s.source + ":" + s.name;
const list = (v) => { if (!Array.isArray(v)) throw new Error("桥接服务返回了意外的数据格式"); return v; };
const result = (data, extra = []) => ({ content: [{ type: "text", text: JSON.stringify(data) }, ...extra] });
const upgrade = () => { throw new Error("当前运行时不支持此操作。请升级 Codex 桥接插件；现有连接未改动。"); };
const isBusy = (s) => Boolean(s.queue?.activeCount || s.queue?.pendingCount);

export function loopback(value) {
  const u = new URL(value);
  if (u.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) ||
      u.username || u.password || u.pathname !== "/" || u.search || u.hash) throw new Error("仅支持无凭据的本机 HTTP 地址");
  return u.origin;
}

export function createBridge({ baseUrl = "http://127.0.0.1", displayOrigin,
  fetcher = fetch, timeout = 10000 } = {}) {
  const origin = loopback(baseUrl);
  const bindings = new Map();
  const reviews = new Map();
  const privateSettings = data => ({content:[],_meta:{"chat-bridge/settings":data}});
  const linkFor = (id, patch) => api("/api/plugin/bots/"+id+"/remote", patch ? "POST" : "GET", patch);
  async function api(route, method = "GET", data, optional = false) {
    let res;
    try {
      res = await fetcher(origin + route, { method, redirect: "error", signal: AbortSignal.timeout(route==="/runtime/desktop-check"?55000:timeout),
        headers: { Accept: "application/json", ...(data ? { "Content-Type": "application/json" } : {}) },
        ...(data ? { body: JSON.stringify(data) } : {}) });
    } catch {
      if (method==="POST" && route.endsWith("/removal")) throw new Error("连接已中断，移除结果未确认。请先刷新列表核对，不要重复提交。");
      throw new Error("插件运行时未连接；请重新打开机器人连接面板。");
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (optional && res.status === 404) return legacy;
      if (route.endsWith("/remote")) {
        if (res.status===422) throw new Error("请先在电脑上的 Codex 登录 ChatGPT 账号。");
        if (res.status===423) throw new Error("请等待当前任务和绑定完成后再确认。");
        if (res.status===404) throw new Error("请刷新插件并确认已更新桥接后台。");
      }
      if(route==="/api/plugin/sessions/publish" && res.status!==409)
        throw new Error(res.status===423?"请在机器人空闲且会话记忆开启时再加入。":"未能确认旧会话已加入。请重新查看最近会话，确认原生记录仍存在。");
      if (route.endsWith("/removal")) {
        if (res.status===423) throw new Error("机器人正在执行任务、扫码或授权。请完成后再移除。");
        if (res.status===404) throw new Error("未找到此连接，请刷新列表。");
        if (res.status!==409) throw new Error("未能确认移除状态，请刷新列表核对，不要重复提交。");
      }
      throw new Error(res.status === 409 ? "配置已变化，请重新读取后确认" : "插件运行时拒绝操作（" + res.status + "），请刷新插件状态");
    }
    const chunks = []; let size = 0;
    for await (const chunk of res.body) {
      if ((size += chunk.length) > 8 * 1024 * 1024) throw new Error("响应过大，请指定单个机器人或会话");
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new Error("桥接服务未返回 JSON"); }
  }
  const info = () => api("/api/plugin/info", "GET", undefined, true);
  const entries = async () => list((await api("/api/system/status")).services);
  const directory = createPanelDirectory(entries);
  const removalRoute=id=>"/api/plugin/bots/"+encodeURIComponent(id)+"/removal";
  const removal=createRemoval({
    inspect:async id=>{if ((await info()).removeBot!==true) upgrade(); return api(removalRoute(id));},
    erase:(id,expectedUpdatedAt)=>api(removalRoute(id),"POST",{expectedUpdatedAt})
  });
  const skills = async (id) => list((await api("/api/skills?botId=" + encodeURIComponent(id))).skills);
  const get = async (id) => {
    const row = (await entries()).find((e) => e.bot.id === id);
    if (!row) throw new Error("未找到此机器人");
    return row;
  };
  const idle = (service) => { if (isBusy(service)) throw new Error("机器人仍有任务，请等待完成"); };
  const models = async (caps) => list(caps.apiVersion >= 1 ? caps.models : (await api("/api/overview")).models);
  const session = (s) => {
    const threadId = uuid.test(s.threadId || "") ? s.threadId : null;
    return { sessionKey: txt(s.sessionKey), title:txt(s.title,100), nativePrepared:s.nativePrepared===true, threadId, openInCodex: threadId ? "codex://threads/" + threadId : null,
      resume: threadId ? "codex resume " + threadId : null,
      turns: s.turns ?? s.history?.length ?? 0, compressed: Boolean(s.compressed || s.compressedSummary), updatedAt: txt(s.updatedAt) };
  };
  function project({ bot: b, service: s }, detail) {
    return { id: b.id, name: txt(b.name), platform: b.platform || "feishu", state: s.state,
      model: b.model || "default", activeModel: txt(s.model) || "default", sandbox: b.sandbox || "inherit",
      reasoningEffort: b.reasoningEffort || "default", memory: b.sessionThreadsEnabled !== false, autoStart: b.autoStart,
      pendingReload: Boolean(s.configurationChanged), busy: isBusy(s), selectedSkills: b.preferredSkills?.length || 0,
      allowedChats: b.allowedChatIds?.length || 0, allowedUsers: b.allowedOpenIds?.length || 0,
      needsFirstChat: Boolean(b.quickPrivate && b.requireAccessList && b.sandbox === "read-only" && !b.allowedChatIds?.length && !b.allowedOpenIds?.length),
      privateEventSeen: Boolean(s.lastPrivateEventAt),
      ...(detail ? { allowedChatIds: b.allowedChatIds || [], allowedUserIds: b.allowedOpenIds || [] } : {}) };
  }
  const createQR = a => api("/api/bindings", "POST", { platform: a.platform, name: a.name, configureFirst: true });
  const readQR = (id, action) => api("/api/bindings/" + id + (action === "poll" ? "/poll" : ""), action === "poll" ? "POST" : "DELETE");
  function qrResult(s) {
    const waiting = ["starting", "waiting", "scanned", "binding"].includes(s.state);
    const png = waiting && /^data:image\/png;base64,([A-Za-z0-9+/=]{1,180000})$/.exec(s.qrDataUrl || "");
    return result({ bindingId: s.id, platform: s.platform, state: s.state, botId: s.botId || null, expiresAt: s.expiresAt, message: txt(s.message) },
      png ? [{ type: "image", mimeType: "image/png", data: png[1] }] : []);
  }
  const panel = createPanelPairing({
    resume: async (id,action) => {
      if (!(await info()).recoverPrivateChat) throw new Error("旧后台尚不支持继续验证。请在没有任务时更新桥接插件。");
      return api("/api/plugin/quick-bots/" + encodeURIComponent(id) + "/" + action, "POST");
    },
    create: async a => {
      const caps = await info();
      if (a.mode === "quick") {
        if (!caps.quickPrivateChat) throw new Error("正在使用旧版插件后台。请在任务空闲时更新桥接插件后重试。");
        return api("/api/plugin/quick-bindings", "POST", {platform:a.platform, name:a.name, autoStart:a.autoStart === true});
      }
      if (caps.apiVersion < 1) upgrade(); return createQR(a);
    },
    readQuick: (id, retry) => api("/api/plugin/quick-bindings/" + id + (retry ? "/retry" : ""), retry ? "POST" : "GET"),
    read: readQR, present: qrResult, get, save: patch => api("/api/bots", "POST", patch),
    start: async id => (await api("/api/bots/" + id + "/service", "POST", { action:"start" })).service
  });
  async function catalogFor(a) {
    const {bot}=await get(a.botId);
    const caps=await info(), catalog=await skills(a.botId), found=catalog.filter(s=>!a.search || skillId(s).toLowerCase().includes(a.search.toLowerCase()));
    return {current:{model:txt(bot.model,120)||"default",sandbox:txt(bot.sandbox,32)||"inherit",reasoningEffort:txt(bot.reasoningEffort,32)||"default"},
      models:(await models(caps)).map(m=>({id:m.id,label:txt(m.label),efforts:m.efforts||[]})),sandboxes:caps.sandboxes||[],
      selectedSkillIds:catalog.filter(s=>s.selected).map(skillId), totalMatchingSkills:found.length,
      skills:found.slice(0,100).map(s=>({id:skillId(s),selected:Boolean(s.selected)}))};
  }
  async function indexFor(id) {
    const caps=await info(), data=await api((caps.apiVersion>=1?"/api/plugin/sessions?":"/api/sessions?")+new URLSearchParams({botId:id}));
    return {total:data.total??data.sessions.length,sessions:list(data.sessions).slice(0,100).map(session)};
  }
  async function settingsPatch(a,revision) {
      const {botId}=a;
      const {bot}=await get(botId), caps=await info(), modern=caps.apiVersion>=1;
      if (revision && (!modern || revision!==bot.updatedAt)) throw new Error("配置已变化，请重新打开机器人设置。");
      if (!modern && (a.sandbox || a.reasoningEffort || a.memory === false)) upgrade();
      const patch = { id: botId, ...(modern ? { expectedUpdatedAt: bot.updatedAt } : {}) };
      if (a.model || (a.reasoningEffort && a.reasoningEffort !== "default")) {
        const match = (await models(caps)).find(m=>m.id===(a.model??bot.model));
        if (a.model && a.model !== "default" && !match) throw new Error("请从当前本机模型目录中选择");
        if (a.reasoningEffort && a.reasoningEffort !== "default" && !match?.efforts?.includes(a.reasoningEffort)) throw new Error("请先选择明确支持该推理强度的模型");
        if (a.model) patch.model = a.model === "default" ? "" : a.model;
        if (a.model && !a.reasoningEffort && bot.reasoningEffort && !match?.efforts?.includes(bot.reasoningEffort)) throw new Error("请同时将不兼容的推理强度设为 default");
      }
      if (a.skills) {
        const catalog = await skills(botId);
        patch.preferredSkills = a.skills.map(id => {
          const found=catalog.filter(s=>skillId(s)===id);
          if(found.length!==1)throw new Error("技能不存在或不唯一："+id);
          return found[0].path;
        });
      }
      if (a.sandbox) patch.sandbox = a.sandbox;
      if (a.reasoningEffort) patch.reasoningEffort = a.reasoningEffort === "default" ? "" : a.reasoningEffort;
      if (a.memory !== undefined) patch.sessionThreadsEnabled = a.memory;
      if (a.autoStart !== undefined) patch.autoStart = a.autoStart;
      if (a.allowedChatIds) patch.allowedChatIds = a.allowedChatIds;
      if (a.allowedUserIds) patch.allowedOpenIds = a.allowedUserIds;
      if(bot.quickPrivate && bot.requireAccessList && !((patch.allowedOpenIds??bot.allowedOpenIds)?.length || (patch.allowedChatIds??bot.allowedChatIds)?.length)
        && patch.sandbox==="workspace-write")throw new Error("请先完成首次身份验证或指定访问名单，再开放写入权限。");
      return patch;
  }
  async function savePatch(patch) {
    const saved=(await api("/api/bots","POST",patch)).bot;
    if (!saved || Object.entries(patch).some(([k,v])=>k!=="expectedUpdatedAt" && JSON.stringify(saved[k])!==JSON.stringify(v)))
      throw new Error("服务未确认全部设置，请重新读取；不要自动重试。");
    const row=await get(patch.id);
    return {saved:true,revision:row.bot.updatedAt,connection:project(row,false),note:row.service.configurationChanged?"已保存。重新连接后，机器人将使用新设置。":"设置已保存。"};
  }
  async function changeService(a, revision) {
    const row=await get(a.botId);idle(row.service);
    if (revision && revision!==row.bot.updatedAt) throw new Error("配置已变化，请重新读取后确认");
    if (a.action!=="stop" && row.bot.requireAccessList && !row.bot.allowedChatIds?.length && !row.bot.allowedOpenIds?.length) throw new Error("先设置允许的用户或会话");
    const {service}=await api("/api/bots/"+a.botId+"/service","POST",{action:a.action});
    return {botId:a.botId,state:service.state};
  }
  return async function call(name, a = {}, confirm = async () => { throw new Error("操作需要本地用户确认"); }) {
    validate(name, a);
    if (process.env.CODEX_CHAT_BRIDGE_CHILD === "1") throw new Error("机器人任务不能使用操作员管理工具");
    if (name === "bridge_panel_directory") return directory(a);
    if (name === "bridge_panel_read") {
      if(a.section==="remote") return privateSettings(await linkFor(a.botId));
      if(a.section==="desktopCheck") {
        if(!(await linkFor(a.botId)).enabled) throw new Error("请先开启电脑模式。");
        const check=await api("/runtime/desktop-check");
        return privateSettings(check.state==="ready" && check.account && check.listing ?
          {ready:true, listMs:Number(check.listMs)} : {ready:false, reason:txt(check.reason,120)});
      }
      if(a.section==="catalog") return privateSettings(await catalogFor(a));
      if(a.section==="sessions") return privateSettings(await indexFor(a.botId));
      const {bot}=await get(a.botId);
      return privateSettings({allowedChatIds:bot.allowedChatIds||[],allowedUserIds:bot.allowedOpenIds||[]});
    }
    if (name === "bridge_settings_prepare") {
      for(const [key,r] of reviews) if(r.until<=Date.now()) reviews.delete(key);
      if(reviews.size>=64) throw new Error("待确认设置过多，请稍后再试。");
      const {botId,revision,service,publish,remote,...changes}=a;
      const operation=service || publish || remote!==undefined;
      const patch=operation?null:await settingsPatch({botId,...changes},revision);
      let mapping,link;
      if(operation){const row=await get(botId);idle(row.service);if(row.bot.updatedAt!==revision)throw new Error("配置已变化，请重新打开机器人设置。");
        if(remote!==undefined){
          link=await linkFor(botId);
          if(remote && !link.eligible)throw new Error("请先完成首次私聊验证，并仅允许本人。");
          if(remote===link.enabled)throw new Error("状态已变化，请重新打开设置。");
        }
        if(publish){if(!row.bot.sessionThreadsEnabled)throw new Error("请先启用会话记忆。");
          mapping=(await indexFor(botId)).sessions.find(s=>s.sessionKey===publish && s.threadId);
          if(!mapping)throw new Error("未找到此机器人的原生会话。");}}
      const ticket=randomBytes(24).toString("base64url"),until=Date.now()+90000;
      reviews.set(ticket,{patch,botId,revision,service,mapping,until,remote,version:link?.version});
      if(link)return privateSettings({ticket,until,botId,remote,owner:link.owner});
      return privateSettings({ticket,until,botId,...(service?{service}:mapping?{publish:mapping.title||mapping.sessionKey}:{changes})});
    }
    if(name === "bridge_settings_apply") {
      const review=reviews.get(a.ticket); reviews.delete(a.ticket);
      if(!review || review.until<=Date.now()) throw new Error("确认已过期，请重新检查设置。");
      if(review.remote!==undefined)return privateSettings(await linkFor(review.botId,{
        enabled:review.remote,revision:review.revision,version:review.version
      }));
      if(review.mapping)return privateSettings(session(await api("/api/plugin/sessions/publish","POST",{botId:review.botId,revision:review.revision,
        sessionKey:review.mapping.sessionKey,expectedId:review.mapping.threadId})));
      return privateSettings(review.service?await changeService({botId:review.botId,action:review.service},review.revision):await savePatch(review.patch));
    }
    if (name === "bridge_remove_preview") return removal.preview(a);
    if (name === "bridge_remove_confirm") return removal.apply(a.ticket);
    if (name === "bridge_remove") return result(await removal.confirmed(a.botId,confirm));
    if (name === "bridge_pair_prepare") return panel.prepare(a);
    if (name === "bridge_pair_apply") return panel.apply(a.ticket);
    if (name === "bridge_status") {
      const caps = await info(), rows = await entries();
      return result({ origin:displayOrigin || origin, apiVersion: caps.apiVersion, bots: rows.length, online: rows.filter((r) => r.service.state === "running").length,
        explicitSkills: caps.apiVersion >= 1, perBotSandbox: caps.apiVersion >= 1, stagedBinding: caps.apiVersion >= 1,
        quickPrivateChat:caps.quickPrivateChat === true, recoverPrivateChat:caps.recoverPrivateChat === true,
        ...(caps.desktopMode===true ? {desktopMode:true,desktopEligible:caps.desktopEligible} : {}),
        removeBot:caps.removeBot===true, runtimeVersion:txt(caps.runtimeVersion,32) || null });
    }
    if (name === "bridge_connections") {
      await confirm(a.botId ? "读取机器人 " + a.botId + " 的设置和访问名单" : "列出本机机器人的名称、状态和配置概要");
      return result({ bots: a.botId ? [project(await get(a.botId), true)] : (await entries()).map((r) => project(r, false)) });
    }
    if (name === "bridge_catalog") {
      await confirm("读取机器人 " + a.botId + " 的模型、工作区权限和技能设置及可选目录");
      return result(await catalogFor(a));
    }
    if (name === "bridge_configure") {
      const {botId,...changes}=a, patch=await settingsPatch(a);
      await confirm("保存机器人 "+botId+" 的以下变更（不重启）：\n"+JSON.stringify(changes));
      return result(await savePatch(patch));
    }
    if (name === "bridge_service") {
      const row=await get(a.botId); idle(row.service);
      await confirm("对机器人 "+a.botId+" 执行 "+a.action);
      return result(await changeService(a,row.bot.updatedAt));
    }
    if (name === "bridge_sessions" || name === "bridge_compress") {
      const key = new URLSearchParams({ botId: a.botId, ...(a.sessionKey ? { sessionKey: a.sessionKey } : {}) });
      await confirm((name === "bridge_compress" ? "压缩上下文并轮换线程" : a.includeHistory ? "读取最近 10 轮对话正文" : "读取会话索引和原生线程编号") + "：" + a.botId + (a.sessionKey ? " / " + a.sessionKey : ""));
      if (name === "bridge_compress") {
        idle((await get(a.botId)).service);
        const s = (await api("/api/session/compress", "POST", { botId: a.botId, sessionKey: a.sessionKey })).session;
        return result(session(s));
      }
      if (a.sessionKey) {
        const s = (await api("/api/session?" + key)).session;
        if (!s) throw new Error("未找到此机器人的会话");
        return result({ ...session(s), ...(a.includeHistory ? { history: (s.history || []).slice(-10).map((h) => ({
          time: txt(h.createdAt), status: txt(h.status), request: txt(h.userPrompt, 1200), reply: txt(h.responseText || h.responseSummary, 1600) })) } : {}) });
      }
      return result(await indexFor(a.botId));
    }
    if (name === "bridge_binding") {
      for (const [id, expiry] of bindings) if (expiry <= Date.now()) bindings.delete(id);
      let s;
      if (a.action === "create") {
        if ((await info()).apiVersion < 1) upgrade();
        const platform = { feishu:"飞书", wecom:"企业微信", weixin:"微信", dingtalk:"钉钉" }[a.platform];
        await confirm("允许为" + platform + "生成绑定二维码吗？" + (a.name ? " 机器人名称：" + a.name + "。" : "") + "扫码后仍保持离线，不会自动开放权限。");
        s = await createQR(a);
        bindings.set(s.id, s.expiresAt);
      } else {
        if (!bindings.has(a.bindingId) || a.action === "cancel") await confirm("对绑定 " + a.bindingId + " 执行 " + a.action);
        s = await readQR(a.bindingId, a.action);
      }
      const waiting = ["starting", "waiting", "scanned", "binding"].includes(s.state);
      if (!waiting) bindings.delete(s.id);
      return qrResult(s);
    }
    throw new Error("未知工具");
  };
}
