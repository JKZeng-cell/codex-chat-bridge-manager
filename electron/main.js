import { app, BrowserWindow, Menu, Tray, dialog, shell, session, ipcMain } from "electron";
import fs from "node:fs/promises";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadManagerConfig } from "../src/config.js";
import { createManagerServer } from "../src/managerServer.js";
import { registerBridgeIpc } from "./bridge-ipc.js";
import { desktopPaths, isAppNavigation, isExternalWebLink, isInstallerQuitRequest } from "./desktop-policy.js";
import { createShutdownCoordinator } from "./shutdown.js";
import { createTrayController } from "./tray.js";
import { createStartupSettings, registerStartupIpc, isStartupLaunch, shouldShowStartupWindow, STARTUP_NAME, STARTUP_ARGUMENT } from "./startup.js";

const smoke = process.argv.includes("--smoke-test");
const argument = (name) => process.argv.find((value) => value.startsWith(name + "="))?.slice(name.length + 1);
const dataDirectory = smoke ? argument("--smoke-data") : path.join(app.getPath("appData"), "CodexChatBridgeManager");
if (!dataDirectory || !path.isAbsolute(dataDirectory)) throw new Error("Desktop data directory must be absolute.");
mkdirSync(dataDirectory, { recursive: true });
app.setPath("userData", dataDirectory);
app.setName("Codex Chat Bridge Manager");
if (process.platform === "win32") app.setAppUserModelId(STARTUP_NAME);
let win;
let server;
let quitting = false;
let loginChild;
let tray;
let removeStartupIpc;
let removeBridgeIpc;
const installerQuit = isInstallerQuitRequest(process.argv);
const acquired = app.requestSingleInstanceLock();
if (!acquired || installerQuit) app.quit();
app.on("second-instance", (_event, argv) => {
  if (isInstallerQuitRequest(argv)) app.quit();
  else if (!isStartupLaunch(argv) || !tray?.available()) tray?.show();
});
app.on("activate", () => tray?.show());
app.on("will-quit", () => { removeBridgeIpc?.(); removeStartupIpc?.(); tray?.destroy(); });

async function openExternal(value) {
  if (!isExternalWebLink(value)) return;
  const host = new URL(value).hostname;
  const answer = await dialog.showMessageBox(win, { type: "question", title: "打开外部链接", message: "在浏览器打开外部网站？", detail: host, buttons: ["打开", "取消"], defaultId: 1, cancelId: 1 });
  if (answer.response === 0) await shell.openExternal(value);
}

