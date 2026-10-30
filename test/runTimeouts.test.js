import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRunWatchdog, timeoutMs, timeoutMinutes, resolveBotTimeouts, DEFAULT_IDLE_TIMEOUT_MS } from "../src/runTimeouts.js";
import { loadManagerConfig, buildRuntimeConfigFromBot } from "../src/config.js";
import { createBotStore } from "../src/botStore.js";
import { getCodexFailureMessage } from "../src/codexErrors.js";
import { fillTaskTimeouts, readTaskTimeouts, describeTimeoutFailure } from "../src/public/taskTimeouts.js";

function clock() {
  let time = 0, id = 0;
  const pending = new Map();
  return {
    now: () => time,
    timers: { setTimeout(fn, delay) { assert.ok(delay > 0); pending.set(++id, { fn, at: time + delay }); return id; }, clearTimeout(key) { pending.delete(key); } },
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const next = [...pending.entries()].filter(([, value]) => value.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        pending.delete(next[0]); time = next[1].at; next[1].fn();
      }
      time = end;
    },
    pending
  };
}

test("default task watchdog survives ten minutes and hours of continued progress without a total deadline", () => {
  const c = clock(), failures = [];
  const watchdog = createRunWatchdog({}, { ...c, onTimeout: (detail) => failures.push(detail) });
  for (let i = 0; i < 12; i++) { c.advance(11 * 60000); watchdog.activity(); }
  assert.deepEqual(failures, []);
  c.advance(DEFAULT_IDLE_TIMEOUT_MS - 1);
  assert.deepEqual(failures, []);
  c.advance(1);
  assert.equal(failures[0].timeoutType, "idle");
  assert.equal(failures[0].idleForMs, DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(c.pending.size, 0);
});

test("a configured total deadline does not reset with activity and zero disables both deadlines", () => {
  const c = clock(), failures = [];
  const watchdog = createRunWatchdog({ timeoutMs: 600000, idleTimeoutMs: 1800000 }, { ...c, onTimeout: (detail) => failures.push(detail) });
  for (let i = 0; i < 9; i++) { c.advance(60000); watchdog.activity(); }
  c.advance(60000);
  assert.equal(failures[0].timeoutType, "total");
  assert.equal(failures[0].limitMs, 600000);
  assert.equal(c.pending.size, 0);
  const unlimited = createRunWatchdog({ timeoutMs: 0, idleTimeoutMs: 0 }, { ...c, onTimeout() { assert.fail("Unlimited task expired"); } });
  c.advance(7 * 24 * 60 * 60000);
  assert.equal(c.pending.size, 0);
  unlimited.stop();
});

test("watchdog cleanup cancels both timers and later activity cannot revive them", () => {
  const c = clock();
  const watchdog = createRunWatchdog({ timeoutMs: 100, idleTimeoutMs: 50 }, { ...c, onTimeout() { assert.fail("Stopped timer fired"); } });
  assert.equal(c.pending.size, 2);
  watchdog.stop(); watchdog.stop(); watchdog.activity(); c.advance(1000);
  assert.equal(c.pending.size, 0);
});

test("timeout validation rejects negative, infinite, fractional and overflowing timer values", () => {
  for (const value of [-1, Infinity, NaN, 1.5, 2147483648, false, {}, []]) assert.throws(() => timeoutMs(value, 0));
  for (const value of [-1, Infinity, NaN, 0.5, 10081, false, {}]) assert.throws(() => timeoutMinutes(value));
  assert.equal(timeoutMinutes(""), null);
  assert.equal(timeoutMinutes("0"), 0);
  assert.equal(timeoutMs(undefined, 1800000), 1800000);
});

test("legacy environment limits are respected while a bot can override them with zero", () => {
  const old = { total: process.env.CODEX_TIMEOUT_MS, idle: process.env.CODEX_IDLE_TIMEOUT_MS };
  try {
    delete process.env.CODEX_TIMEOUT_MS; delete process.env.CODEX_IDLE_TIMEOUT_MS;
    let config = loadManagerConfig();
    assert.equal(config.codex.timeoutMs, 0);
    assert.equal(config.codex.idleTimeoutMs, 1800000);
    process.env.CODEX_TIMEOUT_MS = "600000";
    process.env.CODEX_IDLE_TIMEOUT_MS = "900000";
    config = loadManagerConfig();
    const bot = { id: "one", name: "Fixture", appId: "fixture", appSecret: "fixture" };
    assert.equal(buildRuntimeConfigFromBot(bot, config).codex.timeoutMs, 600000);
    const custom = buildRuntimeConfigFromBot({ ...bot, taskTimeoutMinutes: 0, idleTimeoutMinutes: 60 }, config);
    assert.equal(custom.codex.timeoutMs, 0);
    assert.equal(custom.codex.idleTimeoutMs, 3600000);
    assert.deepEqual(resolveBotTimeouts({ taskTimeoutMinutes: null }, config.codex), { timeoutMs: 600000, idleTimeoutMs: 900000 });
  } finally {
    for (const [key, value] of [["CODEX_TIMEOUT_MS", old.total], ["CODEX_IDLE_TIMEOUT_MS", old.idle]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("bot timeouts persist, inherit explicitly, survive partial updates and remain isolated", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bot-timeout-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = createBotStore(path.join(dir, "bots.json"));
  await store.save({ id: "one", name: "One", appId: "one", appSecret: "fixture", taskTimeoutMinutes: 0, idleTimeoutMinutes: 60 });
  await store.save({ id: "two", name: "Two", appId: "two", appSecret: "fixture", taskTimeoutMinutes: 90 });
  const updated = await store.save({ id: "one", name: "Changed" });
  assert.equal(updated.taskTimeoutMinutes, 0);
  assert.equal(updated.idleTimeoutMinutes, 60);
  assert.equal((await store.get("two")).taskTimeoutMinutes, 90);
  assert.equal((await store.save({ id: "one", taskTimeoutMinutes: null })).taskTimeoutMinutes, null);
  await assert.rejects(store.save({ id: "one", idleTimeoutMinutes: -1 }));
  assert.equal((await store.get("one")).idleTimeoutMinutes, 60);
});

test("timeout form roundtrips zero, defaults and drafts without converting inherit into unlimited", () => {
  const fields = new Map(["taskTimeoutMinutes", "idleTimeoutMinutes"].map((name) => [name, {}]));
  const form = { elements: { namedItem: (name) => fields.get(name) } };
  fillTaskTimeouts(form, { taskTimeoutMinutes: 0, idleTimeoutMinutes: "60" }, { taskTimeoutMinutes: 10, idleTimeoutMinutes: 30 });
  assert.equal(fields.get("taskTimeoutMinutes").value, 0);
  assert.equal(fields.get("idleTimeoutMinutes").value, "60");
  assert.equal(fields.get("taskTimeoutMinutes").placeholder, "默认 10 分钟");
  assert.deepEqual(readTaskTimeouts({ taskTimeoutMinutes: "0", idleTimeoutMinutes: "60" }), { taskTimeoutMinutes: 0, idleTimeoutMinutes: 60 });
  fillTaskTimeouts(form, {});
  assert.equal(fields.get("taskTimeoutMinutes").value, "");
  assert.deepEqual(readTaskTimeouts({ taskTimeoutMinutes: "", idleTimeoutMinutes: "" }), { taskTimeoutMinutes: null, idleTimeoutMinutes: null });
});

test("timeout and cancellation reasons take priority over initialization warnings", () => {
  const noise = { stdoutTail: '{"type":"error","message":"private initialization warning"}' };
  for (const type of ["idle", "total"]) {
    const message = getCodexFailureMessage({ ...noise, timeoutType: type, limitMs: 1800000 });
    assert.ok(!message.includes("private"));
    assert.ok(describeTimeoutFailure(message));
  }
  assert.match(getCodexFailureMessage({ ...noise, cancelled: true }), /任务已取消/);
  assert.ok(describeTimeoutFailure("Codex execution timed out"));
});
