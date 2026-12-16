import {codexSpawnMessage} from "./pluginCodexExecutable.js";

function unwrapMessage(value) {
  for (let depth = 0; depth < 5; depth++) {
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch { return value.trim(); }
    } else if (value && typeof value === "object") {
      value = value.error?.message ?? value.message ?? value.error;
    } else {
      return "";
    }
  }
  return typeof value === "string" ? value.trim() : "";
}

export function getCodexFailureMessage(details = {}) {
  if (details.launchCode) return codexSpawnMessage(details.launchCode);
  if (details.cancelled) return "任务已取消，未将中间输出标记为完成。";
  const minutes = Math.round((details.limitMs || 0) / 6000) / 10;
  if (details.timeoutType === "idle") return `任务连续 ${minutes} 分钟没有 Codex 进程输出，已停止等待。可在连接的高级设置中延长或关闭“无输出超时”。`;
  if (details.timeoutType === "total") return `任务已达到设置的 ${minutes} 分钟总时限，尚未完成。可在连接的高级设置中延长“任务总时限”，或设为 0 不限时。`;
  // Terminal turn errors explain failure; MCP startup warnings often do not.
  const events = String(details.stdoutTail || "").split(/\r?\n/).reverse();
  for (const type of ["turn.failed", "error"]) {
    for (const line of events) {
      try {
        const event = JSON.parse(line);
        if (event.type !== type) continue;
        const message = unwrapMessage(event.error ?? event.message);
        if (message) return message;
      } catch {
        // Partial JSON and non-event output remain available in the transcript.
      }
    }
  }
  return "";
}