async function smokeTest(paths, origin) {
  await win.webContents.executeJavaScript(`new Promise((resolve,reject)=>{let n=0;const timer=setInterval(()=>{if(document.querySelector('#connection-label')?.textContent==='本地服务已连接'){clearInterval(timer);resolve(true)}else if(++n>100){clearInterval(timer);reject(new Error('Frontend startup timeout'))}},100)})`);
  const result = await win.webContents.executeJavaScript(`(async()=>{const overview=await(await fetch('/api/overview')).json();document.querySelector('[data-view="system"]').click();return {title:document.title,bots:overview.bots.length,theme:document.documentElement.dataset.theme,version:overview.system.nodeVersion,host:location.hostname,systemVisible:!document.querySelector('#view-system').hidden,hasNode:typeof window.require!=='undefined',iconButtons:[...document.querySelectorAll('.bot-actions button')].every(b=>!b.textContent.trim()&&b.getAttribute('aria-label'))}})()`);
  const binary = (file, args = ["--version"]) => new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WECOM_CLI_CONFIG_DIR: path.join(paths.state, "smoke-wecom"), DWS_CONFIG_DIR: path.join(paths.state, "smoke-dingtalk") } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error("Bundled binary failed")));
  });
  result.codex = await binary(paths.codex);
  result.feishuCli = await binary(paths.cli);
  result.wecomCli = await binary(paths.wecom);
  result.dingtalkCli = await binary(paths.dingtalk, ["version"]);
  result.builtinSkills = await win.webContents.executeJavaScript(`(async()=>{const data=await(await fetch('/api/skills')).json();const builtin=data.skills.filter(x=>x.source==='builtin');return {wecom:builtin.filter(x=>x.name.startsWith('wecomcli-')).length,dingtalk:builtin.filter(x=>x.name.startsWith('dingtalk-')).length}})()`);
  if (result.builtinSkills.wecom < 1 || result.builtinSkills.dingtalk < 1 || !result.wecomCli || !result.dingtalkCli) throw new Error("Bundled platform tooling smoke failed.");
  result.appVersion = app.getVersion();
  result.desktopBridge = await win.webContents.executeJavaScript(`(async()=>{
    const request = window.desktopBridge?.request;
    const controls = ["desktop-bridge","desktop-mode-check","binding-proof","copy-binding-code"].every(id=>!!document.getElementById(id));
    const form = document.getElementById("bot-form");
    const privateApi = (await fetch("/api/plugin/info")).status;
    const missing = await request("info","smoke-unbound").then(()=>false, error=>error.message.includes("连接不存在"));
    return {controls:controls&&!!form.elements.sandbox&&!!form.elements.reasoningEffort,privateApi,missing};
  })()`);
  if (!result.desktopBridge.controls || result.desktopBridge.privateApi !== 404 || !result.desktopBridge.missing)
    throw new Error("Desktop bridge IPC smoke failed.");
  result.startup = await win.webContents.executeJavaScript(`(async()=>{
    const input=document.querySelector('#startup-enabled');
    const wait=async(test)=>{for(let i=0;i<100;i++){if(test())return;await new Promise(resolve=>setTimeout(resolve,50))}throw new Error('Startup setting UI timed out')};
    await wait(()=>!input.disabled);
    const before=await window.desktopSettings.getStartup();
    if(before.enabled||input.checked)throw new Error('Startup unexpectedly enabled');
    input.click();await wait(()=>!input.disabled&&input.checked);
    const enabled=await window.desktopSettings.getStartup();
    input.click();await wait(()=>!input.disabled&&!input.checked);
    const disabled=await window.desktopSettings.getStartup();
    return {simulated:true,supported:before.supported,enabled:enabled.enabled,disabled:!disabled.configured,switchRole:input.getAttribute('role'),status:document.querySelector('#startup-status').textContent,bridgeMethods:Object.keys(window.desktopSettings).sort()};
  })()`);
  result.startup.trayLaunch = isStartupLaunch(process.argv);
  result.startup.initiallyHidden = !win.isVisible();
  if (!result.startup.supported || !result.startup.enabled || !result.startup.disabled || result.startup.switchRole !== "switch") throw new Error("Desktop startup settings smoke failed.");
  result.taskTimeouts = await win.webContents.executeJavaScript(`(async()=>{const overview=await(await fetch('/api/overview')).json();const controls=await import('/taskTimeouts.js');const form=document.querySelector('#bot-form');controls.fillTaskTimeouts(form,{taskTimeoutMinutes:0,idleTimeoutMinutes:60},overview.defaults);return {...controls.readTaskTimeouts(Object.fromEntries(new FormData(form))),defaults:overview.defaults}})()`);
  if (result.taskTimeouts.taskTimeoutMinutes !== 0 || result.taskTimeouts.idleTimeoutMinutes !== 60) throw new Error("Desktop timeout form smoke failed.");
  result.health = await win.webContents.executeJavaScript(`(async()=>{const overview=await(await fetch('/api/overview')).json();const codex=await(await fetch('/api/codex/status',{method:'POST'})).json();return {managerState:overview.system.state,codexState:codex.state,codexVersion:codex.version,codexCheckedAt:codex.checkedAt,healthCards:document.querySelectorAll('.health-surface').length,footer:document.querySelector('.app-footer')?.textContent}})()`);
  result.userData = app.getPath("userData");
  result.origin = origin;
  result.packaged = app.isPackaged;
  if (!tray.available()) throw new Error("Desktop tray unavailable.");
  tray.show();
  const screenshot = await win.webContents.capturePage();
  const settle = () => win.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 300)))");
  const layout = () => win.webContents.executeJavaScript(`(()=>{const row=document.querySelector('#startup-row').getBoundingClientRect();const toggle=document.querySelector('#startup-enabled').getBoundingClientRect();const card=document.querySelector('.startup-surface').getBoundingClientRect();return {fits:row.left>=card.left&&row.right<=card.right&&toggle.right<=row.right,noPageOverflow:document.documentElement.scrollWidth<=innerWidth,theme:document.documentElement.dataset.theme,width:innerWidth}})()`);
  result.startup.layout = [await layout()];
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await settle();
  const darkScreenshot = await win.webContents.capturePage();
  result.startup.layout.push(await layout());
  win.setSize(900, 720);
  await settle();
  const narrowScreenshot = await win.webContents.capturePage();
  result.startup.layout.push(await layout());
  if (!result.startup.layout.every(value => value.fits && value.noPageOverflow)) throw new Error("Startup settings layout overflowed.");
  win.setSize(1440, 1000);
  await win.webContents.executeJavaScript(`document.documentElement.dataset.theme=${JSON.stringify(result.theme)}`);
  const minimized = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Tray minimize timed out")), 3000);
    win.once("minimize", () => { clearTimeout(timer); resolve(); });
  });
  win.minimize();
  await minimized;
  result.tray = { minimizedToTray: !win.isVisible() && !win.isDestroyed() };
  tray.show();
  result.tray.restored = win.isVisible() && !win.isMinimized();
  win.close();
  result.tray.closeKeepsService = !win.isDestroyed() && !win.isVisible() && (await fetch(origin)).ok;
  if (!Object.values(result.tray).every(Boolean)) throw new Error("Desktop tray behavior smoke failed.");
  if (result.hasNode || result.bots !== 0 || !result.systemVisible) throw new Error("Desktop isolation smoke failed.");
  if (result.health.managerState !== "running" || result.health.healthCards !== 2 || !result.health.codexCheckedAt || !result.codex.includes(result.health.codexVersion) || !result.health.codexVersion || result.health.footer !== "Powered by JKZeng") throw new Error("Desktop system status smoke failed.");
  const report = argument("--smoke-report");
  if (report) {
    await fs.writeFile(report, JSON.stringify(result, null, 2));
    await fs.writeFile(report + ".png", screenshot.toPNG());
    await fs.writeFile(report + ".dark.png", darkScreenshot.toPNG());
    await fs.writeFile(report + ".narrow.png", narrowScreenshot.toPNG());
  }
  console.log("Desktop smoke passed", JSON.stringify(result));
  if (process.argv.includes("--smoke-installer-quit")) {
    const args = [...(app.isPackaged ? [] : [app.getAppPath()]), "--quit-for-update", "--smoke-test", "--smoke-data=" + app.getPath("userData")];
    const child = spawn(process.execPath, args, { windowsHide: true, stdio: "ignore" });
    child.once("error", error => { console.error(error); app.exit(1); });
    setTimeout(() => { console.error("Installer quit IPC timed out"); app.exit(1); }, 10000).unref();
  } else app.quit();
}

