import { describeCodexEvent } from "./utils.js";

export function splitReply(text, maxBytes = 16000) {
  const chunks = [];
  let chunk = "";
  let size = 0;
  for (const char of String(text)) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > maxBytes && chunk) {
      chunks.push(chunk);
      chunk = "";
      size = 0;
    }
    chunk += char;
    size += bytes;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function createPlatformReplies(message, options = {}) {
  const replace = () => message.streamingMode === "replace";
  const enabled = options.enabled !== false;
  const interval = options.intervalMs ?? (replace() ? 1000 : 2500);
  const items = new Map();
  const sentItems = new Set();
  let sentText = "";
  let latest = "";
  let phase = "", lastPhase = "", reminders = 0;
  let closed = false;
  let asking = false;
  let timer;
  let heartbeat;
  let queued = false;
  let flushQueued = false;
  let heartbeatQueued = false;
  let lastWriteAt = Date.now();
  const createdAt = lastWriteAt;
  let chain = Promise.resolve();

  function enqueue(operation) {
    const result = chain.then(operation);
    chain = result.catch(() => {});
    return result;
  }

  async function send(content, finish, metadata = {}) {
    const controller = new AbortController();
    let timeout;
    try {
      await Promise.race([Promise.resolve().then(() => message.reply(content, finish, { ...metadata, signal: controller.signal })),
        new Promise((_, reject) => {
          timeout = setTimeout(() => {
            const error = new Error("回复发送超时，请在工作台查看结果");
            controller.abort(error);
            reject(error);
          }, options.timeoutMs ?? 20000);
        })]);
      lastWriteAt = Date.now();
    } finally { clearTimeout(timeout); }
  }

  function queueFlush() {
    if (closed || flushQueued) return;
    flushQueued = true;
    void enqueue(flush).catch((error) => options.onError?.(error)).finally(() => { flushQueued = false; });
  }

  function schedule() {
    if (timer || closed || !enabled) return;
    timer = setTimeout(() => {
      timer = null;
      queueFlush();
    }, interval);
  }

  function progress(label) {
    if (!label || closed || phase === label) return;
    phase = label;
    if (replace()) schedule();
  }

  const elapsed = () => Math.max(1, Math.round((Date.now() - createdAt) / 1000));
  async function flush() {
    if (asking || closed) return;
    if (replace()) {
      const text = latest || (phase && phase !== lastPhase ? phase + " · " + elapsed() + " 秒" : "");
      if (!text || text === sentText) return;
      lastPhase = phase;
      await send(text, false);
      sentText = text;
    } else {
      // Append-only transports must never send mutable snapshots as new messages.
      for (const [id, item] of items) {
        if (!item.completed || sentItems.has(id) || !item.text) continue;
        await send(item.text, false);
        sentItems.add(id);
        sentText += (sentText ? "\n\n" : "") + item.text;
      }
    }
  }

  return {
    acknowledge(isQueued) {
      queued = isQueued;
      if (options.heartbeatMs > 0 && !heartbeat) {
        heartbeat = setInterval(() => {
          if (closed || asking || heartbeatQueued || Date.now() - lastWriteAt < options.heartbeatMs) return;
          if (!replace() && (!enabled || reminders >= 2 || latest ||
            (reminders && Date.now() - lastWriteAt < 60000))) return;
          heartbeatQueued = true;
          void enqueue(async () => {
            if (closed || asking) return;
            if (!replace()) reminders++;
            const status = (queued ? "任务仍在排队" : phase || "仍在处理") + " · " + elapsed() + " 秒";
            await send(latest ? latest + "\n\n" + status : status, false);
          }).catch((error) => options.onError?.(error)).finally(() => { heartbeatQueued = false; });
        }, options.heartbeatMs);
        heartbeat.unref?.();
      }
      const subject = message.voice ? "已收到语音" : "收到";
      return enqueue(() => send(subject + (isQueued ? "，已加入队列，稍后处理。" : "，正在处理…"), false));
    },
    started(label) { queued = false; progress(label); },
    progress,
    ask(text) {
      asking = true;
      clearTimeout(timer);
      timer = null;
      return enqueue(() => send(text, false));
    },
    onEvent(event) {
      if (event?.type === "input.resolved") asking = false;
      if (closed || !enabled || event?.item?.phase === "commentary") return;
      progress(describeCodexEvent(event));
      if (!["item.started", "item.updated", "item.completed"].includes(event?.type)) return;
      const item = event.item;
      if (item?.type !== "agent_message" || typeof item.text !== "string") return;
      asking = false;
      const id = item.id || "answer";
      items.set(id, { text: item.text, completed: event.type === "item.completed" });
      latest = [...items.values()].map((entry) => entry.text).filter(Boolean).join("\n\n");
      schedule();
    },
    async finish(text, failed = false) {
      closed = true;
      clearTimeout(timer);
      clearInterval(heartbeat);
      await enqueue(async () => {
        let content = text || "已完成";
        if (!replace() && !failed && sentText) {
          if (content === sentText) return;
          content = content.startsWith(sentText) ? content.slice(sentText.length).trimStart() : "最终回复：\n" + content;
          if (!content) return;
        }
        await send(content, true, { failed });
      });
    }
  };
}
