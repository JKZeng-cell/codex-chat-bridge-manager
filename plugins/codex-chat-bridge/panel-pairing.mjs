import { randomBytes } from "node:crypto";

const key = () => randomBytes(24).toString("base64url");
const pending = new Set(["starting", "waiting", "scanned", "binding"]);
const hidden = (value) => ({ content: [], _meta: { "chat-bridge/pairing": value } });

// Only the component receives these keys. A ticket fixes the exact operation before
// its arguments reach a host transcript and is consumed before the first side effect.
export function createPanelPairing({ create, resume, read, readQuick, present, get, save, start, now = Date.now }) {
  const tickets = new Map(), sessions = new Map();
  function prune() {
    for (const [k, t] of tickets) if (t.until <= now()) tickets.delete(k);
    for (const [k, s] of sessions) if (!s.busy && s.until <= now()) sessions.delete(k);
  }
  async function record(s, value) {
    const fresh = !s.quick && value.state === "connected" && value.botId === s.id;
    if (fresh && !s.revision) s.revision = (await get(s.id)).bot.updatedAt;
    s.stage = value.state;
    if (!pending.has(s.stage) && !["starting","claim"].includes(value.quick?.phase)) s.terminal = value;
    s.fresh = fresh;
    s.until = pending.has(s.stage) ? Math.min(Number(value.expiresAt) || now() + 600000, now() + 7200000) + 60000 : now() + 900000;
  }
  function publicResult(value, s, handle) {
    const {quick, ...publicValue} = value;
    const out = present(publicValue);
    return { ...out, _meta: { "chat-bridge/pairing": { pairing: handle, canConnect: s.fresh,
      ...(s.quick && quick ? {quick} : {}) } } };
  }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  async function activate(s, a) {
    if (!s.fresh) throw new Error("只能启用本次新绑定的机器人；已有连接保持不变。");
    const desired = { allowedOpenIds: a.allowedUserIds || [], allowedChatIds: a.allowedChatIds || [], autoStart: a.autoStart === true };
    let { bot, service } = await get(s.id);
    const matches = b => Object.entries(desired).every(([k, v]) => same(b[k], v));
    if (!bot.requireAccessList || bot.sandbox !== "read-only" || !bot.updatedAt ||
        service.queue?.activeCount || service.queue?.pendingCount) throw new Error("连接状态已改变，请在机器人设置中检查。");
    if (s.intent && !same(s.intent, desired)) throw new Error("已提交过不同的名单，请在机器人设置中检查。");
    if (!s.intent || !matches(bot)) {
      if (bot.allowedOpenIds?.length || bot.allowedChatIds?.length || bot.autoStart || service.state !== "stopped" ||
          (s.revision && s.revision !== bot.updatedAt)) throw new Error("连接已有配置，未覆盖任何设置。");
      s.intent = desired; s.revision = bot.updatedAt;
      const saved = await save({ id: s.id, expectedUpdatedAt: bot.updatedAt, ...desired });
      s.savedRevision = saved.bot?.updatedAt;
      ({ bot, service } = await get(s.id));
    }
    if (!matches(bot) || (s.savedRevision && bot.updatedAt !== s.savedRevision) || !bot.requireAccessList || bot.sandbox !== "read-only") throw new Error("未能核实访问名单，未启动机器人。");
    if (service.state !== "running" && service.state !== "starting") {
      if (!["stopped", "error"].includes(service.state) || service.queue?.activeCount || service.queue?.pendingCount)
        throw new Error("机器人正在处理任务或状态已改变，未启动。");
      try { service = await start(s.id); }
      catch { throw new Error("访问名单已保存，未能确认连接状态。请用同一名单重试，不会重复保存。"); }
    }
    if (!["running", "starting"].includes(service.state)) throw new Error("访问名单已保存，服务尚未连接。可用同一名单重试。");
    return { content: [{type:"text", text:JSON.stringify({ botId: s.id, state: service.state })}] };
  }
  return {
    prepare(args) {
      prune();
      if (tickets.size >= 64) throw new Error("当前请求过多，请稍后再试。");
      if (!["create","resume","repair"].includes(args.action) && !sessions.has(args.pairing)) throw new Error("本次扫码已结束，请返回连接列表。");
      const ticket = key();
      tickets.set(ticket, { args: structuredClone(args), until: now() + 30000 });
      return hidden({ ticket });
    },
    async apply(ticket) {
      prune();
      const t = tickets.get(ticket); tickets.delete(ticket);
      if (!t) throw new Error("操作已过期或已提交，请重新选择。");
      const a = t.args;
      if (["create","resume","repair"].includes(a.action)) {
        if (sessions.size >= 20) throw new Error("请先完成已有的扫码连接。");
        const continuing = a.action !== "create";
        const v = continuing ? await resume(a.botId,a.action) : await create(a), handle = key(), s = { id: v.id, quick:continuing || a.mode === "quick" };
        await record(s, v); sessions.set(handle, s);
        return publicResult(v, s, handle);
      }
      const s = sessions.get(a.pairing);
      if (!s || s.busy) throw new Error("扫码已结束或正在处理操作，请稍后再试。");
      s.busy = true;
      try {
        if (a.action === "connect") {
          if (s.receipt) {
            if (!same(s.activation, a)) throw new Error("本次连接已经完成。");
            return s.receipt;
          }
          const out = await activate(s, a); s.activation = a; s.receipt = out; s.until = now() + 60000; return out;
        }
        // A panel may close while its last poll is in flight. Re-deliver that result
        // on reopening without starting another binding or repeating platform I/O.
        if (a.action === "retry") {
          if (!s.quick || s.terminal?.quick?.phase !== "error") throw new Error("本连接无需重试");
          const v = await readQuick(s.id,true); s.terminal = null;
          await record(s,v); return publicResult(v,s,a.pairing);
        }
        if (a.action === "poll" && s.terminal) return publicResult(s.terminal, s, a.pairing);
        if (a.action === "poll" && s.quick) {
          const v = await readQuick(s.id); await record(s,v); return publicResult(v,s,a.pairing);
        }
        if (!pending.has(s.stage)) throw new Error("本次扫码已经结束。");
        const v = await read(s.id, a.action);
        await record(s, v);
        if (a.action === "cancel" && v.state === "cancelled") sessions.delete(a.pairing);
        return publicResult(v, s, a.pairing);
      } finally { s.busy = false; }
    }
  };
}
