const { app } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");

const profile = process.argv.find(value => value.startsWith("--profile="))?.slice(10);
if (!profile || !path.isAbsolute(profile)) throw new Error("An isolated profile is required");
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
const name = "CodexChatBridgeManager.Test." + randomUUID();
app.setAppUserModelId(name);
const target = process.execPath;
let failure;

app.whenReady().then(async () => {
  const { createStartupSettings, STARTUP_NAME, STARTUP_ARGUMENT } = await import(pathToFileURL(path.join(__dirname, "..", "electron", "startup.js")));
  const native = { isPackaged: true,
    getLoginItemSettings: options => {
      const result = app.getLoginItemSettings(options);
      // Only this randomly named entry belongs to the fixture.
      return { ...result, launchItems: result.launchItems.filter(item => item.name === name).map(item => ({ ...item, name: STARTUP_NAME })) };
    },
    setLoginItemSettings: options => {
      app.setLoginItemSettings({ ...options, name });
      const result = app.getLoginItemSettings({ path: '"' + target + '"', args: [STARTUP_ARGUMENT] });
      if (options.openAtLogin && !result.openAtLogin) throw new Error("Native full-command readback failed");
    }
  };
  const controller = createStartupSettings({ app: native, env: {} });
  try {
    const before = controller.get();
    if (before.configured) throw new Error("Test startup entry unexpectedly exists");
    const enabled = controller.set(true);
    if (!enabled.enabled || !controller.get().configured) throw new Error("Native enable/readback failed");
    const direct = app.getLoginItemSettings({ path: '"' + target + '"', args: [STARTUP_ARGUMENT] });
    const entry = direct.launchItems.find(item => item.name === name);
    if (!entry || !entry.enabled || entry.path !== target || !direct.openAtLogin) throw new Error("Native command line did not round-trip");
    app.setLoginItemSettings({ path: target, name, args: [STARTUP_ARGUMENT], openAtLogin: true, enabled: false });
    if (!controller.get().blockedBySystem || controller.get().enabled) throw new Error("OS disabled state was not detected");
    if (!controller.set(true).enabled) throw new Error("Native re-enable failed");
    if (controller.set(false).configured || controller.get().enabled) throw new Error("Native disable/readback failed");
    console.log(JSON.stringify({ nativeStartupPassed: true, temporaryEntry: name, pathContainsSpaces: target.includes(" "), legacyFlag: direct.openAtLogin, launchItemsReadback: true, disabledStateReadback: true }));
  } finally {
    app.setLoginItemSettings({ name, openAtLogin: false });
    const remaining = app.getLoginItemSettings({ path: '"' + target + '"', args: [STARTUP_ARGUMENT] }).launchItems.some(item => item.name === name);
    if (remaining) throw new Error("Temporary startup entry cleanup failed");
    console.log("Temporary startup entry removed: " + name);
  }
}).catch(error => { failure = error; console.error(error.stack || error.message); }).finally(() => app.exit(failure ? 1 : 0));
