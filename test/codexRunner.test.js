import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCodexRunner } from "../src/codexRunner.js";

async function fixture(t, scenario, policy = {}, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-completion-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const config = { codex: { cliMode: "local", cliBin: process.execPath, localCliPath: path.resolve("test/fixtures/codex-process.mjs"),
    workdir: root, addDirs: [], extraArgs: ["--fixture-scenario", scenario], timeoutMs: scenario === "no-terminal" ? 500 : 5000, ...policy },
    runtime: { logDir: root } };
  return createCodexRunner(config, { completionGraceMs: 40, ...options });
}

test("Codex completed turns return the public answer without waiting for hung process teardown", async (t) => {
  const runner = await fixture(t, "complete-hang");
  const started = Date.now();
  const result = await runner.run({ prompt: "fixture", messageId: "one" });
  assert.equal(result.message, "最终答复：中文🙂");
  assert.equal(result.threadId, "fixture-thread");
  assert.equal(result.terminalEvent, "turn.completed");
  assert.equal(result.cleanupRequested, true);
  assert.ok(Date.now() - started < 4000);
});

test("Codex can use a completed public event when the output file is absent and UTF-8 arrives in split buffers", async (t) => {
  const events = [];
  const runner = await fixture(t, "split-utf8");
  const result = await runner.run({ prompt: "fixture", messageId: "one", onEvent: (event) => events.push(event) });
  assert.equal(result.message, "最终答复：中文🙂");
  assert.equal(result.message.includes("private reasoning"), false);
  assert.equal(events.find((event) => event.item?.type === "agent_message").item.text, result.message);
});

test("Codex never treats a partial public message or failed turn as successful completion", async (t) => {
  const partial = await fixture(t, "no-terminal");
  await assert.rejects(partial.run({ prompt: "fixture", messageId: "partial" }), /timed out/);
  const failed = await fixture(t, "failed");
  await assert.rejects(failed.run({ prompt: "fixture", messageId: "failed" }), (error) => error.details.terminalEvent === "turn.failed");
});

test("Codex normal process exits and legacy output-file completion remain supported", async (t) => {
  for (const scenario of ["normal", "legacy"]) {
    const runner = await fixture(t, scenario);
    const result = await runner.run({ prompt: "fixture", messageId: scenario });
    assert.equal(result.message, "最终答复：中文🙂");
    assert.equal(result.cleanupRequested, false);
  }
});

test("Codex zero total timeout waits for the actual terminal event rather than expiring immediately", async (t) => {
  let elapsed = 0, id = 0;
  const timers = new Map();
  const runner = await fixture(t, "long-running", { timeoutMs: 0, idleTimeoutMs: 1800000 }, {
    watchdog: { now: () => elapsed, timers: { setTimeout(fn, delay) { timers.set(++id, { fn, at: elapsed + delay }); return id; }, clearTimeout(key) { timers.delete(key); } } }
  });
  const result = await runner.run({ prompt: "fixture", messageId: "long", onEvent(event) {
    if (event.type !== "turn.started") return;
    elapsed = 11 * 60000;
    for (const [key, timer] of timers) if (timer.at <= elapsed) { timers.delete(key); timer.fn(); }
  } });
  assert.equal(result.terminalEvent, "turn.completed");
  assert.equal(result.timeoutMs, 0);
  assert.equal(result.message, "最终答复：中文🙂");
  assert.equal(timers.size, 0);
});

test("Codex idle timeout persists its reason and never promotes partial output to success", async (t) => {
  const runner = await fixture(t, "no-terminal", { timeoutMs: 0, idleTimeoutMs: 500 });
  let failure;
  await assert.rejects(runner.run({ prompt: "fixture", messageId: "quiet" }), (error) => {
    failure = error;
    assert.equal(error.details.timeoutType, "idle");
    return true;
  });
  const metadata = JSON.parse(await fs.readFile(failure.details.metadataPath, "utf8"));
  assert.equal(metadata.timeoutType, "idle");
  assert.equal(metadata.timeoutMs, 0);
  assert.equal(metadata.terminalEvent, "");
});

test("Codex stderr progress keeps an otherwise quiet long task alive", async (t) => {
  const runner = await fixture(t, "stderr-progress", { timeoutMs: 0, idleTimeoutMs: 700 });
  const result = await runner.run({ prompt: "fixture", messageId: "stderr" });
  assert.equal(result.terminalEvent, "turn.completed");
  assert.ok(result.durationMs > 1000);
});

test("Codex unlimited tasks still accept explicit cancellation and record it without replay", async (t) => {
  const runner = await fixture(t, "no-terminal", { timeoutMs: 0, idleTimeoutMs: 0 });
  const controller = new AbortController();
  let failure;
  await assert.rejects(runner.run({ prompt: "fixture", messageId: "cancel", signal: controller.signal,
    onEvent(event) { if (event.type === "turn.started") controller.abort(); } }), (error) => {
    failure = error;
    assert.equal(error.details.cancelled, true);
    return true;
  });
  assert.equal(JSON.parse(await fs.readFile(failure.details.metadataPath, "utf8")).cancelled, true);
  await assert.rejects(runner.run({ prompt: "fixture", messageId: "already-cancelled", signal: controller.signal }), /cancelled/);
});
