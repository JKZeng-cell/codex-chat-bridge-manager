(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const el = (tag, text, cls) => { const node = document.createElement(tag); if (text != null) node.textContent = text; if (cls) node.className = cls; return node; };
  const icon = (name, cls = "") => {
    const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), use = document.createElementNS(ns, "use");
    svg.setAttribute("class", ("icon " + cls).trim()); svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#i-" + name); svg.append(use); return svg;
  };
  const platforms = { feishu: "飞书", wecom: "企业微信", weixin: "微信", dingtalk: "钉钉" };
  const mark = (platform) => { const n = el("span", null, "platform-mark"); n.dataset.platform = platform; n.setAttribute("aria-hidden", "true"); return n; };
  const states = { running: "在线", starting: "连接中", stopped: "离线", error: "连接异常", stopping: "正在断开" };
  const statusLabel = b => b.needsFirstChat && b.state !== "error" ? "待验证" : states[b.state] || b.state;
  let protocol = false, draftSupported = false, origin = "*", nextId = 0;
  const pending = new Map();
  function request(method, params, timeout = 120000) {
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("客户端未响应；请刷新状态后再决定是否重试。")); }, timeout);
      pending.set(id, (reply) => { clearTimeout(timer); pending.delete(id);
        if (reply.error) reject(new Error(reply.error.message || "客户端拒绝了请求")); else resolve(reply.result); });
      parent.postMessage({ jsonrpc: "2.0", id, method, params }, origin);
    });
  }
  function notifyHost(method, params = {}) { parent.postMessage({ jsonrpc: "2.0", method, params }, origin); }
  const styleTypes = {
    "--font-sans": "font-family", "--font-mono": "font-family", "--border-radius-md": "border-radius", "--border-radius-lg": "border-radius",
    ...Object.fromEntries(["background-primary", "background-secondary", "background-tertiary", "background-inverse", "text-inverse", "text-primary", "text-secondary",
      "text-tertiary", "text-success", "text-danger", "border-secondary", "border-tertiary", "ring-primary"].map(k => ["--color-" + k, "color"]))
  };
  function theme(ctx) {
    if (!ctx) return;
    const root = document.documentElement;
    if (["dark", "light"].includes(ctx.theme) && root.dataset.theme !== ctx.theme) {
      root.dataset.theme = ctx.theme;
      for (const key of Object.keys(styleTypes)) if (key.startsWith("--color-")) root.style.removeProperty(key);
    }
    for (const [key, value] of Object.entries(ctx.styles?.variables || {})) {
      if (!Object.hasOwn(styleTypes, key)) continue;
      if (value == null || value === "") root.style.removeProperty(key);
      else if (typeof value === "string" && value.length <= 360 && CSS.supports(styleTypes[key], value)) root.style.setProperty(key, value);
    }
  }
  window.addEventListener("message", (e) => {
    if (e.source !== parent || parent === window || (origin !== "*" && e.origin !== origin) || e.data?.jsonrpc !== "2.0") return;
    const m = e.data;
    if (!m.method && pending.has(m.id)) {
      if (!protocol && m.result?.hostInfo && e.origin && e.origin !== "null") origin = e.origin;
      pending.get(m.id)(m); return;
    }
    if (m.method === "ui/notifications/host-context-changed") theme(m.params);
    if (m.method === "ui/resource-teardown") {
      clearTimeout(pollTimer); bindGeneration++;
      clearDirectory(); closeDetails(false);
      parent.postMessage({ jsonrpc: "2.0", id: m.id, result: {} }, origin);
    }
  });
  window.addEventListener("openai:set_globals", (e) => { if (!protocol) theme(e.detail?.globals); });
  async function call(name, args = {}) {
    const reply = protocol ? await request("tools/call", { name, arguments: args }) : await window.openai.callTool(name, args);
    const text = reply?.content?.find((c) => c.type === "text")?.text;
    if (reply?.isError) throw Object.assign(new Error(text || "操作未完成"), {consent:(reply._meta ?? reply.meta)?.["chat-bridge/consent"]});
    const data = reply?.structuredContent ?? (text ? JSON.parse(text) : reply);
    return { data, settings:(reply?._meta ?? reply?.meta)?.["chat-bridge/settings"], removal:(reply?._meta ?? reply?.meta)?.["chat-bridge/removal"], directory:(reply?._meta ?? reply?.meta)?.["chat-bridge/directory"], privatePair: (reply?._meta ?? reply?.meta)?.["chat-bridge/pairing"],
      image: reply?.content?.find((c) => c.type === "image" && c.mimeType === "image/png")?.data };
  }
  async function pair(args) {
    let intent;
    try { intent = await call("bridge_pair_prepare", args); }
    catch (e) { if (!e.consent && /unknown tool|tool not found|tool.*unavailable|未知工具/i.test(e.message)) e.unsupported = true; throw e; }
    if (!intent.privatePair?.ticket) throw Object.assign(new Error("此客户端不支持侧栏快捷绑定，未提交操作。请更新 Codex，或在对话中使用桥接插件。"), { unsupported: true });
    return call("bridge_pair_apply", {ticket:intent.privatePair.ticket});
  }
  const info = (s, error = false) => { const n = $("notice"); n.hidden = !s; n.dataset.error = String(error); n.textContent = s; };
  const denied = e => ["cancelled","declined"].includes(e.consent) ||
    (!e.consent && /^(?:此次操作未获允许|确认已取消|未获得本地用户确认)/.test(e.message));
  function feedbackRoot(b) {
    return b.dataset.directoryRead ? $("list").querySelector(".empty > div") :
      b.closest(".skill-search,.disclosure,.form-actions,.row");
  }
  function actionFeedback(b, message) {
    const root=feedbackRoot(b);
    if (!root) { if(b.isConnected && message) info(message,true); return; }
    if (!root.isConnected) return;
    root.querySelector(":scope > .action-feedback")?.remove();
    if (message) { const note=el("p",message,"action-feedback"); note.setAttribute("role","status"); root.append(note); }
  }
  async function task(button, fn) {
    if (button.disabled) return; button.disabled = true; button.setAttribute("aria-busy", "true");
    try { info(""); actionFeedback(button,""); $("bind-error").hidden = true; $("bind-help").hidden = true; await fn(); } catch (e) {
      const msg = e.message || "操作未完成";
      if ($("binding").open) {
        $("bind-error").textContent = denied(e) ? "已取消本次操作。" : msg;
        $("bind-error").dataset.kind = denied(e) ? "neutral" : "error"; $("bind-error").hidden = false;
        $("bind-help").hidden = !(e.unsupported && draftSupported && button.dataset.bindCreate === "true");
      }
      else if (!denied(e) || button.dataset.editSettings) actionFeedback(button, denied(e) ? "已取消，未更改设置。" : e.consent==="unavailable" ? (button.dataset.notApplied || "此项需要客户端确认，暂不可用。") : msg);
    }
    finally { button.removeAttribute("aria-busy"); button.disabled = false; }
  }
  function button(label, fn, cls = "") {
    const b = el("button", label, cls); b.type = "button"; b.addEventListener("click", () => { void task(b, fn); }); return b;
  }
  function iconButton(label, glyph, fn) {
    const b = button(null, fn, "icon-button"); b.title = label; b.setAttribute("aria-label", label); b.append(icon(glyph)); return b;
  }
  const field = (label, input, hint) => {
    const l = el("label", label, "field"); l.append(input); if (hint) l.append(el("small", hint)); return l;
  };
  const option = (value, label) => { const n = el("option", label); n.value = value; return n; };
  const check = (title, yes) => { const input = el("input"); input.type = "checkbox"; input.checked = yes;
    const wrap = el("label", null, "check"); wrap.append(input, document.createTextNode(title)); return [input, wrap]; };
  const tag = (text, state) => { const n = el("span", text, "status"); n.dataset.state = state; return n; };
  let bots = null, selected = "", generation = 0, online = false, aggregate, startup;
  let directoryEpoch=0, directoryOpening=false, viewTicket="", directoryTimer;
  let removeEpoch=0, removeTicket="", removeId="", removing=false, removeTimer, removeOpener;
  let requestBack = () => closeDetails();
  const validTicket = value => typeof value === "string" && /^[A-Za-z0-9_-]{32}$/.test(value);
  const forget = ticket => { if (validTicket(ticket)) void call("bridge_panel_directory",{action:"close",ticket}).catch(()=>{}); };
  function clearDirectory() {
    if($("settings-review").open) $("settings-review").close("cancel");
    closeRemoval(false);
    directoryEpoch++; clearTimeout(directoryTimer);
    forget(viewTicket); viewTicket=""; directoryOpening=false; bots=null;
    if(selected) closeDetails(false);
  }
  function lockDirectory(focus=false) {
    clearDirectory(); renderList();
    if (focus) ($("list").querySelector("[data-directory-read]") || $("list-title")).focus();
  }
  function expireDirectory(expiresAt) {
    clearTimeout(directoryTimer);
    directoryTimer=setTimeout(()=>lockDirectory(),Math.max(0,expiresAt-Date.now()));
  }
  async function askDirectory() {
    if(directoryOpening || !online || bots!==null) return;
    const seq=directoryEpoch;
    directoryOpening=true; renderList(); $("directory-cancel")?.focus();
    try {
      // The inline Show button describes the two switches and is the user's
      // read gesture. Neither page load nor refresh of a hidden list calls this.
      const {directory:d}=await call("bridge_panel_directory",{action:"prepare",preferences:true});
      if (seq!==directoryEpoch) { forget(d?.ticket); return; }
      if (!validTicket(d?.ticket) || !Number.isFinite(d.expiresAt) || d.expiresAt<=Date.now())
        throw new Error("客户端未能载入连接列表，请重新打开插件。");
      await readDirectory("show",d.ticket,seq);
      if(seq!==directoryEpoch)return;
      directoryOpening=false; renderList(); focusRow(bots?.[0]?.id);
    } catch(e) {
      if (seq!==directoryEpoch) return;
      lockDirectory(true); throw e;
    }
  }
  async function readDirectory(action,ticket,seq) {
    const {directory:d}=await call("bridge_panel_directory",{action,ticket});
    if(seq!==directoryEpoch){forget(d?.ticket);return;}
    if(!Array.isArray(d?.bots) || !validTicket(d.ticket) || !Number.isFinite(d.expiresAt) || d.expiresAt<=Date.now()) {
      forget(d?.ticket); throw new Error("列表未能载入，请刷新后再试。");
    }
    viewTicket=d.ticket; expireDirectory(d.expiresAt); bots=d.bots;
  }
  async function loadBots() {
    const seq=directoryEpoch, ticket=viewTicket;
    if(!validTicket(ticket))return;
    viewTicket="";
    try { await readDirectory("refresh",ticket,seq); if(seq===directoryEpoch)renderList(); }
    catch(e){ if(seq!==directoryEpoch)return; lockDirectory(); throw e; }
  }
  $("hide-directory").onclick=()=>{info("");lockDirectory(true);};
  window.addEventListener("pagehide",()=>{clearDirectory();closeDetails(false);});
  function drawHealth() {
    $("health").dataset.state = online ? "ready" : startup ? "starting" : "offline";
    $("health").textContent = online ? "服务在线" : startup ? "正在启动" : "服务未就绪";
    $("health").title = aggregate?.runtimeVersion ? "机器人后台 "+aggregate.runtimeVersion : "";
    $("runtime-version").textContent = aggregate?.runtimeVersion ? " · 后台 "+aggregate.runtimeVersion : "";
    $("add").disabled = !online; if (!$("refresh").hasAttribute("aria-busy")) $("refresh").disabled = Boolean(startup);
    $("counts").textContent = aggregate ? (aggregate.bots ? aggregate.online + " / " + aggregate.bots + " 在线" : "0 个连接") : "";
  }
  async function health() {
    try { aggregate = (await call("bridge_status")).data; online = true; }
    catch (e) { online = false; aggregate = null; clearDirectory(); closeDetails(false); throw e; }
    finally { drawHealth(); }
  }
  function startPanel() {
    if (startup) return startup;
    // bridge_status wakes (or reuses) the private worker and reads anonymous counts in one call.
    startup = Promise.resolve().then(health).finally(() => { startup = null; drawHealth(); renderList(); });
    drawHealth(); renderList(); return startup;
  }
  const settingNames={memory:"会话记忆",autoStart:"自动连接",model:"模型",sandbox:"工作区权限",reasoningEffort:"推理强度",skills:"分配技能",allowedUserIds:"允许的用户",allowedChatIds:"允许的会话"};
  const serviceNames={start:"连接",stop:"断开",restart:"重新连接"};
  $("review-cancel").onclick=()=>$("settings-review").close("cancel");
  $("review-apply").onclick=()=>$("settings-review").close("apply");
  const settingValue=value=>Array.isArray(value)?value.join("、")||"无":value===true?"开":value===false?"关":({"read-only":"只读","workspace-write":"工作区可写",default:"默认"}[value]||value);
  async function reviewed(id, changes) {
    const b=bots?.find(x=>x.id===id), epoch=directoryEpoch, seq=generation;
    if(!b?.revision)throw new Error("设置版本尚未载入，请刷新连接列表。");
    const {settings:r}=await call("bridge_settings_prepare",{botId:id,revision:b.revision,...changes});
    if(epoch!==directoryEpoch || seq!==generation)return;
    if(!r || r.botId!==id || !validTicket(r.ticket) || !(r.until>Date.now()))throw new Error("未取得有效的更改预览，原设置保持不变。");
    const dlg=$("settings-review"), yes=$("review-apply");
    $("review-target").textContent=b.name; $("review-title").textContent=r.publish?"加入 Codex 会话列表":r.service?"确认连接操作":"确认设置更改";
    $("review-changes").replaceChildren(...(r.publish?[el("li",r.publish),el("li","保留选定会话的历史，不重新执行任务。")]:r.service?[el("li",serviceNames[r.service])]:
      Object.entries(r.changes || {}).map(([k,v])=>el("li",settingNames[k]+"："+settingValue(v)))));
    yes.textContent=r.publish?"确认加入":r.service?"确认"+serviceNames[r.service]:"确认保存";
    if (typeof r.remote === "boolean") {
      $("review-title").textContent = r.remote ? "开启电脑模式？" : "关闭电脑模式？";
      const scope = r.remote ? [
        "仅授权私聊用户 " + r.owner + "。请确认这是你本人。",
        "此用户可查看当前账号在本机的全部会话正文、切换项目并执行任务。",
        "使用本机 Codex 的权限和技能，不再受此机器人的只读设置限制。群聊不开放。"
      ] : ["停止访问电脑会话，恢复机器人独立设置。保留 Codex 会话和原有绑定。"];
      $("review-changes").replaceChildren(...scope.map(text=>el("li",text)));
      yes.textContent = r.remote ? "确认开启" : "确认关闭";
    }
    dlg.returnValue="cancel";
    const answer=new Promise(resolve=>dlg.addEventListener("close",()=>resolve(dlg.returnValue==="apply"),{once:true}));
    dlg.showModal();
    const timer=setTimeout(()=>{if(dlg.open)dlg.close("expired");},Math.max(0,r.until-Date.now()));
    const accepted=await answer;clearTimeout(timer);
    if(epoch!==directoryEpoch || seq!==generation)return;
    if(!accepted){if(dlg.returnValue==="expired")throw new Error("确认已过期，未提交。");return;}
    return (await call("bridge_settings_apply",{ticket:r.ticket})).settings;
  }
  async function service(id, action) {
    const data = await reviewed(id,{service:action}); if(!data)return;
    const b = bots?.find((x) => x.id === id);
    if (b) { b.state = data.state; if (action !== "stop") b.pendingReload = false; }
    if (selected === id) setDetailStatus(data.state);
    await health(); renderList(); info("连接状态已更新。");
  }
  const dropOffer=t=>{ if(validTicket(t)) void call("bridge_remove_preview",{dismiss:t}).catch(()=>{}); };
  function closeRemoval(focus=true) {
    removeEpoch++; clearTimeout(removeTimer); dropOffer(removeTicket); removeTicket=""; removeId="";
    removing=false; $("remove-apply").disabled=true; $("remove-cancel").disabled=false;
    if ($("remove-dialog").open) $("remove-dialog").close();
    $("remove-target").textContent=""; $("remove-feedback").textContent="";
    if (focus && removeOpener?.isConnected) removeOpener.focus();
    removeOpener=null;
  }
  async function askRemoval(b,opener) {
    if (b.busy || removing || $("remove-dialog").open) return;
    closeRemoval(false); const seq=removeEpoch;
    removeId=b.id; removeOpener=opener; $("remove-target").textContent=(platforms[b.platform] || "机器人")+" · "+b.name;
    const feedback=$("remove-feedback"); feedback.textContent="正在核对连接…"; feedback.dataset.error="false";
    $("remove-dialog").showModal(); $("remove-cancel").focus();
    try {
      const {removal:r}=await call("bridge_remove_preview",{botId:b.id});
      if(seq!==removeEpoch){dropOffer(r?.ticket);return;}
      if (r?.botId!==b.id || !validTicket(r.ticket) || !Number.isFinite(r.expiresAt) || r.expiresAt<=Date.now()) {
        dropOffer(r?.ticket); throw new Error("未能核对连接，没有执行移除。");
      }
      removeTicket=r.ticket; $("remove-target").textContent=(platforms[r.platform] || "机器人")+" · "+r.name;
      feedback.textContent=""; $("remove-apply").disabled=false;
      removeTimer=setTimeout(()=>{dropOffer(removeTicket);removeTicket="";$("remove-apply").disabled=true;feedback.textContent="确认已过期，请取消后重新选择。";},r.expiresAt-Date.now());
    } catch(e) {
      if(seq!==removeEpoch)return;
      if(denied(e)){closeRemoval();return;}
      feedback.textContent=e.message;feedback.dataset.error="true";
    }
  }
  $("remove-cancel").onclick=()=>{if(!removing)closeRemoval();};
  $("remove-dialog").addEventListener("cancel",e=>{e.preventDefault();if(!removing) closeRemoval();});
  $("remove-apply").onclick=async()=>{
    if(removing || !validTicket(removeTicket)) return;
    const id=removeId, ticket=removeTicket, seq=removeEpoch;
    removeTicket=""; clearTimeout(removeTimer); removing=true;
    $("remove-cancel").disabled=true; $("remove-apply").disabled=true; $("remove-feedback").textContent="正在移除…";
    try {
      const {removal:r}=await call("bridge_remove_confirm",{ticket});
      if(seq!==removeEpoch) return;
      if(r?.removed!==true || r.botId!==id) throw new Error("后台未确认结果，请关闭后刷新列表核对。");
      closeRemoval(false);
      if(bots) bots=bots.filter(b=>b.id!==id);
      if(selected===id)closeDetails(false);
      renderList(); $("list-title").focus();
      try { await health(); renderList(); info("已移除本机绑定，原有会话已保留。"); }
      catch {info("已移除本机绑定。后台状态暂时无法刷新。");}
    } catch(e) {
      if(seq!==removeEpoch)return;
      if(denied(e)){closeRemoval();return;}
      removing=false; $("remove-cancel").disabled=false; $("remove-cancel").focus();
      $("remove-feedback").textContent=e.message;
      $("remove-feedback").dataset.error="true";
    }
  };
  function removalButton(b,compact) {
    const go=()=>askRemoval(b,btn);
    const btn=compact?iconButton("移除 "+b.name,"remove",go):button("移除机器人",go,"soft remove-settings");
    if(compact)btn.classList.add("remove-bot");else btn.prepend(icon("remove"));
    btn.disabled=b.busy || !aggregate?.removeBot;
    if(btn.disabled)btn.title=b.busy?"任务完成后可移除":"更新机器人后台后可移除";
    return btn;
  }
  function renderList() {
    const list = $("list"); list.replaceChildren(); list.classList.remove("long-list");
    $("hide-directory").hidden = !online || bots === null;
    const searchable = online && bots?.length >= 4;
    $("search-wrap").hidden = !searchable;
    if (!searchable) $("search").value = "";
    if (!bots || !bots.length || !online) {
      const first = online && (bots?.length === 0 || (!bots && aggregate?.bots === 0));
      const empty = el("div", null, "empty"), badge = el("span", null, "avatar"), copy = el("div");
      badge.append(icon(!online ? "alert" : first ? "plug" : "lock"));
      copy.append(el("h3", !online ? (startup ? "正在启动插件服务" : "插件服务未就绪") : first ? "连接第一个机器人" : "查看已绑定的机器人"),
        el("p", !online ? (startup ? "服务就绪后即可选择平台。" : "不需要打开桌面工作台。") : first ? "选择平台扫码，绑定后直接私聊，不用填写用户 ID。" : directoryOpening ? "正在读取本机连接…" : "在此面板查看名称、平台、状态和运行偏好。不会读取访问名单或聊天记录。", "muted"));
      if (!online && !startup) copy.append(button("重试启动", startPanel));
      if (online && !first) {
        if(directoryOpening) {
          const cancel=button("取消",()=>lockDirectory(true)); cancel.id="directory-cancel"; copy.append(cancel);
        } else {
          const show=button("显示连接",askDirectory); show.dataset.directoryRead="true"; copy.append(show);
        }
      }
      empty.append(badge, copy); list.append(empty);
      if (first) {
        const quick = el("div", null, "quick-platforms");
        for (const [key, text] of Object.entries(platforms)) {
          const b = button(text, () => { showBind(true, key, b); if (!binding && !creating) return createPair(key); });
          b.dataset.bindCreate = "true"; b.title = "生成" + text + "绑定二维码"; b.prepend(mark(key)); quick.append(b);
        }
        list.append(quick);
      }
      return;
    }
    const query = $("search").value.trim().toLowerCase();
    for (const b of bots.filter(x => [x.name, platforms[x.platform], x.platform].some(s => s?.toLowerCase().includes(query)))) {
      const row = el("article", null, "row"), who = el("span", null, "identity");
      const summary = (platforms[b.platform] || "其他平台") + " · " + (b.needsFirstChat ? "尚未验证私聊身份" : b.busy ? "正在处理任务" : "查看连接设置");
      who.append(el("strong", b.name), el("small", summary));
      const active = ["running", "starting"].includes(b.state);
      const power = iconButton((active ? "断开 " : "连接 ") + b.name, active ? "unplug" : "plug", async () => {
        await service(b.id, active ? "stop" : "start"); focusRow(b.id, ".icon-button");
      });
      power.disabled = Boolean(b.busy) || b.state === "stopping";
      power.dataset.notApplied="客户端未能确认，连接状态未更改。";
      if (b.busy) power.title = "任务进行中，请稍后操作";
      const avatar = el("span", null, "avatar"); avatar.append(mark(b.platform));
      const open = button(null, () => openDetails(b.id), "row-main"); row.dataset.id = b.id;
      open.title = b.name + " · " + summary;
      open.setAttribute("aria-label", "管理 " + b.name + "，" + statusLabel(b));
      open.append(avatar, who, tag(statusLabel(b), b.needsFirstChat ? "starting" : b.state), icon("next", "caret"));
      const controls=el("div",null,"row-actions");
      controls.append(b.needsFirstChat ? button("继续验证", () => continuePair(b)) : power,removalButton(b,true));
      row.append(open,controls); list.append(row);
    }
    list.classList.toggle("long-list", list.childElementCount > 7);
    if (!list.childElementCount) list.append(el("p", "没有匹配的机器人，试试其他名称或平台。", "loading muted"));
  }
  function focusRow(id, selector = ".row-main") {
    if ($("overview").hidden) return;
    const row = [...$("list").children].find(x => x.dataset.id === id);
    (row?.querySelector(selector) || $("list-title")).focus();
  }
  function closeDetails(restoreFocus = true) {
    const previous = selected; selected = ""; generation++; $("detail").hidden = true;
    $("close-detail").disabled=false;
    for(const key of ["detail-title","detail-platform","detail-status","detail-mark"]) $(key).replaceChildren();
    $("detail-content").replaceChildren(); $("overview").hidden = false; $("refresh").hidden = false;
    requestBack = () => closeDetails(); renderList();
    if (restoreFocus && previous) focusRow(previous);
  }
  function setDetailStatus(state) {
    $("detail-status").dataset.state = state; $("detail-status").textContent = states[state] || state;
  }
  function group(title, children) {
    const section = el("section", null, "settings-group"), box = el("div", null, "settings-box");
    box.append(...children); section.append(el("h2", title), box); return section;
  }
  function preference(label, description, value) {
    const wrap = el("label", null, "preference"), text = el("span", label, "field"), input = el("input");
    input.type = "checkbox"; input.checked = value; input.className = "switch"; input.setAttribute("role", "switch");
    input.setAttribute("aria-label", label); text.append(el("small", description)); wrap.append(text, input); return [input, wrap];
  }
  function disclosure(title, glyph, id, load) {
    const wrap = el("div", null, "disclosure"), body = el("div", null, "disclosure-body");
    body.id = id; body.hidden = true; let loaded = false;
    const trigger = button(title, async () => {
      if (body.hidden && !loaded) { await load(body); if (!wrap.isConnected) return; loaded = true; }
      body.hidden = !body.hidden; trigger.setAttribute("aria-expanded", String(!body.hidden));
    }, "disclosure-trigger");
    trigger.prepend(icon(glyph)); trigger.append(icon("next", "caret")); trigger.setAttribute("aria-controls", id);
    trigger.setAttribute("aria-expanded", "false"); wrap.append(trigger, body); return wrap;
  }
  function openDetails(id) {
    const b=bots?.find(row=>row.id===id);
    if(!b || !online) return;
    const seq=++generation; selected=id;
    $("overview").hidden = true; $("refresh").hidden = true; $("detail").hidden = false; $("detail-title").textContent = b.name;
    $("detail-platform").textContent = platforms[b.platform] || b.platform; $("detail-mark").replaceChildren(mark(b.platform)); setDetailStatus(b.state);
    if (b.needsFirstChat) { $("detail-status").textContent = "待验证"; $("detail-status").dataset.state = "starting"; }
    const body = $("detail-content"), form = el("div", null, "form"); body.replaceChildren(form);
    const prefs=b.preferences, hasPrefs=typeof prefs?.memory==="boolean" && typeof prefs?.autoStart==="boolean";
    const [memory, memLabel]=preference("会话记忆","按话题续聊，新话题进入 Codex 会话列表。关闭后仅临时对话。",prefs?.memory);
    const [auto, autoLabel]=preference("自动连接","插件就绪后连接此机器人。",prefs?.autoStart);
    let collect=()=>({}), collectAccess=()=>({});
    const access=disclosure("查看或编辑访问名单","lock","access-controls",async box=>{
      const {settings:entry}=await call("bridge_panel_read",{botId:id,section:"access"}); if(seq!==generation)return;
      if(!Array.isArray(entry?.allowedUserIds) || !Array.isArray(entry.allowedChatIds)) throw new Error("访问名单未能载入，原设置保持不变。");
      const fields=el("div",null,"pair access-fields"), users=el("textarea"), chats=el("textarea");
      users.value=entry.allowedUserIds.join("\n"); chats.value=entry.allowedChatIds.join("\n");
      users.placeholder="每行一个用户 ID"; chats.placeholder="每行一个会话 ID";
      fields.append(field("允许的用户",users),field("允许的会话",chats)); box.append(fields);
      collectAccess=()=>{
        const patch={};
        for(const [key,input] of [["allowedUserIds",users],["allowedChatIds",chats]]) {
          const val=[...new Set(input.value.trim().split(/[\s,，]+/).filter(Boolean))];
          if(JSON.stringify(val)!==JSON.stringify(entry[key]))patch[key]=val;
        }
        return patch;
      };
    });
    const advanced = disclosure("模型、权限与技能", "tune", "model-controls", async (box) => {
      const { settings: catalog } = await call("bridge_panel_read", { botId: id,section:"catalog" }); if (seq !== generation) return;
      if(!catalog?.current) throw new Error("未能读取当前模型设置，请重新打开插件。");
      collect = modelControls(box, {id,...catalog.current}, catalog);
    });
    const remote = disclosure("电脑模式", "terminal", "desktop-controls", async box => {
      const {settings:link}=await call("bridge_panel_read",{botId:id,section:"remote"});
      if(seq!==generation)return;
      function render(state) {
        const line=el("div",null,"desktop-mode");
        const content=el("div");
        content.append(el("strong",state.enabled?"已开启 · 本人私聊 "+state.owner:"远程使用本机 Codex"));
        content.append(el("p",!state.eligible?"请先完成快捷绑定和私聊验证，开启会话记忆，只保留一位允许用户且不指定群聊。":
          state.enabled?"私聊可访问本机账号的会话和项目，按本机 Codex 权限执行。":
          "让本人私聊访问电脑上的全部会话、项目和技能。仅授权给自己。","hint"));
        line.append(content);
        if(state.eligible) {
          const change=button(state.enabled?"关闭电脑模式":"开启电脑模式",async()=>{
            if(dirty())throw new Error("请先保存或放弃其他更改，再设置电脑模式。");
            const result=await reviewed(id,{remote:!state.enabled});
            if(seq!==generation || !result)return;
            if(result.enabled===state.enabled)throw new Error("状态未改变，请重新打开设置。");
            render(result);
            info(result.enabled?"已开启。私聊发送 /sessions 选择电脑上的会话。":"已关闭，已恢复机器人独立设置。");
          },state.enabled?"soft":"primary");
          change.dataset.editSettings="true";
          line.append(change);
        }
        box.replaceChildren(line);
        if(state.eligible)box.append(el("p","保存其他机器人设置会使授权失效，届时需重新开启。","hint"));
        if(state.enabled) {
          const guide=el("div",null,"desktop-guide");
          for(const [command,desc] of [["/sessions","查看会话"],["/active","查询进行中的会话"],["/use 1 问题","选中并续聊"],["/history","查看正文"],["/new 问题","新建会话"],["/project 1 问题","在项目中新建"],["/help","全部指令"]]){
            const entry=el("span");entry.append(el("code",command),desc);guide.append(entry);
          }
          const diagnostic=el("div",null,"desktop-diagnostic");
          const result=el("span","只检查本机登录和索引，不读取聊天正文。","hint");
          result.setAttribute("role","status");
          const check=button("检查会话连接",async()=>{
            result.textContent="正在检查本机 Codex…";
            try {
              const {settings:data}=await call("bridge_panel_read",{botId:id,section:"desktopCheck"});
              if(seq!==generation || !result.isConnected)return;
              result.textContent=data?.ready ? "已识别账号，索引查询正常（"+data.listMs+" ms）。" :
                data?.reason || "暂时无法查询，请检查本机 Codex。";
            } catch(error) { result.textContent="未完成检查。"; throw error; }
          },"soft");
          check.prepend(icon("refresh"));diagnostic.append(check,result);
          box.append(guide,diagnostic);
        }
      }
      render(link);
    });
    const sessions = disclosure("最近会话", "chat", "recent-sessions", async (box) => {
      const { settings: index } = await call("bridge_panel_read", { botId: id,section:"sessions" }); if (seq !== generation) return;
      const links = el("div", null, "session-list"); links.append(el("p", index.total ? "共 " + index.total + " 个会话" : "尚无会话，连接后请在聊天平台发送任务。", "hint"));
      for (const s of index.sessions) {
        const r = el("p", (s.title || s.sessionKey) + " · " + s.turns + " 轮 ");
        if (/^codex:\/\/threads\/[0-9a-f-]{36}$/i.test(s.openInCodex || "")) {
          const a = el("button", "打开会话", "soft"); a.type = "button";
          a.onclick = () => { void task(a, async () => {
            if (protocol) { const v = await request("ui/open-link", { url: s.openInCodex }); if (v?.isError) throw new Error("客户端不支持打开此线程：" + s.resume); }
            else if (window.openai?.openExternal) window.openai.openExternal({ href: s.openInCodex });
            else info("在本机终端续接：" + s.resume);
          }); }; r.append(a);
          if(!s.nativePrepared && b.preferences?.memory) {
            const add=button("加入 Codex 列表",async()=>{
              const joined=await reviewed(id,{publish:s.sessionKey});if(!joined || seq!==generation)return;
              if(!joined.nativePrepared || joined.sessionKey!==s.sessionKey || !/^codex:\/\/threads\/[0-9a-f-]{36}$/i.test(joined.openInCodex||""))
                throw new Error("未能核对加入结果。请重新打开最近会话。");
              Object.assign(s,joined);add.remove();info("此会话已加入 Codex 列表，未执行新任务。");
            },"soft");r.append(add);
          }
        }
        links.append(r);
      }
      box.append(links);
    });
    function draft() {
      const patch={...collect(),...collectAccess()};
      if (hasPrefs && memory.checked !== prefs.memory) patch.memory=memory.checked;
      if (hasPrefs && auto.checked !== prefs.autoStart) patch.autoStart=auto.checked;
      return patch;
    }
    const actions = el("div", null, "form-actions"), leave = el("div", null, "leave-prompt");
    const dirtyStatus=el("small","有未保存的更改","hint draft-state");
    const save = button("保存设置", async () => {
      const patch = draft();
      if (patch.allowedUserIds?.length === 0 || patch.allowedChatIds?.length === 0) {
        throw new Error("不能通过清空名单来放开访问权限。");
      }
      if (!Object.keys(patch).length) { info("没有待保存的设置。"); return; }
      const groups = form.querySelectorAll(".settings-group");
      leave.hidden = true; groups.forEach(g => { g.inert = true; }); $("close-detail").disabled = true;
      try {
        const saved = await reviewed(id,patch);
        if(!saved)return;
        if (seq !== generation) return;
        if(saved?.saved!==true || saved.connection?.id!==id)throw new Error("未能核对保存结果，请刷新连接状态。");
        if (bots) bots=bots.map(x=>x.id!==id ? x : {...x,revision:saved.revision,state:saved.connection.state,busy:saved.connection.busy,
          needsFirstChat:saved.connection.needsFirstChat,preferences:{memory:saved.connection.memory,autoStart:saved.connection.autoStart}});
        closeDetails(); info(saved.note || "设置已保存。");
      } finally {
        groups.forEach(g => { g.inert = false; }); if(seq===generation)$("close-detail").disabled = false;
      }
    }, "primary");
    const restart = button("重新连接", () => service(id, "restart"), "soft"); restart.prepend(icon("refresh"));
    save.dataset.editSettings="true"; save.dataset.notApplied="客户端未能确认，设置未保存。";
    restart.dataset.notApplied="客户端未能确认，机器人未重启。";
    const remove=removalButton(b,false);
    const dirty = () => Object.keys(draft()).length > 0;
    const sync = () => {
      const changed = dirty(); save.disabled = !changed || save.hasAttribute("aria-busy");
      dirtyStatus.hidden=!changed;
      restart.disabled = Boolean(b.busy || changed); restart.title = b.busy ? "任务进行中" : changed ? "请先保存更改" : "重新连接";
      remove.disabled=Boolean(b.busy || changed || !aggregate?.removeBot);
      if (!changed) leave.hidden = true;
    };
    const keep = button("继续编辑", () => { leave.hidden = true; $("close-detail").focus(); });
    leave.hidden = true; leave.setAttribute("role", "group"); leave.setAttribute("aria-label", "未保存的更改");
    leave.append(el("p", "更改尚未保存，离开前要放弃吗？"), keep, button("放弃更改", () => closeDetails(), "soft"));
    requestBack = () => { if (!dirty()) closeDetails(); else { leave.hidden = false; keep.focus(); } };
    form.append(leave);
    if (b.needsFirstChat) {
      const recovery=el("div",null,"disclosure-body");
      recovery.append(el("p", "平台连接与私聊验证是两步。继续验证不会删除机器人，也不需要重新填写名单。","hint"),
        button("继续验证", () => continuePair(b)));
      form.append(group("首次私聊",[recovery]));
    }
    const prefRows=hasPrefs ? [memLabel,autoLabel] : [el("p","当前面板未载入运行偏好。","hint disclosure-body")];
    actions.append(dirtyStatus,restart, save); form.append(group("运行偏好",prefRows),group("访问与能力",[remote,access,advanced,sessions]),actions);
    form.append(remove);
    form.addEventListener("input", sync); form.addEventListener("change", sync); sync(); $("detail-title").focus();
  }
  function modelControls(container, b, catalog) {
    const model = el("select"), effort = el("select"), sandbox = el("select"); model.append(option("default", "跟随默认模型"));
    catalog.models.forEach((m) => model.append(option(m.id, m.label || m.id)));
    if (![...model.options].some((n) => n.value === b.model)) model.append(option(b.model, b.model + "（现有配置）")); model.value = b.model;
    function setEfforts(current) { effort.replaceChildren(option("default", "默认")); const m = catalog.models.find((x) => x.id === model.value);
      (m?.efforts || []).filter((v) => ["low", "medium", "high", "xhigh"].includes(v)).forEach((v) => effort.append(option(v, v)));
      effort.value = [...effort.options].some((n) => n.value === current) ? current : "default"; }
    setEfforts(b.reasoningEffort); model.onchange = () => setEfforts(effort.value);
    if (b.sandbox === "inherit") sandbox.append(option("inherit", "跟随原配置"));
    catalog.sandboxes.forEach((s) => sandbox.append(option(s, s === "read-only" ? "只读" : "工作区可写"))); sandbox.value = b.sandbox;
    const p = el("div", null, "pair"); p.append(field("模型", model), field("推理强度", effort), field("工作区权限", sandbox));
    const first = new Set(catalog.selectedSkillIds || catalog.skills.filter((s) => s.selected).map((s) => s.id)), chosen = new Set(first);
    const filter = el("input"); filter.type = "search"; filter.placeholder = "搜索可分配的技能"; filter.setAttribute("aria-label", "技能关键词");
    const results = el("div", null, "skill-list"), summary = el("small", null, "skill-note");
    function draw(c) { results.replaceChildren(); summary.textContent = "匹配 " + c.totalMatchingSkills + " 项 · 显示 " + c.skills.length + " 项";
      c.skills.forEach((s) => { const [box, l] = check(s.id, chosen.has(s.id)); box.onchange = () => box.checked ? chosen.add(s.id) : chosen.delete(s.id); results.append(l); }); }
    draw(catalog);
    const search = button("查找", async () => { const s = filter.value.trim();
      draw((await call("bridge_panel_read", { botId: b.id,section:"catalog", ...(s ? { search: s } : {}) })).settings); });
    filter.addEventListener("keydown", e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); search.click(); } });
    const line = el("div", null, "skill-search"); line.append(filter, search);
    const box = el("fieldset"); box.append(el("legend", "分配技能"), line, summary, results);
    container.replaceChildren(p, box);
    return () => { const patch = {};
      if (model.value !== b.model) patch.model = model.value;
      if (effort.value !== b.reasoningEffort) patch.reasoningEffort = effort.value;
      if (sandbox.value && sandbox.value !== b.sandbox) patch.sandbox = sandbox.value;
      if (first.size !== chosen.size || [...chosen].some((s) => !first.has(s))) patch.skills = [...chosen];
      return patch; };
  }
  let binding, qrView, creating = false, activating = false, pollTimer, bindGeneration = 0, choice = "feishu", bindName = "", bindAuto = false, bindOpener;
  function updateAdd() { $("add-label").textContent = binding?.live ? (binding.quick ? "查看连接" : "继续扫码") : binding?.canConnect ? "继续设置" : creating ? "查看绑定" : "添加连接"; }
  function showBind(visible, platform, opener) {
    clearTimeout(pollTimer); bindGeneration++;
    if (!visible) {
      if (activating) return;
      $("binding").close(); updateAdd();
      (bindOpener?.isConnected ? bindOpener : $("add")).focus(); return;
    }
    if (!$("binding").open) {
      bindOpener = opener || $("add");
      if (!creating && !binding?.live && !binding?.canConnect) { choice = platform || "feishu"; bindName = ""; bindAuto = false; binding = null; }
      $("binding").showModal();
    }
    $("bind-error").hidden = true; $("bind-help").hidden = true;
    if (creating) { loadingQR(); }
    else if (binding?.live || binding?.canConnect) { showQR(binding); if (binding.live) schedule(100); } else { binding = null; bindForm(); }
  }
  function loadingQR() {
    $("bind-title").textContent = "连接" + platforms[choice];
    const msg = el("p", "正在获取" + platforms[choice] + "二维码…", "loading muted"); msg.setAttribute("role", "status");
    $("bind-body").replaceChildren(msg);
  }
  async function createPair(platform) {
    if (creating || binding?.live || binding?.canConnect) return;
    creating = true; choice = platform; qrView = null; updateAdd(); loadingQR();
    try {
      const r = await pair({ action:"create", mode:"quick", platform, autoStart:bindAuto, ...(bindName.trim() ? {name:bindName.trim()} : {}) });
      if (!r.privatePair?.pairing) throw new Error("未能读取本次扫码状态。请检查插件连接后再重试。");
      acceptQR(r); if ($("binding").open && binding.live) schedule(500);
    } catch (e) { if ($("binding").open) bindForm(); throw e; }
    finally { creating = false; updateAdd(); }
  }
  async function continuePair(bot, action="resume") {
    if (creating) return;
    if (aggregate && aggregate.recoverPrivateChat !== true) {
      info("当前接收后台不支持恢复验证，机器人未被重启。请在任务空闲时单独更新后台，再到原卡片继续验证。");
      return;
    }
    if (binding?.live && binding.botId !== bot.id) throw new Error("请先完成当前的扫码或验证，再操作另一个机器人。");
    creating=true; choice=bot.platform; qrView=null;
    showBind(true, choice, document.activeElement); clearTimeout(pollTimer); loadingQR();
    try {
      const r=await pair({action,botId:bot.id});
      if (!r.privatePair?.pairing) throw new Error("未能读取验证状态，请刷新机器人列表。");
      acceptQR(r); if ($("binding").open && binding.live) schedule(500);
    } catch (e) { if ($("binding").open) { if (binding) showQR(binding); else $("bind-body").replaceChildren(); } throw e; }
    finally { creating=false; updateAdd(); }
  }
  function bindForm() {
    $("bind-title").textContent = "添加连接";
    const form = el("div", null, "bind-stage"), name = el("input"); name.maxLength = 80; name.placeholder = "例如：项目助手"; name.value = bindName;
    name.oninput = () => { bindName = name.value; };
    const choices = el("div", null, "platforms");
    choices.setAttribute("role", "group"); choices.setAttribute("aria-label", "选择聊天平台");
    for (const [p, text] of Object.entries(platforms)) {
      const b = button(text, () => createPair(p), "platform-choice"); b.prepend(mark(p)); b.append(icon("next"));
      b.dataset.platform = p; b.dataset.bindCreate = "true"; b.title = "生成" + text + "绑定二维码"; choices.append(b);
    }
    const [auto, autoLabel] = check("下次随插件自动连接", bindAuto); auto.onchange = () => { bindAuto = auto.checked; };
    const label = el("details"); label.open = Boolean(bindName || bindAuto); label.append(el("summary", "连接选项"), field("机器人名称（可选）", name), autoLabel);
    form.append(el("p", "选择平台扫码，消息服务会在绑定后自动启动。", "muted"), choices, label, el("p", "默认只读，限已验证的私聊。重新扫码可沿用未配置的旧绑定，已有权限不变。", "hint"));
    $("bind-body").replaceChildren(form);
  }
  function acceptQR(r) { const scanning = ["starting", "waiting", "scanned", "binding"].includes(r.data.state);
    const quick = r.privatePair?.quick, live = scanning || ["starting","claim"].includes(quick?.phase);
    const refreshHealth = r.data.botId && (r.data.botId !== binding?.botId || quick?.phase !== binding?.quick?.phase);
    const recovery = $("poll-recovery"), retryFocused = recovery?.contains(document.activeElement);
    recovery?.remove();
    binding = { ...r.data, live, quick, pairing:r.privatePair?.pairing || binding?.pairing, canConnect:r.privatePair?.canConnect === true,
      image: scanning ? r.image || binding?.image : null }; if ($("binding").open) showQR(binding);
    if (retryFocused && $("binding").open) qrView?.box.querySelector("button")?.focus();
    updateAdd();
    if (refreshHealth) {
      // Refresh only anonymous counts; a new directory read still needs explicit consent.
      clearDirectory(); void health().then(renderList).catch(e => info(e.message, true));
    }
  }
  function showQR(s) {
    const previous = qrView?.state;
    if (qrView?.box.isConnected && previous.quick?.phase === s.quick?.phase && previous.quick?.code === s.quick?.code && previous.quick?.privateEventSeen === s.quick?.privateEventSeen &&
        ["bindingId","platform","state","message","image","botId"].every(k => previous[k] === s[k])) return;
    const restore = qrView?.box.contains(document.activeElement), keepHelp=previous?.botId === s.botId && qrView?.box.querySelector("details[open]");
    const box = el("div", null, "bind-stage"), step = el("p", (platforms[s.platform] || "机器人") + (s.quick ? " · 私聊连接" : s.live ? " · 扫码绑定" : ""), "pair-step");
    step.prepend(mark(s.platform)); box.append(step);
    if (s.quick) {
      quickResult(box,s); $("bind-body").replaceChildren(box); qrView = {box,state:s};
      if (keepHelp && box.querySelector("details")) box.querySelector("details").open=true;
      if (restore) box.querySelector("button")?.focus();
      return;
    }
    $("bind-title").textContent = s.live ? "扫码绑定" : s.canConnect ? "谁可以使用？" : "绑定结果";
    if (s.live) box.append(el("p", s.image && s.state === "waiting" ? "请用" + platforms[s.platform] + "扫描二维码并确认。" : s.message || s.state));
    else if (!s.canConnect) box.append(el("p", s.message || s.state));
    if (s.live && s.image && /^[A-Za-z0-9+/=]{1,180000}$/.test(s.image)) { const img = el("img", null, "qr"); img.src = "data:image/png;base64," + s.image; img.alt = "平台授权二维码"; box.append(img); }
    if (s.live) box.append(button("取消绑定", async () => { clearTimeout(pollTimer); bindGeneration++;
      try { const r = await pair({ action:"cancel", pairing:s.pairing }); acceptQR(r); showBind(false); }
      catch (e) { if (binding?.live && $("binding").open) schedule(2800); throw e; } }, "cancel-binding"));
    else if (s.canConnect) setupPair(box, s);
    else if (s.botId) box.append(button("完成", () => showBind(false), "primary"));
    else { const retry = button("重新生成", () => { binding = null; return createPair(s.platform); }); retry.dataset.bindCreate = "true"; box.append(retry); }
    $("bind-body").replaceChildren(box); qrView = { box, state: s };
    if (restore) box.querySelector("button")?.focus();
  }
  function quickResult(box, s) {
    const {phase, code} = s.quick;
    const states = {
      starting:["正在连接平台", "绑定已保存。可以先打开机器人私聊，服务就绪后这里会显示下一步。"],
      ready:["可以开始对话了", "打开机器人私聊，直接发送「你好」即可，不需要 /codex 前缀。后续消息会延续本次对话。"],
      claim:["发出第一条私聊", "为确认是你本人，请把下方消息私聊发给机器人。可将「你好」换成你的问题，以后直接提问即可。"],
      existing:["已有连接", "没有更改这个机器人的凭据、权限或运行状态。"],
      expired:["首条连接消息已过期", "未开放访问。获取新消息即可继续，不用删除机器人或重新绑定。"],
      error:["平台服务尚未连通", "绑定已保留。可直接重试，无需重新授权。"]
    };
    const [title,hint] = states[phase] || ["尚未确认状态","请重新检查连接。"];
    $("bind-title").textContent = title; box.append(el("p",hint));
    if (phase === "claim" && /^[A-Z2-9]{5}-[A-Z2-9]{5}$/.test(code)) {
      const first = el("code", "/pair " + code + " 你好", "first-message");
      first.tabIndex = 0; const feedback = el("small", "", "hint"); feedback.setAttribute("role","status");
      box.append(first, el("small","仅限私聊，请勿转发。有效期至 " + new Date(s.quick.expiresAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) + "。","hint"),
        button("复制首条消息", async () => {
          try { await navigator.clipboard.writeText(first.textContent); feedback.textContent = "已复制，去机器人私聊中发送。"; }
          catch { const range=document.createRange(); range.selectNodeContents(first); const sel=getSelection(); sel.removeAllRanges(); sel.addRange(range); feedback.textContent="已选中，请复制后私聊发送。"; }
        }, "primary"), feedback);
    } else if (phase === "expired") box.append(button("获取新连接消息", () => continuePair({id:s.botId,platform:s.platform})));
    else if (phase === "error") box.append(button("重试连接", async () => { const r=await pair({action:"retry",pairing:s.pairing}); acceptQR(r); if (binding.live && $("binding").open) schedule(500); }));
    if (s.platform === "feishu" && ["claim","ready","expired"].includes(phase)) {
      const bot={id:s.botId,platform:s.platform};
      if (/^cli_[a-z0-9]+$/i.test(s.quick.feishuAppId || "")) {
        const url="https://applink."+ (s.quick.brand==="lark"?"larksuite.com":"feishu.cn") +"/client/bot/open?appId="+encodeURIComponent(s.quick.feishuAppId);
        box.append(button("打开机器人私聊",async()=>{
          if (protocol) { if ((await request("ui/open-link",{url}))?.isError) throw new Error("请在飞书中打开此应用的机器人私聊。"); }
          else if (window.openai?.openExternal) window.openai.openExternal({href:url});
          else throw new Error("请在飞书中打开此应用的机器人私聊。");
        }));
      }
      const diagnostic=el("details"); diagnostic.append(el("summary","飞书没回复？"),
        el("p",s.quick.privateEventSeen ? (phase==="ready" ? "本次连接已收到飞书私聊事件，已验证的用户可以直接提问。" : "本次连接已收到飞书私聊事件，请使用当前显示的首条消息。") :
          "本次连接尚未收到飞书私聊事件。请确认是在上方机器人的私聊中发送，而不是群聊。", "hint"),
        el("p","如仍收不到，检查飞书应用已发布、事件使用长连接且已订阅「接收消息」，并开通获取私聊、以应用身份发消息权限。","hint"));
      if (phase!=="ready") diagnostic.append(button("为原机器人补授权",()=>continuePair(bot,"repair")));
      box.append(diagnostic);
    }
    box.append(button(s.live ? "稍后查看" : "完成", () => showBind(false), phase === "ready" ? "primary" : "soft"));
  }
  function setupPair(box, s) {
    const scope = el("select"), ids = el("textarea"); ids.rows = 2;
    scope.append(option("allowedUserIds", "仅指定用户"), option("allowedChatIds", "仅指定会话"));
    const [auto, autoLabel] = check("下次随插件自动连接", false);
    const values = () => [...new Set(ids.value.trim().split(/[\s,，]+/).filter(Boolean))];
    const submit = button("保存并连接", async () => {
      const list = values(); if (!list.length || activating) return;
      activating = true; [scope, ids, auto, later, $("hide-bind")].forEach(n => n.disabled = true);
      try {
        const r = await pair({ action:"connect", pairing:s.pairing, [scope.value]:list, autoStart:auto.checked });
        binding = null; qrView = null; activating = false; showBind(false);
        clearDirectory(); info(r.data.state === "running" ? "机器人已连接，可以在允许的聊天中发送 /codex 任务。" : "已保存访问名单，机器人正在连接。");
        void health().then(renderList).catch(e => info(e.message, true));
      } finally { activating = false; [scope, ids, auto, later, $("hide-bind")].forEach(n => n.disabled = false); }
    }, "primary");
    const sync = () => { ids.placeholder = scope.value === "allowedUserIds" ? "输入平台用户 ID，每行一个" : "输入平台会话 ID，每行一个"; submit.disabled = !values().length; };
    ids.oninput = sync; scope.onchange = sync; sync();
    const later = button("稍后设置", () => { binding = null; qrView = null; showBind(false); info("已保留绑定，机器人仍离线。可在连接列表中继续设置。"); }, "soft");
    const actions = el("div", null, "form-actions"); actions.append(later, submit);
    box.append(el("p", "机器人尚未启动。只有名单内的用户或会话可以发起任务；工作区默认只读。", "hint"),
      field("访问范围", scope), field("允许名单", ids), autoLabel, actions);
  }
  function schedule(ms) { clearTimeout(pollTimer); const seq = bindGeneration;
    pollTimer = setTimeout(async () => { if (seq !== bindGeneration || !binding?.live || !$("binding").open) return;
      try { const r = await pair({ action:"poll", pairing:binding.pairing }); if (seq !== bindGeneration) return;
        acceptQR(r); if (binding.live) schedule(2800);
      } catch (e) {
        if (seq !== bindGeneration) return;
        let recovery = $("poll-recovery");
        if (!recovery) {
          recovery = el("div", null, "poll-recovery"); recovery.id = "poll-recovery";
          const feedback = el("p", null, "hint"); feedback.setAttribute("role", "status");
          recovery.append(feedback, button("重新检查", () => schedule(0)));
          $("bind-body").append(recovery);
        }
        recovery.firstElementChild.textContent = e.message;
      }
    }, ms); }
  $("binding").addEventListener("cancel", (e) => { e.preventDefault(); showBind(false); });
  $("bind-draft").onclick = () => void task($("bind-draft"), async () => {
    if (!draftSupported) return;
    const r = await request("ui/message", { role:"user", content:[{type:"text",text:"请用 Codex 桥接为" + platforms[choice] + "生成绑定二维码。"}],
      _meta:{"openai/message":{target:"new",send:false}} });
    if (r?.isError) throw new Error("未能打开草稿，未发送消息。");
  });
  $("hide-bind").onclick = () => showBind(false); $("add").onclick = () => showBind(true);
  $("close-detail").onclick = () => requestBack(); $("search").oninput = renderList;
  $("refresh").onclick = () => { void task($("refresh"), async () => {
    if (!online) return startPanel(); await health(); if (bots) await loadBots(); else renderList();
  }); };
  async function init() {
    try {
      if (parent !== window) {
        try { const hello = await request("ui/initialize", { appInfo: { name: "chat-bridge-panel", version: "__PANEL_VERSION__" }, appCapabilities: {}, protocolVersion: "2026-01-26" }, 4500);
          theme(hello.hostContext); protocol = true; draftSupported = Boolean(hello.hostCapabilities?.experimental?.["openai/message"]); notifyHost("ui/notifications/initialized"); }
        catch (e) { if (!window.openai?.callTool) throw e; }
      }
      if (!protocol && !window.openai?.callTool) throw new Error("请从 Codex 插件打开面板，此页面不直接访问本机端口。");
      if (!protocol) theme(window.openai);
      await startPanel();
    } catch (e) { drawHealth(); info(e.message, true); }
    renderList();
  }
  void init();
})();
