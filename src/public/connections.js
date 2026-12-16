import { icon, mountIcons } from "./icons.js";
import { renderAvatar } from "./avatars.js";

const platforms = {
  feishu: ["飞书", "创建独立应用，扫码授权", "F"],
  wecom: ["企业微信", "扫码授权智能机器人", "企"],
  weixin: ["微信", "扫码绑定微信机器人", "微"],
  dingtalk: ["钉钉", "扫码创建并授权机器人", "D"]
};

export function setupConnections({ $, state, api, post, escapeHtml: esc, status, selectedBot, selectBot, setView, refreshAll, showToast, runAction, patchContent, avatarPreferences }) {
  let detail = false;
  let binding = null;
  let generation = 0;
  let pollTimer;
  let maintenanceTimer;
  let maintenanceState;
  let requestedAction;
  const dialog = $("bind-dialog");
  const native = window.desktopBridge;
  let mode;
  let modeRequest = 0;
  const active = (task) => ["starting", "waiting", "scanned", "binding"].includes(task?.state);
  const platformBadge = (platform) => '<span class="platform-logo platform-' + platform + '" aria-hidden="true">' + icon("platform-" + platform) + '</span>';

  function showGallery() {
    detail = false;
    if (state.creating) {
      state.creating = false;
      void selectBot(state.overview?.bots[0]?.bot.id || "").catch((error) => showToast(error.message, true));
    }
    render();
  }
  function showDetail() { detail = true; render(); }
  function render() {
    $("connection-gallery").hidden = detail;
    $("connection-detail").hidden = !detail;
    const entry = selectedBot();
    void renderDesktop(detail && !state.creating ? entry : null);
    const platform = entry?.bot.platform || "feishu";
    $("feishu-authorization").hidden = platform !== "feishu";
    $("connection-help").textContent = (platform === "feishu" ? "扫码绑定后，在飞书中给机器人发送消息即可开始。已有应用也支持手动接入。" : "扫码授权后即可收发文本消息；群聊请使用配置的命令前缀。") + " 机器人可调用本机 Codex，请仅与可信联系人分享，并按需在高级设置限制用户与会话。";
    if (native) $("connection-help").textContent = "私聊发送问题即可开始。用 /new 切换话题，/skill 技能名 任务 调用技能。语音需要平台提供转写或本机已安装离线转写工具。";
    $("editor-description").textContent = (platforms[platform]?.[0] || "机器人") + "连接 · 配置只保存在本机";
    $("app-id-label").textContent = platform === "wecom" ? "Bot ID" : platform === "dingtalk" ? "Client ID" : platform === "weixin" ? "机器人 ID" : "App ID";
    $("app-secret-label").textContent = platform === "weixin" ? "机器人 Token" : platform === "dingtalk" ? "Client Secret" : "App Secret";
    $("bot-form").elements.namedItem("allowedOpenIds").closest("label").querySelector("span").textContent = platform === "feishu" ? "允许的 open_id" : "允许的用户 ID";
    $("delete-connection").hidden = !entry || state.creating;
    const feishuOnly = ["preferCli", "attachmentsEnabled", "grantRequesterManageAccess", "cliIdentity"];
    for (const name of feishuOnly) $("bot-form").elements.namedItem(name).closest("label").hidden = platform !== "feishu";
    $("bot-form").elements.namedItem("platformCliEnabled").closest("label").hidden = !["wecom", "dingtalk"].includes(platform);
    $("platform-reply-help").textContent = {
      feishu: "接收后确认，使用流式卡片显示进度与答复。",
      wecom: "接收后确认，在同一条流式消息中更新答复。",
      dingtalk: "接收后确认，优先使用 AI 流式卡片。缺少卡片权限时自动回退文本；需开启互动卡片与 AI 流式更新权限。",
      weixin: "接收后确认，按已完成的答复段落逐步发送。微信不支持原位编辑，不会逐字刷屏。"
    }[platform];
    const bots = state.overview?.bots || [];
    $("connections-count").textContent = bots.length + " 个连接 · " + bots.filter((item) => item.service.state === "running").length + " 个在线";
    patchContent($("connection-cards"), bots.map((item) => {
      const p = item.bot.platform || "feishu";
      const avatarId = avatarPreferences.get(item.bot.id);
      const avatar = avatarId === "robot" ? platformBadge(p) : '<span class="connection-avatar">' + renderAvatar(avatarId) + platformBadge(p) + '</span>';
      return '<button class="connection-card" data-card-bot="' + esc(item.bot.id) + '"><div class="connection-card-top">' + avatar + status(item.service.state) + '</div><h2>' + esc(item.bot.name) + '</h2><p>' + esc(platforms[p]?.[0] || p) + ' · ' + esc(item.bot.appId) + '</p><div class="connection-card-note">' + esc(item.service.lastError || (item.service.configurationChanged ? "有新配置待应用" : item.service.state === "running" ? "消息服务正常，随时开始对话" : "连接后，即可开始对话")) + '</div><footer><span>' + esc(item.service.model || "默认模型") + '</span><span>管理 ' + icon("chevron") + '</span></footer></button>';
    }).join("") + '<button class="connection-card add-connection-card" id="add-connection-card"><span class="add-symbol">' + icon("plus") + '</span><h2>添加连接</h2><p>飞书 / 企业微信 / 微信 / 钉钉</p></button>');
  }

  async function renderDesktop(entry) {
    const token = ++modeRequest;
    const bot = entry?.bot;
    const panel = $("desktop-bridge");
    if (!native || !bot || mode?.id !== bot.id || mode.revision !== bot.updatedAt) {
      panel.hidden = true;
      $("desktop-mode-result").textContent = "";
      mode = null;
    }
    if (!native || !bot) return;
    try {
      const link = await native.request("info", bot.id);
      if (token !== modeRequest) return;
      mode = { ...link, id: bot.id, platform: bot.platform || "feishu" };
      const action = link.enabled ? "disable" : link.needsClaim ? "resume" :
        link.eligible ? "enable" : link.canLock ? "lock" : "";
      const change = $("desktop-mode-change");
      change.hidden = !action;
      change.dataset.action = action;
      change.textContent = { disable:"关闭电脑模式", resume:"继续验证", enable:"开启电脑模式", lock:"切换为本人私聊" }[action] || "";
      $("desktop-mode-repair").hidden = !link.needsClaim || mode.platform !== "feishu";
      $("desktop-mode-commands").hidden = !link.enabled;
      $("desktop-mode-state").textContent = link.enabled ? "已开启" : link.needsClaim ? "待验证" : "未开启";
      $("desktop-mode-summary").textContent = link.enabled ?
        "仅限本人私聊 " + link.owner + "，可访问当前账号的电脑会话，使用对应项目的权限。保存机器人配置后需重新开启。" :
        link.needsClaim ? "先用本人的账号私聊验证。收不到消息时可检查应用授权。" :
        link.eligible ? "仅限本人私聊 " + link.owner + "。开启后可查看、接续电脑上的其他 Codex 会话，并使用项目权限。" :
        link.canLock ? "普通连接使用机器人的独立设置。切换为本人私聊后，可按需开启电脑模式。" :
        "电脑模式需要启用会话记忆，且仅限已验证的单人私聊，不适用于群聊或多人连接。";
      panel.hidden = false;
    } catch {
      if (token === modeRequest) {
        panel.hidden = true;
        mode = null;
      }
    }
  }

  function manageMode(action) {
    const target = mode;
    if (!target || !native || state.busy) return;
    runAction(null, async () => {
      const {id, revision, version, platform} = target;
      if (state.drafts.has(id)) throw new Error("请先保存当前机器人设置。");
      if (action === "repair" || action === "resume") return begin(platform, () => native.request(action, id));
      const result = await native.request("change", {id, revision, version, action});
      if (result.cancelled) return;
      state.formKey = null;
      $("desktop-mode-result").textContent = "";
      if (result.pairing) await begin(platform, () => result.pairing);
      await refreshAll();
    });
  }
  $("desktop-mode-change").addEventListener("click", event => manageMode(event.currentTarget.dataset.action));
  $("desktop-mode-repair").addEventListener("click", () => manageMode("repair"));
  $("desktop-mode-check").addEventListener("click", event => runAction(event.currentTarget, async () => {
    if (!mode || !native) return;
    const {id, version} = mode;
    const output = $("desktop-mode-result");
    output.textContent = "正在检查 Codex 登录与会话列表…";
    const result = await native.request("check", id);
    if (mode?.id !== id || mode.version !== version) return;
    output.textContent = result.state !== "ready" ? result.reason || "请检查本机 Codex 登录状态。" :
      mode.enabled && !result.authorizedBots ? "当前账号未授权，请关闭后重新开启电脑模式。" :
      "Codex 已登录 · 会话列表可用（" + result.listMs + " ms）";
  }));

  const cancel = id => native ? native.request("cancel", id) : api("/api/bindings/" + id, { method:"DELETE" });
  async function stopBinding() {
    generation += 1; clearTimeout(pollTimer);
    const current = binding; binding = null;
    $("binding-code").textContent = "";
    $("binding-proof").hidden = true;
    $("binding-qr").removeAttribute("src");
    $("binding-link").removeAttribute("href");
    if (current?.id && active(current)) await cancel(current.id);
  }

  async function openAdd() {
    try { await stopBinding(); } catch (error) { showToast(error.message, true); return; }
    $("binding-platforms").hidden = false;
    $("binding-progress").hidden = true;
    $("binding-name").value = "";
    $("bind-title").textContent = "添加连接";
    if (!dialog.open) dialog.showModal();
  }

  function renderBinding(task) {
    $("binding-platforms").hidden = true;
    $("binding-progress").hidden = false;
    $("bind-title").textContent = "绑定" + platforms[task.platform][0];
    $("binding-message").textContent = task.message;
    $("binding-message").classList.toggle("binding-error", ["error", "expired"].includes(task.state));
    $("binding-qr").hidden = !task.qrDataUrl || !active(task);
    if (task.qrDataUrl?.startsWith("data:image/png;base64,")) $("binding-qr").src = task.qrDataUrl;
    $("binding-placeholder").hidden = Boolean(task.qrDataUrl) || !active(task);
    $("binding-placeholder").innerHTML = icon("loader");
    $("binding-result").hidden = task.state !== "connected";
    $("retry-binding").hidden = !["expired", "error"].includes(task.state);
    $("binding-link").hidden = !active(task) || !/^https:\/\//.test(task.verificationUrl || "");
    if (!$("binding-link").hidden) $("binding-link").href = task.verificationUrl;
    $("binding-expiry").textContent = active(task) ? "二维码有效期至 " + new Date(task.expiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : "";
    const q = task.quick;
    $("binding-permission-note").hidden = Boolean(q);
    $("binding-proof").hidden = q?.phase !== "claim";
    $("binding-code").textContent = q?.phase === "claim" ? "/pair " + q.code + " 你好" : "";
    $("retry-binding").textContent = "重新生成";
    if (!q) return;
    $("binding-qr").removeAttribute("src");
    $("binding-link").removeAttribute("href");
    $("binding-message").textContent = ({
      starting:"授权成功，正在连接消息服务…",
      claim:"请将下方消息私发给机器人，验证后即可开始对话。",
      ready:"已连接，直接私聊机器人即可开始。",
      expired:"连接码已过期，重新验证即可，无需再次绑定。",
      error:"已保存绑定，但消息服务未连通。请重试或检查连接设置。",
      existing:"已绑定过此机器人，原连接保持不变。"
    })[q.phase] || task.message;
    $("binding-placeholder").hidden = q.phase !== "starting";
    $("binding-message").classList.toggle("binding-error", q.phase === "error");
    $("binding-result").hidden = ["claim","starting"].includes(q.phase);
    $("retry-binding").hidden = !["expired","error"].includes(q.phase);
    $("retry-binding").textContent = q.phase === "expired" ? "重新验证" : "重试连接";
    if (q.phase === "claim") $("binding-expiry").textContent = "仅本人使用，有效至 " + new Date(q.expiresAt).toLocaleTimeString("zh-CN");
  }

  async function begin(platform, resume) {
    await stopBinding();
    const token = generation;
    const payload = { platform, name: $("binding-name").value.trim() };
    const initial = await (resume ? resume() : native ? native.request("start", payload) : post("/api/bindings", payload));
    if (token !== generation) { if (active(initial)) await cancel(initial.id); return; }
    binding = initial;
    if (!dialog.open) dialog.showModal();
    renderBinding(binding);
    let failures = 0;
    async function poll() {
      const current = binding;
      if (token !== generation || !dialog.open || !current) return;
      try {
        const result = native ? await native.request("status", current.id) :
          await api("/api/bindings/" + current.id + (current.state === "starting" ? "" : "/poll"), { method: current.state === "starting" ? "GET" : "POST" });
        if (token !== generation) return;
        failures = 0; binding = result; renderBinding(result);
        const pending = ["claim","starting"].includes(result.quick?.phase);
        if (result.state === "connected" && !pending) {
          if (!state.drafts.has(result.botId) && state.selectedBotId === result.botId) state.formKey = null;
          await refreshAll();
          return;
        }
        if (!pending && !active(result)) return;
      } catch (error) {
        if (token !== generation) return;
        failures += 1;
        $("binding-message").textContent = failures < 3 ? "网络暂时不可用，正在重试…" : error.message;
        if (failures >= 3) {
          renderBinding({ ...binding, quick:undefined, state:"error", message:"无法刷新绑定状态，请重试。" });
          return;
        }
      }
      if (token === generation) pollTimer = setTimeout(poll, 1800);
    }
    pollTimer = setTimeout(poll, 500);
  }

  patchContent($("platform-options"), Object.entries(platforms).map(([key, [name, hint]]) => '<button class="platform-option" data-bind-platform="' + key + '">' + platformBadge(key) + '<span><strong>' + name + '</strong><small>' + hint + '</small></span>' + icon("chevron") + '</button>').join(""));
  $("platform-options").addEventListener("click", (event) => {
    const button = event.target.closest("[data-bind-platform]");
    if (button) runAction(button, () => begin(button.dataset.bindPlatform));
  });
  $("connection-cards").addEventListener("click", (event) => {
    const card = event.target.closest("[data-card-bot]");
    if (card && !state.busy) runAction(null, async () => { await selectBot(card.dataset.cardBot); showDetail(); });
    if (event.target.closest("#add-connection-card")) openAdd();
  });
  $("add-connection").addEventListener("click", () => openAdd());
  $("back-connections").addEventListener("click", showGallery);
  $("close-bind").addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => { void stopBinding().catch((error) => showToast(error.message, true)); });
  $("copy-binding-code").addEventListener("click", event => runAction(event.currentTarget, async () => {
    if (binding?.quick?.phase !== "claim" || Date.now() >= binding.quick.expiresAt) throw new Error("请重新验证。");
    await navigator.clipboard.writeText($("binding-code").textContent);
    showToast("已复制，请私发给机器人");
  }));
  $("retry-binding").addEventListener("click", () => runAction(null, () => {
    const current = binding;
    if (!current) return;
    if (current.quick?.phase === "expired") return begin(current.platform, () => native.request("resume", current.botId));
    if (current.quick?.phase === "error") return begin(current.platform, () => native.request("retry", current.id));
    return begin(current.platform);
  }));
  $("binding-result").addEventListener("click", (event) => runAction(event.currentTarget, async () => {
    const botId = binding.botId; dialog.close(); await selectBot(botId); setView("connections"); showDetail();
  }));
  $("manual-connection").addEventListener("click", () => {
    dialog.close(); state.creating = true; state.selectedBotId = ""; state.formKey = null;
    setView("connections"); refreshAll().then(showDetail).catch((error) => showToast(error.message, true));
  });
  $("delete-connection").addEventListener("click", () => {
    if (!selectedBot() || state.busy) return;
    $("delete-connection-name").textContent = selectedBot().bot.name;
    $("delete-dialog").showModal();
  });
  $("cancel-delete").addEventListener("click", () => $("delete-dialog").close());
  $("confirm-delete").addEventListener("click", (event) => runAction(event.currentTarget, async () => {
    const id = state.selectedBotId;
    await api("/api/bots/" + encodeURIComponent(id), { method: "DELETE" });
    state.drafts.delete(id); state.skillDrafts.delete(id); state.formKey = null;
    $("delete-dialog").close(); await refreshAll(); showGallery(); showToast("连接已移除，历史文件保留在本机");
  }));

  function renderMaintenance(task) {
    maintenanceState = task;
    if (state.overview) state.overview.maintenance = task;
    const result = task.result || {};
    const current = result.current_version || result.previous_version;
    const latest = result.latest_version || result.current_version;
    $("maintenance-message").textContent = task.message || "检查 CLI 版本与飞书技能同步状态";
    $("maintenance-message").classList.toggle("binding-error", task.state === "error");
    $("maintenance-versions").textContent = current ? "当前 " + current + (latest ? " · 最新 " + latest : "") : "尚未检查版本";
    $("maintenance-skills-status").textContent = result.skills_status ? (result.skills_status.in_sync ? "已与 CLI 同步" : "有待同步的官方技能") : "与飞书 CLI 配套的能力扩展";
    for (const button of document.querySelectorAll("[data-maintenance]")) { button.disabled = task.state === "running"; button.setAttribute("aria-busy", String(task.state === "running")); }
  }
  async function pollMaintenance() {
    clearTimeout(maintenanceTimer);
    try {
      const previous = maintenanceState?.state;
      const task = await api("/api/maintenance"); renderMaintenance(task);
      if (task.state === "running") maintenanceTimer = setTimeout(pollMaintenance, 2000);
      else if (previous === "running") {
        if (task.state === "completed" && task.action !== "check") { state.skillsBotId = ""; await refreshAll(); }
        showToast(task.message, task.state === "error");
      }
    } catch { maintenanceTimer = setTimeout(pollMaintenance, 5000); }
  }
  document.addEventListener("click", (event) => {
    const button = event.target.closest("[data-maintenance]");
    if (!button) return;
    if (button.dataset.maintenance !== "check") {
      requestedAction = button.dataset.maintenance;
      $("update-dialog").showModal();
    } else runAction(button, async () => { renderMaintenance(await post("/api/maintenance", { action: "check" })); void pollMaintenance(); });
  });
  $("cancel-update").addEventListener("click", () => $("update-dialog").close());
  $("confirm-update").addEventListener("click", (event) => runAction(event.currentTarget, async () => {
    renderMaintenance(await post("/api/maintenance", { action: requestedAction })); $("update-dialog").close(); void pollMaintenance();
  }));
  mountIcons();
  void pollMaintenance();
  return { render, openAdd, showDetail, showGallery };
}
