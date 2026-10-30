export const DEFAULT_TASK_TIMEOUT_MS = 0;
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_TIMEOUT_MINUTES = 7 * 24 * 60;

export function timeoutMs(value, fallback, label = "任务超时") {
  if (value == null || (typeof value === "string" && !value.trim())) return fallback;
  if (!["number", "string"].includes(typeof value)) throw new Error(`${label}必须是有效毫秒数`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > MAX_TIMEOUT_MINUTES * 60000) {
    throw new Error(`${label}必须在 0 到 ${MAX_TIMEOUT_MINUTES * 60000} 毫秒之间`);
  }
  return result;
}

export function timeoutMinutes(value, label = "任务超时") {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  if (!["number", "string"].includes(typeof value)) throw new Error(`${label}必须是有效分钟数`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > MAX_TIMEOUT_MINUTES) {
    throw new Error(`${label}必须是 0 到 ${MAX_TIMEOUT_MINUTES} 的整数分钟`);
  }
  return result;
}

export function resolveBotTimeouts(bot, defaults = {}) {
  const total = timeoutMinutes(bot.taskTimeoutMinutes, "任务总时限");
  const idle = timeoutMinutes(bot.idleTimeoutMinutes, "无输出超时");
  return {
    timeoutMs: total == null ? timeoutMs(defaults.timeoutMs, DEFAULT_TASK_TIMEOUT_MS) : total * 60000,
    idleTimeoutMs: idle == null ? timeoutMs(defaults.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS) : idle * 60000
  };
}

export function createRunWatchdog(policy, options = {}) {
  const totalMs = timeoutMs(policy.timeoutMs, DEFAULT_TASK_TIMEOUT_MS);
  const idleMs = timeoutMs(policy.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const now = options.now || (() => performance.now());
  const timers = options.timers || { setTimeout, clearTimeout };
  const startedAt = now();
  let lastActivityAt = startedAt;
  let active = true;
  let totalTimer;
  let idleTimer;
  const stop = () => {
    active = false;
    timers.clearTimeout(totalTimer);
    timers.clearTimeout(idleTimer);
  };
  const expire = (type, limitMs) => {
    if (!active) return;
    stop();
    options.onTimeout?.({ timeoutType: type, limitMs, elapsedMs: now() - startedAt, idleForMs: now() - lastActivityAt });
  };
  const checkIdle = () => {
    if (!active) return;
    const remaining = idleMs - (now() - lastActivityAt);
    if (remaining <= 0) expire("idle", idleMs);
    else { idleTimer = timers.setTimeout(checkIdle, remaining); idleTimer.unref?.(); }
  };
  // Zero disables a deadline; passing zero to setTimeout would fire immediately.
  if (totalMs > 0) { totalTimer = timers.setTimeout(() => expire("total", totalMs), totalMs); totalTimer.unref?.(); }
  if (idleMs > 0) { idleTimer = timers.setTimeout(checkIdle, idleMs); idleTimer.unref?.(); }
  return { activity() { if (active) lastActivityAt = now(); }, stop };
}
