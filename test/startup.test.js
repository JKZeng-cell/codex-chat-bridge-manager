import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createStartupSettings, registerStartupIpc, STARTUP_ARGUMENT, STARTUP_NAME, LEGACY_STARTUP_NAME, isStartupLaunch, shouldShowStartupWindow } from "../electron/startup.js";

function setup(options = {}) {
  const target = options.executable || "C:\\Program Files\\Bridge\\Bridge.exe";
  const entry = { name: STARTUP_NAME, path: options.env?.PORTABLE_EXECUTABLE_FILE || target, args: [STARTUP_ARGUMENT], scope: "user", enabled: true };
  let native = { openAtLogin: false, executableWillLaunchAtLogin: false, launchItems: [] };
  const reads = [], writes = [];
  const app = {
    isPackaged: true,
    getLoginItemSettings(query) { reads.push(query); return native; },
    setLoginItemSettings(value) {
      writes.push(value);
      if (value.name === LEGACY_STARTUP_NAME) {
        native = { ...native, launchItems: native.launchItems.filter(item => item.name !== LEGACY_STARTUP_NAME) };
      } else {
        native = { openAtLogin: value.openAtLogin, executableWillLaunchAtLogin: value.enabled, launchItems: [...(value.openAtLogin ? [{ ...entry, path: value.path, args: [], enabled: value.enabled }] : []), ...native.launchItems.filter(item => item.name === LEGACY_STARTUP_NAME)] };
      }
    },
    ...options.app
  };
  const settings = createStartupSettings({ app, platform: "win32", executable: "C:\\Program Files\\Bridge\\Bridge.exe", env: {}, exists: () => true, ...options, app });
  return { settings, reads, writes, entry, native: value => { native = value; } };
}

test("startup reads never create login items; enabling and disabling use matching paths and args", () => {
  const { settings, reads, writes } = setup();
  assert.equal(settings.get().enabled, false);
  assert.deepEqual(writes, []);
  assert.equal(settings.set(true).enabled, true);
  assert.equal(settings.set(false).configured, false);
  assert.deepEqual(writes, [true, false].map(enabled => ({ path: "C:\\Program Files\\Bridge\\Bridge.exe", args: [STARTUP_ARGUMENT], name: STARTUP_NAME, enabled, openAtLogin: enabled })));
  for (const query of reads) assert.deepEqual(query, { path: '"' + writes[0].path + '"', args: [STARTUP_ARGUMENT] });
});

test("startup distinguishes its OS-disabled entry from another enabled entry for the same exe", () => {
  const { settings, native, entry } = setup();
  native({ openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [{ ...entry, enabled: false }, { ...entry, name: "Other", enabled: true }] });
  assert.equal(settings.get().enabled, false);
  assert.equal(settings.get().blockedBySystem, true);
  assert.equal(settings.get().configured, true);
  assert.equal(settings.set(true).enabled, true);
});

test("full-command readback must match the explicit app identity; launchItems omits switches", () => {
  const { settings, native, entry } = setup();
  native({ openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [{ ...entry, args: [] }] });
  assert.equal(settings.get().configured, true);
  assert.equal(settings.get().enabled, true);
  native({ openAtLogin: false, executableWillLaunchAtLogin: true, launchItems: [entry] });
  assert.equal(settings.get().configured, false);
  native({ openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [] });
  assert.equal(settings.get().configured, false);
});

test("foreign scope, names, executables and arguments cannot masquerade as our startup entry", () => {
  const { settings, native, entry } = setup();
  for (const item of [{ ...entry, scope: "machine" }, { ...entry, name: "Other" }, { ...entry, path: "C:\\other.exe" }]) {
    native({ openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [item] });
    assert.equal(settings.get().configured, false);
  }
  native({ openAtLogin: true, launchItems: [{ ...entry, path: entry.path.toUpperCase() }] });
  assert.equal(settings.get().enabled, true);
  native({ openAtLogin: true });
  assert.throws(() => settings.get(), /无法读取/);
});

test("legacy startup entries are read without writes and migrate only after a verified enable", () => {
  const { settings, native, entry, writes } = setup();
  native({ openAtLogin: false, launchItems: [{ ...entry, name: LEGACY_STARTUP_NAME }] });
  assert.equal(settings.get().enabled, true);
  assert.deepEqual(writes, []);
  assert.equal(settings.set(true).enabled, true);
  assert.deepEqual(writes.map(item => item.name), [STARTUP_NAME, LEGACY_STARTUP_NAME]);
  assert.equal(settings.get().enabled, true);
});

test("disabling removes an owned legacy entry but leaves entries for other paths untouched", () => {
  const { settings, native, entry, writes } = setup();
  native({ openAtLogin: false, launchItems: [{ ...entry, name: LEGACY_STARTUP_NAME }] });
  assert.equal(settings.set(false).configured, false);
  assert.deepEqual(writes.map(item => item.name), [STARTUP_NAME, LEGACY_STARTUP_NAME]);
  writes.length = 0;
  native({ openAtLogin: false, launchItems: [{ ...entry, path: "C:\\other.exe", name: LEGACY_STARTUP_NAME }] });
  settings.set(false);
  assert.deepEqual(writes.map(item => item.name), [STARTUP_NAME]);
});

