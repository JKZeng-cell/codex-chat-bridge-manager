import { randomUUID } from "node:crypto";

function consentError(code) {
  const messages = {
    declined: "此次操作未获允许，未执行。",
    cancelled: "确认已取消，未执行操作。",
    timeout: "等待 Codex 确认超时，未执行操作。",
    unavailable: "此视图未能显示 Codex 确认框，未执行操作。请在支持确认的 Codex 对话中重试。",
    invalid: "Codex 没有返回有效的确认结果，未执行操作。"
  };
  return Object.assign(new Error(messages[code]), {consent:code});
}
export async function requestConsent(message, {signal, capabilities, version, pending, send, timeoutMs = 90000}) {
  const elicit = capabilities?.elicitation;
  if (!elicit || (!elicit.form && Object.keys(elicit).length) || !["2025-11-25", "2025-06-18"].includes(version)) {
    throw consentError("unavailable");
  }
  if (signal.aborted) throw consentError("cancelled");
  return new Promise((resolve, reject) => {
    const id = "consent-" + randomUUID();
    function finish(reply, reason) {
      clearTimeout(timer); pending.delete(id); signal.removeEventListener("abort", cancel);
      if (reason || reply?.error) return reject(consentError(reason || "unavailable"));
      const {action, content} = reply?.result || {};
      if (action === "decline" || action === "cancel") return reject(consentError(action === "decline" ? "declined" : "cancelled"));
      // The host's Allow button is the decision. A confirmation-only form has no fields to return.
      const empty = content == null || (typeof content === "object" && !Array.isArray(content) && !Object.keys(content).length);
      if (action === "accept" && (empty || (content?.approve === true && Object.keys(content).length === 1))) return resolve();
      reject(consentError("invalid"));
    }
    const cancel = () => finish(null, "cancelled");
    const timer = setTimeout(() => finish(null, "timeout"), timeoutMs);
    signal.addEventListener("abort", cancel, { once: true });
    pending.set(id, finish);
    send({ id, method: "elicitation/create", params: {
      ...(version === "2025-11-25" ? { mode: "form" } : {}), message,
      requestedSchema: { type: "object", properties: {} }
    } });
  });
}