if (acquired && !installerQuit) app.whenReady().then(async () => {
  const data = app.getPath("userData");
  const paths = desktopPaths(data, app.isPackaged ? process.resourcesPath : app.getAppPath(), app.isPackaged);
  for (const dir of [data, paths.state, paths.logs, paths.workdir, path.dirname(paths.cli)]) await fs.mkdir(dir, { recursive: true });
  try { await fs.copyFile(paths.bundledCli, paths.cli, 1); } catch (error) { if (error.code !== "EEXIST") throw error; }
  process.chdir(data);
  const config = loadManagerConfig();
  config.manager = { host: "127.0.0.1", port: smoke ? 0 : 3211 };
  config.feishu = { ...config.feishu, appId: "", appSecret: "", cliBin: paths.cli };
  config.cli = { ...config.cli, bin: paths.cli, configDir: path.join(paths.state, "lark-cli-workconfig") };
  config.platformClis = { wecom: { bundledBin: paths.wecom, bundledOnly: true }, dingtalk: { bundledBin: paths.dingtalk, bundledOnly: true } };
  config.skills = { ...config.skills, bundledRoots: [paths.skills], roots: [paths.skills, ...config.skills.roots.filter((root) => !root.endsWith(path.join("build", "runtime", "skills")))] };
  config.codex = { ...config.codex, cliMode: "global", cliBin: paths.codex, model: "", workdir: paths.workdir,
    nativeChats:true, keepLegacyPolicy:true };
  config.runtime = { ...config.runtime, stateDir: paths.state, logDir: paths.logs, managerStateDir: path.join(paths.state, "manager"), botsStateDir: path.join(paths.state, "bots"), feishuAttachmentDir: path.join(paths.state, "attachments"), sessionThreadStorePath: path.join(paths.state, "sessions.json") };
  server = createManagerServer(config,{desktopBridge:true});
  await server.start();
  const origin = "http://127.0.0.1:" + server.getAddress().port;
  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === "clipboard-sanitized-write" && isAppNavigation(_contents.getURL(), origin)));
  session.defaultSession.setPermissionCheckHandler((contents, permission) => permission === "clipboard-sanitized-write" && Boolean(contents) && isAppNavigation(contents.getURL(), origin));
  session.defaultSession.webRequest.onHeadersReceived({ urls: [origin + "/*"] }, (details, callback) => {
    callback({ responseHeaders: { ...details.responseHeaders, "Content-Security-Policy": ["default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' https://cdn.openai.com; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'"] } });
  });
  win = new BrowserWindow({ width: 1440, height: 1000, minWidth: 880, minHeight: 640, show: false, title: "Codex 连接", backgroundColor: "#171717", icon: app.isPackaged ? path.join(process.resourcesPath, "icon.png") : path.join(app.getAppPath(), "build", "icon.png"), webPreferences: { preload: path.join(app.getAppPath(), "electron", "preload.cjs"), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false } });
  // Smoke tests exercise the native bridge without changing Windows login items.
  let simulatedStartup = false;
  const startupApp = smoke ? {
    isPackaged: true,
    getLoginItemSettings: () => ({ openAtLogin: simulatedStartup, executableWillLaunchAtLogin: simulatedStartup,
      launchItems: simulatedStartup ? [{ name: STARTUP_NAME, path: process.execPath, args: [], scope: "user", enabled: true }] : [] }),
    setLoginItemSettings: value => { simulatedStartup = value.openAtLogin; }
  } : app;
  const startupSettings = createStartupSettings({ app: startupApp, ...(smoke ? { env: {} } : {}) });
  removeStartupIpc = registerStartupIpc({ ipcMain, getWindow: () => win, origin, settings: startupSettings });
  removeBridgeIpc = registerBridgeIpc({ipcMain,getWindow:()=>win,origin,bridge:server.desktopBridge,dialog,shell});
  win.webContents.setWindowOpenHandler(({ url }) => { void openExternal(url); return { action: "deny" }; });
  const icon = app.isPackaged ? path.join(process.resourcesPath, process.platform === "win32" ? "icon.ico" : "icon.png") : path.join(app.getAppPath(), "build", process.platform === "win32" ? "icon.ico" : "icon.png");
  tray = createTrayController({
    createTray: image => new Tray(image), buildMenu: items => Menu.buildFromTemplate(items), icon,
    getWindow: () => win, isQuitting: () => quitting, quit: () => app.quit(),
    onHidden: item => {
      if (!smoke && process.platform === "win32") item.displayBalloon({ title: "已在后台运行", content: "机器人服务继续运行。点击托盘图标打开工作台，右键选择“退出”可停止服务。" });
    },
    onError: error => console.error("Desktop tray unavailable", error)
  });
  const hasTray = tray.start();
  win.on("close", event => tray.close(event));
  win.on("minimize", () => tray.hide());
  win.webContents.on("will-navigate", (event, url) => { if (!isAppNavigation(url, origin)) { event.preventDefault(); void openExternal(url); } });
  const login = () => {
    if (loginChild) return;
    loginChild = spawn(paths.codex, ["login"], { windowsHide: true, stdio: "ignore" });
    loginChild.once("error", () => { loginChild = null; void dialog.showMessageBox(win, { type: "error", message: "无法启动 Codex 登录" }); });
    loginChild.once("close", (code) => { loginChild = null; void dialog.showMessageBox(win, { type: code === 0 ? "info" : "warning", message: code === 0 ? "Codex 登录完成" : "Codex 登录未完成，请检查网络并重试" }); });
    void dialog.showMessageBox(win, { message: "请在浏览器中完成 Codex 登录", detail: "官方 Codex CLI 将打开授权页面。不会复制或上传你已有的本机凭据。" });
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "应用", submenu: [{ label: "最小化到托盘", enabled: hasTray, click: () => tray.hide() }, { type: "separator" }, { label: "Codex 登录", click: login }, { label: "打开应用数据目录", click: () => { void shell.openPath(data); } }, { type: "separator" }, { role: "quit", label: "退出" }] },
    { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "视图", submenu: [{ role: "reload", label: "刷新" }, { role: "resetZoom", label: "实际大小" }, { role: "zoomIn", label: "放大" }, { role: "zoomOut", label: "缩小" }, { role: "togglefullscreen", label: "全屏" }] }
  ]));
  win.once("ready-to-show", () => { if (!smoke && shouldShowStartupWindow(process.argv, hasTray)) win.show(); });
  await win.loadURL(origin);
  if (!hasTray && !smoke) void dialog.showMessageBox(win, { type: "warning", message: "系统托盘暂不可用", detail: "关闭窗口将退出应用，不会隐藏到后台。" });
  if (smoke) await smokeTest(paths, origin);
}).catch(async (error) => {
  if (smoke) { const report = argument("--smoke-report"); if (report) await fs.writeFile(report, JSON.stringify({ error: error.message })); }
  else dialog.showErrorBox("应用启动失败", error.message);
  app.exit(1);
});

app.on("window-all-closed", () => app.quit());
const shutdownMessage = (options) => {
  tray?.show();
  return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
};
const shutdown = createShutdownCoordinator({
  inspect: () => server.getShutdownStatus(),
  stop: async () => { quitting = true; loginChild?.kill(); await server.stop(); },
  exit: (code) => { quitting = true; if (code === 0) app.quit(); else app.exit(code); },
  onBlocked: () => shutdownMessage({ type: "warning", message: "仍有任务执行中", detail: "请等待任务或工具更新完成后，再退出或安装更新。服务仍在后台运行。" }),
  onInspectionError: () => shutdownMessage({ type: "warning", message: "暂时无法确认任务状态", detail: "为保护正在执行的任务，应用未退出。请稍后重试。" }),
  onStopError: (error) => console.error("Desktop service cleanup failed", error)
});
app.on("before-quit", (event) => {
  if (quitting || !server) return;
  event.preventDefault();
  void shutdown.request().catch((error) => console.error("Desktop exit request failed", error));
});
