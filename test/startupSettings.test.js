import test from "node:test";
import assert from "node:assert/strict";
import { setupStartupSettings } from "../src/public/startupSettings.js";

const off = { supported: true, enabled: false, configured: false };
const on = { supported: true, enabled: true, configured: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(bridge) {
  const nodes = Object.fromEntries(["startup-enabled", "startup-status", "startup-row", "refresh-startup"].map(id => [id, { checked: false, disabled: true, textContent: "", classList: { toggle() {} }, setAttribute() {}, addEventListener(name, fn) { this[name] = fn; } }]));
  const toasts = [];
  const controls = setupStartupSettings({ $: id => nodes[id], bridge, showToast: (...args) => toasts.push(args) });
  return { input: nodes["startup-enabled"], message: nodes["startup-status"], toasts, controls };
}

test("browser startup controls are unavailable and never pretend to save a local preference", async () => {
  const { input, message } = setup(null);
  await tick();
  assert.equal(input.disabled, true);
  assert.equal(input.checked, false);
  assert.match(message.textContent, /浏览器版不支持/);
});

test("startup UI reads without writes, disables pending toggles and applies returned state", async () => {
  let finish;
  const writes = [];
  const { input, message, toasts, controls } = setup({ getStartup: async () => off, setStartup: enabled => { writes.push(enabled); return new Promise(resolve => { finish = resolve; }); } });
  await tick();
  assert.equal(input.disabled, false);
  assert.deepEqual(writes, []);
  input.checked = true;
  const pending = input.change();
  assert.equal(input.disabled, true);
  assert.match(message.textContent, /正在保存/);
  await controls.refresh();
  await input.change();
  assert.deepEqual(writes, [true]);
  finish(on);
  await pending;
  assert.equal(input.checked, true);
  assert.equal(input.disabled, false);
  assert.deepEqual(toasts, [["已开启开机自启动"]]);
});

test("startup UI can turn login startup off", async () => {
  const writes = [];
  const { input, message } = setup({ getStartup: async () => on, setStartup: async enabled => { writes.push(enabled); return off; } });
  await tick();
  input.checked = false;
  await input.change();
  assert.deepEqual(writes, [false]);
  assert.equal(input.checked, false);
  assert.match(message.textContent, /未开启/);
});

test("failed startup writes roll back and reread the real OS state", async () => {
  let reads = 0;
  const { input, toasts } = setup({ getStartup: async () => { reads++; return off; }, setStartup: async () => { throw new Error("denied"); } });
  await tick();
  input.checked = true;
  await input.change();
  assert.equal(reads, 2);
  assert.equal(input.checked, false);
  assert.equal(input.disabled, false);
  assert.equal(toasts[0][1], true);
});

test("OS-disabled login items show a warning rather than a success toast", async () => {
  const blocked = { ...off, configured: true, blockedBySystem: true };
  const { input, message, toasts } = setup({ getStartup: async () => blocked, setStartup: async () => blocked });
  await tick();
  assert.match(message.textContent, /Windows 禁用/);
  assert.equal(input.checked, false);
  input.checked = true;
  await input.change();
  assert.equal(input.checked, false);
  assert.equal(toasts[0][1], true);
});

test("a startup read failure disables editing until an explicit successful refresh", async () => {
  let fail = true;
  const { input, message, controls } = setup({ getStartup: async () => { if (fail) throw new Error("read failed"); return on; }, setStartup() {} });
  await tick();
  assert.equal(input.disabled, true);
  assert.match(message.textContent, /无法读取/);
  fail = false;
  await controls.refresh();
  assert.equal(input.disabled, false);
  assert.equal(input.checked, true);
});

test("stale read responses cannot overwrite a newer startup state", async () => {
  const reads = [];
  const { input, controls } = setup({ getStartup: () => new Promise(resolve => reads.push(resolve)), setStartup() {} });
  const refresh = controls.refresh();
  reads[1](on);
  await refresh;
  reads[0](off);
  await tick();
  assert.equal(input.checked, true);
});
