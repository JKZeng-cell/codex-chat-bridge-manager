import path from "node:path";
import { existsSync } from "node:fs";
import { isAppNavigation } from "./desktop-policy.js";

export const STARTUP_ARGUMENT = "--startup-to-tray";
export const STARTUP_NAME = "io.github.jkzeng.codex-chat-bridge-manager";
export const LEGACY_STARTUP_NAME = "CodexChatBridgeManager";

export function isStartupLaunch(argv) {
  return argv.includes(STARTUP_ARGUMENT);
}

export function shouldShowStartupWindow(argv, hasTray) {
  return !isStartupLaunch(argv) || !hasTray;
}

export function createStartupSettings({ app, platform = process.platform, executable = process.execPath, env = process.env, exists = existsSync }) {
  const portable = Boolean(env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR);
  const target = portable ? env.PORTABLE_EXECUTABLE_FILE : executable;
  let reason = "";
  if (platform !== "win32") reason = "仅支持 Windows 桌面版";
  else if (!app.isPackaged) reason = "请在打包后的桌面应用中设置";
  else if (!target || !path.win32.isAbsolute(target) || !/\.exe$/i.test(target) || /[\r\n\0"]/.test(target) || !exists(target)) reason = "无法确认应用位置，请使用安装版设置";
  const command = { path: target, args: [STARTUP_ARGUMENT] };
  // Electron parses this lookup as a command line, so paths with spaces need quotes.
  const query = { ...command, path: '"' + target + '"' };
  const unavailable = { supported: false, enabled: false, configured: false, blockedBySystem: false, portable, reason };
  function read() {
    const value = app.getLoginItemSettings(query);
    if (!Array.isArray(value.launchItems)) throw new Error("无法读取系统启动项列表");
    const owned = item => item.scope === "user" && typeof item.path === "string"
      && path.win32.normalize(item.path).toLowerCase() === path.win32.normalize(target).toLowerCase();
    const ownEntry = value.launchItems.find(item => item.name === STARTUP_NAME && owned(item));
    const legacyEntry = value.launchItems.find(item => item.name === LEGACY_STARTUP_NAME && owned(item));
    // openAtLogin checks the AppUserModelID and full command line. launchItems.args
    // omits --switches on Windows and cannot verify our startup argument.
    const mainConfigured = Boolean(ownEntry && value.openAtLogin);
    const configured = mainConfigured || Boolean(legacyEntry);
    const enabled = Boolean((mainConfigured && ownEntry.enabled) || legacyEntry?.enabled);
    return { ownEntry, legacyEntry, mainConfigured, state: { supported: true, configured, enabled, blockedBySystem: configured && !enabled, portable, reason: "" } };
  }
  function get() {
    return reason ? { ...unavailable } : read().state;
  }
  function set(enabled) {
    if (typeof enabled !== "boolean") throw new TypeError("启动设置必须为布尔值");
    if (reason) throw new Error(reason);
    const before = read();
    app.setLoginItemSettings({ ...command, name: STARTUP_NAME, openAtLogin: enabled, enabled });
    if (enabled && !read().mainConfigured) throw new Error("启动设置未保存，请重试或检查系统权限");
    if (before.legacyEntry) app.setLoginItemSettings({ name: LEGACY_STARTUP_NAME, openAtLogin: false });
    const after = read();
    if ((enabled ? !after.mainConfigured : Boolean(after.ownEntry)) || after.legacyEntry) throw new Error("启动设置未保存，请重试或检查系统权限");
    return after.state;
  }
  return { get, set };
}

export function registerStartupIpc({ ipcMain, getWindow, origin, settings }) {
  function guard(event) {
    const contents = getWindow()?.webContents;
    if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame || !isAppNavigation(event.senderFrame?.url, origin)) throw new Error("不允许访问桌面设置");
  }
  ipcMain.handle("desktop:startup:get", event => { guard(event); return settings.get(); });
  ipcMain.handle("desktop:startup:set", (event, enabled) => { guard(event); return settings.set(enabled); });
  return () => {
    ipcMain.removeHandler("desktop:startup:get");
    ipcMain.removeHandler("desktop:startup:set");
  };
}
