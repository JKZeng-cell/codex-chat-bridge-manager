export const timeoutFields = ["taskTimeoutMinutes", "idleTimeoutMinutes"];

export function fillTaskTimeouts(form, data, defaults = {}) {
  for (const name of timeoutFields) {
    const field = form.elements.namedItem(name);
    field.value = data[name] ?? "";
    field.placeholder = defaults[name] == null ? "留空跟随默认" : defaults[name] === 0 ? "默认不限时" : `默认 ${defaults[name]} 分钟`;
  }
}

export function readTaskTimeouts(data) {
  return Object.fromEntries(timeoutFields.map((name) => [name, data[name] == null || String(data[name]).trim() === "" ? null : Number(data[name])]));
}

export function describeTimeoutFailure(value) {
  const text = String(value || "");
  if (/无输出超时|configured idle limit/.test(text)) return "长时间未收到 Codex 输出。可在连接的高级设置中延长或关闭“无输出超时”。";
  if (/任务总时限|configured total task limit/.test(text)) return "任务达到设定的总时限，尚未完成。可延长时限，或设为 0 不限时。";
  if (/execution cancelled|任务已取消/.test(text)) return "任务已取消，中间输出不代表执行完成。";
  if (/Codex execution timed out/.test(text)) return "任务等待超时。可在连接的高级设置中调整等待时限，新设置不会自动重试旧任务。";
  return "";
}