test("a failed new write cannot be masked by a still-enabled legacy entry", () => {
  const fixture = setup({ app: { setLoginItemSettings() {} } });
  fixture.native({ openAtLogin: false, launchItems: [{ ...fixture.entry, name: LEGACY_STARTUP_NAME }] });
  assert.throws(() => fixture.settings.set(true), /未保存/);
});

test("unsupported platforms and development builds never touch OS login settings", () => {
  for (const options of [{ platform: "linux" }, { platform: "darwin" }, { app: { isPackaged: false } }, { executable: "relative.exe" }, { exists: () => false }]) {
    const { settings, reads, writes } = setup(options);
    assert.equal(settings.get().supported, false);
    assert.throws(() => settings.set(true));
    assert.deepEqual([reads, writes], [[], []]);
  }
});

test("portable startup uses the outer launcher, not the temporary extracted executable", () => {
  const { settings, writes } = setup({ env: { PORTABLE_EXECUTABLE_DIR: "D:\\My Apps", PORTABLE_EXECUTABLE_FILE: "D:\\My Apps\\Bridge Portable.exe" }, executable: "C:\\Temp\\extract\\Bridge.exe" });
  assert.equal(settings.set(true).portable, true);
  assert.equal(writes[0].path, "D:\\My Apps\\Bridge Portable.exe");
  for (const env of [{ PORTABLE_EXECUTABLE_DIR: "D:\\Apps" }, { PORTABLE_EXECUTABLE_FILE: "relative.exe" }, { PORTABLE_EXECUTABLE_FILE: 'D:\\bad".exe' }, { PORTABLE_EXECUTABLE_FILE: "D:\\bad\n.exe" }]) {
    const bad = setup({ env });
    assert.equal(bad.settings.get().supported, false);
    assert.throws(() => bad.settings.set(true));
    assert.equal(bad.writes.length, 0);
  }
});

test("startup rejects non-boolean writes, native failures and silently ignored settings", () => {
  const { settings, writes } = setup();
  for (const value of [undefined, null, 1, "true", {}, []]) assert.throws(() => settings.set(value), TypeError);
  assert.equal(writes.length, 0);
  assert.throws(() => setup({ app: { setLoginItemSettings() {} } }).settings.set(true), /未保存/);
  assert.throws(() => setup({ app: { getLoginItemSettings() { throw new Error("read failed"); } } }).settings.get(), /read failed/);
  assert.throws(() => setup({ app: { setLoginItemSettings() { throw new Error("denied"); } } }).settings.set(true), /denied/);
});

test("startup IPC is restricted to the workbench main frame and exposes no executable arguments", () => {
  const handlers = new Map(), removed = [];
  const frame = { url: "http://127.0.0.1:3211/" };
  const contents = { mainFrame: frame };
  const { settings, writes } = setup();
  const cleanup = registerStartupIpc({ ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => removed.push(name) }, getWindow: () => ({ webContents: contents }), origin: "http://127.0.0.1:3211", settings });
  const get = handlers.get("desktop:startup:get"), set = handlers.get("desktop:startup:set");
  const event = { sender: contents, senderFrame: frame };
  assert.equal(get(event).enabled, false);
  for (const bad of [{ sender: {}, senderFrame: frame }, { sender: contents, senderFrame: { ...frame } }]) {
    assert.throws(() => get(bad), /不允许/);
    assert.throws(() => set(bad, true), /不允许/);
  }
  frame.url = "https://example.invalid/";
  assert.throws(() => set(event, true), /不允许/);
  frame.url = "http://127.0.0.1:3211/";
  assert.throws(() => set(event, { path: "C:\\other.exe", enabled: true }), TypeError);
  assert.equal(writes.length, 0);
  assert.equal(set(event, true).enabled, true);
  cleanup();
  assert.deepEqual(removed, ["desktop:startup:get", "desktop:startup:set"]);
});

test("startup launches stay in tray, normal launches and missing trays show the window", () => {
  assert.equal(isStartupLaunch([STARTUP_ARGUMENT]), true);
  assert.equal(isStartupLaunch([STARTUP_ARGUMENT + "=false"]), false);
  assert.equal(shouldShowStartupWindow([STARTUP_ARGUMENT], true), false);
  assert.equal(shouldShowStartupWindow([STARTUP_ARGUMENT], false), true);
  assert.equal(shouldShowStartupWindow([], true), true);
});

test("desktop settings bridge preserves sandbox and exposes only bounded startup operations", () => {
  const preload = readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8");
  const main = readFileSync(new URL("../electron/main.js", import.meta.url), "utf8");
  assert.match(main, /contextIsolation: true, sandbox: true/);
  assert.match(main, /nodeIntegration: false/);
  assert.match(main, /app\.setAppUserModelId\(STARTUP_NAME\)/);
  assert.equal(JSON.parse(readFileSync(new URL("../electron-builder.json", import.meta.url))).appId, STARTUP_NAME);
  assert.match(preload, /getStartup: \(\) => ipcRenderer.invoke\("desktop:startup:get"\)/);
  assert.match(preload, /setStartup: enabled => ipcRenderer.invoke\("desktop:startup:set", enabled\)/);
  assert.doesNotMatch(preload, /exposeInMainWorld\("ipcRenderer"|\.send\(/);
});
