import { randomBytes } from "node:crypto";
import { createRunWatchdog } from "./runTimeouts.js";

export class RemoteError extends Error {}
export const isAnswer = item => item?.type === "agentMessage" && item.phase !== "commentary";

// Approval is for exactly one displayed command. No permanent grants, hidden
// edits, secret input, policy amendments or network permission changes.
function interaction(method, p) {
  if (method === "item/commandExecution/requestApproval") {
    if (!p.command || !p.cwd || p.kind !== "command" || p.networkApprovalContext || p.additionalPermissions ||
        (p.availableDecisions && !p.availableDecisions.includes("accept"))) return null;
    return {
      text: "Codex 请求执行一次命令\n目录：" + p.cwd + "\n命令：" + p.command + (p.reason ? "\n理由：" + p.reason : ""),
      hint: "/approve ", accept: () => ({ decision: "accept" }), decline: { decision: "decline" }
    };
  }
  if (method === "item/tool/requestUserInput" && p.questions?.length === 1 && !p.questions[0].isSecret) {
    const q = p.questions[0];
    return {
      text: "Codex 需要你补充：" + q.question + (q.options || []).map(o => "\n" + o.label + "：" + o.description).join(""),
      hint: "/answer ", accept: value => ({ answers: { [q.id]: { answers: [value] } } }), decline: { answers: {} }
    };
  }
  return null;
}

export async function runRemoteTurn({ rpc, events, threadId, input, job, policy, onEvent, reply }) {
  if (job.cancelled) throw new RemoteError("已取消，未提交任务。");
  let turnId, stopped, finished = false, early = [], pending, blocked = false;
  const answers = new Map(), fragments = new Map();
  let finish;
  const completion = new Promise(resolve => { finish = resolve; });
  let confirmStart;
  const started = new Promise(resolve => { confirmStart = resolve; });
  function settle(value) {
    if (finished) return;
    finished = true;
    pending?.cancel();
    finish(value);
  }
  function interrupt(reason) {
    if (finished || stopped) return;
    stopped = reason;
    pending?.cancel();
    if (turnId) sendInterrupt();
  }
  function sendInterrupt() {
    void rpc("turn/interrupt", { threadId, turnId }).catch(() => settle(new RemoteError("未确认停止，请检查电脑上的会话。")));
    stopTimer = setTimeout(() => settle(new RemoteError("停止确认超时，请检查电脑上的会话。")), 12000);
  }
  let stopTimer;
  job.stop = () => interrupt("已停止本次任务。");
  const watchdog = createRunWatchdog(policy, {
    onTimeout: ({ timeoutType }) => interrupt(timeoutType === "idle" ? "长时间没有输出，任务已停止。" : "达到任务时限，任务已停止。")
  });
  events.closed = () => settle(new RemoteError("Codex 连接中断，请用 /history 检查任务进度。不会自动重发。"));
  events.request = async (method, p) => {
    if (p?.threadId !== threadId || !p.turnId) return null;
    // An app-server may emit a request before replying to turn/start. Wait
    // for the RPC's actual turn ID; a notification cannot authorize itself.
    if (!turnId) await started;
    if (!turnId || finished || stopped || p?.threadId !== threadId || p.turnId !== turnId) return null;
    watchdog.activity();
    const spec = interaction(method, p);
    if (pending || !spec || Buffer.byteLength(spec.text) > 1200 || /[\u0000-\u0009\u000b-\u001f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(spec.text)) {
      blocked = true;
      return spec?.decline ?? (method.endsWith("/requestApproval") ? { decision: "decline" } : null);
    }
    const code = randomBytes(6).toString("hex");
    return new Promise(resolve => {
      const respond = result => {
        if (pending?.code !== code) return;
        clearTimeout(timer);
        pending = job.pending = null;
        watchdog.activity();
        if (!finished && !stopped) onEvent({type:"input.resolved"});
        resolve(result);
      };
      const cancel = () => respond(spec.decline);
      const timer = setTimeout(cancel, 120000);
      pending = job.pending = { code, cancel, respond(action, value) {
        if (action === "deny") cancel();
        else if (spec.hint === "/" + action + " " && (action === "answer" ? value : !value)) respond(spec.accept(value));
        else return false;
        return true;
      } };
      const question = spec.text + "\n\n2 分钟内回复 " + spec.hint + code + (method.endsWith("requestUserInput") ? " 答案" : "") +
        " 或 /deny " + code + "，超时不授权。";
      onEvent({type:"input.requested"});
      void Promise.resolve().then(() => pending?.code === code && reply(question)).catch(() => {
        if (pending?.code === code) { blocked = true; cancel(); }
      });
    });
  };
  const record = item => {
    if (!isAnswer(item) || !item.text || answers.get(item.id) === item.text) return;
    answers.set(item.id, item.text);
    onEvent({ type: "item.completed", item: { id: item.id, type: "agent_message", text: item.text } });
  };
  events.notify = (method, p) => {
    if (finished || p?.threadId !== threadId) return;
    const id = p.turnId || p.turn?.id;
    if (!turnId) {
      if (early.length < 128 || method === "turn/completed") early.push([method, p]);
      return;
    }
    if (id !== turnId) return;
    watchdog.activity();
    if ((method === "item/started" || method === "item/completed") && p.item?.type !== "agentMessage") {
      // Report only the kind of work. Never forward tool payloads or reasoning.
      onEvent({type:method === "item/started" ? "item.started" : "item.completed", item:{type:p.item?.type}});
    }
    if (method === "item/started" && isAnswer(p.item)) fragments.set(p.item.id, "");
    if (method === "item/agentMessage/delta" && fragments.has(p.itemId)) {
      const text = fragments.get(p.itemId) + p.delta;
      fragments.set(p.itemId, text);
      onEvent({ type: "item.updated", item: { id: p.itemId, type: "agent_message", text } });
    }
    if (method === "item/completed") record(p.item);
    if (method !== "turn/completed") return;
    if (p.turn.status === "interrupted") return settle(new RemoteError(stopped || "任务已中断。"));
    if (p.turn.status !== "completed") return settle(new RemoteError("本次任务未完成，请在电脑上查看该会话。"));
    for (const item of p.turn.items || []) record(item);
    const text = [...answers.values()].join("\n\n");
    settle((text || "本轮没有文字回复，请在电脑上查看结果。") + (blocked ? "\n有交互未获授权，请在电脑上确认。" : ""));
  };
  try {
    const result = await rpc("turn/start", { threadId, input });
    turnId = result.turn?.id;
    if (!turnId) throw new RemoteError("Codex 未确认任务编号，请检查会话后再试。");
    onEvent({type:"turn.started"});
    confirmStart();
    job.steer = async text => {
      if (finished || stopped || pending || !text) return false;
      const response = await rpc("turn/steer", {
        threadId, expectedTurnId:turnId, input:[{type:"text",text,text_elements:[]}]
      });
      return response.turnId === turnId;
    };
    if (stopped) sendInterrupt();
    for (const args of early) events.notify(...args);
    early = [];
    const resultText = await completion;
    if (resultText instanceof Error) throw resultText;
    return resultText;
  } finally {
    finished = true;
    confirmStart();
    pending?.cancel();
    clearTimeout(stopTimer);
    watchdog.stop();
    delete job.stop;
    delete job.steer;
    delete events.closed;
    delete events.notify;
    delete events.request;
  }
}
