import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { readJsonFile, updateJsonFile, queueFileOperation } from "./fileStore.js";
import { withNativeClient } from "./nativeChat.js";
import { RemoteError } from "./remoteTurn.js";
import { navigate, parseRemote, submit, threads } from "./remoteSessions.js";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const eligible = bot => bot?.quickPrivate === true && bot.requireAccessList === true &&
  bot.sessionThreadsEnabled === true && bot.allowedOpenIds?.length === 1 && Boolean(bot.allowedOpenIds[0]) && !bot.allowedChatIds?.length;
const binding = bot => digest([bot.id, bot.platform, bot.appId, bot.createdAt, bot.updatedAt, bot.allowedOpenIds]);
const conflict = () => Object.assign(new Error("配置已变化，请重新确认"), { statusCode:409 });
const ownerOnly = new Set(["sessions","active","use","history","last","archive","more","projects","project","default",
  "current","skills","approve","deny","answer","steer","stop"]);
const controls = new Set(["status","stop","steer","approve","deny","answer"]);
const stages = {
  initialize:"启动 Codex", "account/read":"识别 Codex 账号", "thread/list":"读取会话列表",
  "thread/turns/list":"读取会话记录", "project/list":"读取项目列表", "project/read":"读取项目",
  "skills/list":"读取技能", "thread/start":"新建会话", "thread/resume":"恢复会话", "turn/start":"提交任务"
};
function safeError(e, stage) {
  if (e instanceof RemoteError) return e.message;
  if (e.failure === "storage" || e.code === "ENOSPC") return "电脑磁盘空间不足，无法访问 Codex 会话。请先检查可用空间。";
  if (e.failure === "login") return "Codex 登录已失效，请在电脑上重新登录。";
  const action = stages[e.method] || stage || "读取本机状态";
  const problem = ({ timeout:"超时", busy:"时数据库正忙", disconnected:"时连接中断", incompatible:"时接口不兼容" })[e.failure] || "失败";
  const next = e.method === "turn/start" ? "请先用 /last 核对，不会自动重发。" :
    e.failure === "incompatible" ? "请检查本机 Codex 版本。" :
    e.method === "thread/list" ? "请稍后发送 /sessions 或 /sessions 关键词。" : "请在电脑上检查 Codex。";
  return action + problem + "。" + next;
}

async function accountKey(rpc) {
  const { account, userId, workspaceRouting } = await rpc("account/read", { refreshToken:false });
  const user = userId || account?.email;
  if (!account || !user) throw new RemoteError("请先在本机 Codex 登录并确认电脑模式。");
  return digest([account.type, user, workspaceRouting?.chatgptAccountId || null]);
}

// Exercise the real worker's resolver and profile, but query only a random,
// nonexistent project. No bot, account identifier or thread leaves this check.
export async function checkDesktopIndex(config, client = withNativeClient, countGrants) {
  let stage = "initialize";
  try {
    return await client(config, {desktop:true}, async (rpc,c) => {
      stage = "account/read";
      const account = await accountKey(rpc);
      stage = "thread/list";
      const start = Date.now();
      await threads(rpc, { archived:false, cwd:path.join(c.workdir,"bridge-check-"+randomUUID()) });
      return { state:"ready", account:true, listing:true, listMs:Date.now()-start,
        ...(countGrants ? { authorizedBots:await countGrants(account) } : {}) };
    });
  } catch (error) {
    return { state:"unavailable", stage, reason:safeError(error,stages[stage]) };
  }
}

// Separate from the bot's semantic topic store: an ordinary conversation
// must never adopt a selected desktop thread, even after disabling a grant.
export function createRemoteCodex(config, botStore, client = withNativeClient) {
  const menus = new Map(), active = new Map(), jobs = new Set(), inbox = new Map();
  const file = id => path.join(config.runtime.botsStateDir, id, "desktop-link.json");
  const read = id => queueFileOperation(file(id), () => readJsonFile(file(id), {}));
  const valid = (bot, state) => eligible(bot) && state.binding === binding(bot) && Boolean(state.account);
  // A working index alone is not proof that this account granted a bot access.
  const diagnose = id => checkDesktopIndex(config.codex,client,async account => {
    let count = 0;
    for (const bot of (await botStore.list()).filter(eligible)) {
      if (id && id !== bot.id) continue;
      const state = await read(bot.id);
      if (valid(bot,state) && state.account === account) count++;
    }
    return count;
  });
  async function info(bot) {
    const state = await read(bot.id);
    return { enabled:valid(bot,state), eligible:eligible(bot), version:state.version || "off",
      owner:eligible(bot) ? "…" + bot.allowedOpenIds[0].slice(-6) : "" };
  }
  async function configure(bot, { enabled, revision, version }) {
    if (typeof enabled !== "boolean" || revision !== bot.updatedAt || (enabled && !eligible(bot))) throw conflict();
    let account;
    if (enabled) {
      try { account = await client(config.codex, {desktop:true}, accountKey); }
      catch { throw Object.assign(new Error("请确认本机 Codex 已登录"), {statusCode:422}); }
    }
    await updateJsonFile(file(bot.id), async old => {
      const current = await botStore.get(bot.id);
      if (active.has(bot.id) || current?.updatedAt !== revision || (old.version || "off") !== version) throw conflict();
      return { version:randomUUID(), ...(enabled ? { binding:binding(bot), account } : {}), seen:old.seen || [] };
    }, {});
    menus.delete(bot.id);
    return info(bot);
  }

  async function handle(runtime, message) {
    const { chatType, chatId, userId, text } = message;
    if (chatType !== "p2p" || !runtime.bot.quickPrivate || !chatId || !userId || !message.id) return false;
    const request = parseRemote(text);
    if (controls.has(request.cmd)) return dispatch(runtime,message,request);
    // Order selection and acceptance, not the running turn. Controls must be
    // deliverable while an earlier turn is waiting for user input.
    const key = JSON.stringify([runtime.bot.id,userId,chatId]);
    const previous = inbox.get(key);
    const entry = { selecting:!request.pick && ["use","project","default","new"].includes(request.cmd) && !(request.cmd==="new" && request.arg) };
    entry.done = Promise.resolve(previous?.done).catch(()=>{}).then(()=>
      dispatch(runtime,message,request,entry,previous?.selecting && !previous.selected));
    inbox.set(key,entry);
    try { return await entry.done; }
    finally { if (inbox.get(key) === entry) inbox.delete(key); }
  }

  async function dispatch(runtime, message, {cmd,arg,pick}, entry, selectionFailed) {
    const { chatId, userId, id:messageId, reply } = message;
    const id = runtime.bot.id;
    const state = await read(id);
    const seenId = digest([userId, messageId]);
    if (state.seen?.includes(seenId)) return true;
    if (!state.account) {
      if (!pick && !ownerOnly.has(cmd)) return false;
      await reply("请在电脑的「Codex 桥接 → 机器人设置 → 电脑模式」确认开启后使用。");
      return true;
    }
    const check = async () => {
      const bot = await botStore.get(id);
      if (!valid(bot,state) || userId !== bot.allowedOpenIds[0] || runtime.bot.platform !== bot.platform ||
          runtime.feishu.appId !== bot.appId || runtime.feishu.appSecret !== bot.appSecret ||
          !runtime.feishu.allowedOpenIds.has(userId)) throw new RemoteError("绑定或设置已变化，请在电脑上重新确认电脑模式。");
    };
    try { await check(); }
    catch (e) {
      if (pick || ownerOnly.has(cmd) || !(e instanceof RemoteError)) { await reply(safeError(e)); return true; }
      return false;
    }
    // Claim even control messages before dispatch. A delayed /stop or /steer
    // delivery must not be applied to a later turn after a worker restart.
    let duplicate = false;
    await updateJsonFile(file(id), old => {
      if (old?.version !== state.version) throw new RemoteError("电脑模式已更改，未继续。");
      if (old.seen?.includes(seenId)) { duplicate = true; return old; }
      return { ...old, seen:[...(old.seen || []).slice(-255), seenId] };
    });
    if (duplicate) return true;
    const current = active.get(id);
    if (current && (current.version !== state.version || current.chatId !== chatId)) return true;
    if (cmd === "status") {
      const elapsed = current ? Math.floor((Date.now()-current.since)/1000)+" 秒" : "";
      await reply(!current ? "电脑模式 · 空闲，/current 查看会话。" :
        current.pending ? "等待你回复确认，超时不授权。" : current.cancelled ? "正在停止…" :
        current.turn ? "Codex 正在处理 · " + elapsed + "，可用 /steer 补充要求或 /stop 停止。" :
        "正在查询 · " + elapsed + "，无需重复发送。");
      return true;
    }
    if (cmd === "steer") {
      let response;
      try {
        response = await current?.steer?.(arg) ? "已将补充要求发给当前任务。" :
          "当前没有可补充的任务，或正在等待确认。请在任务执行时发 /steer 补充要求。";
      } catch { response = "未确认本次补充是否送达，请检查会话。不会自动重发。"; }
      await reply(response);
      return true;
    }
    if (cmd === "stop") {
      if (current?.turn) { current.cancelled = true; current.stop?.(); }
      await reply(current?.turn ? "已请求停止本次任务。" : "没有可停止的机器人任务。");
      return true;
    }
    if (["approve", "deny", "answer"].includes(cmd)) {
      const code = arg.split(/\s+/)[0], pending = current?.pending;
      const ok = pending && pending.code === code && pending.respond(cmd,arg.slice(code.length).trim());
      await reply(ok ? "已提交本次选择。" : "确认码不匹配、已过期或已处理。");
      return true;
    }
    const previous = menus.get(id);
    const activityQuery = cmd === "active" || (cmd === "more" && previous?.next?.cmd === "active");
    if (current && !(current.turn && activityQuery)) {
      await reply("上一条操作尚未结束，未提交新消息。可用 /status 查看，或发 /steer 补充要求。");
      return true;
    }
    const turn = ["chat", "skill", "continue"].includes(cmd) || (cmd === "new" && arg !== "");
    if (turn && selectionFailed && !pick) {
      await reply("上一条切换没有成功，未向旧会话提交问题。请重新选择后发送。");
      return true;
    }
    const job = { version:state.version, chatId, turn, since:Date.now() };
    if (!current) active.set(id, job);
    const save = async patch => {
      await check();
      await updateJsonFile(file(id), old => {
        if (old?.version !== state.version) throw new RemoteError("电脑模式已更改，未继续。");
        return { ...old, ...patch };
      });
    };
    const pages = previous?.chatId === chatId && previous.version === state.version ? {...previous} : {chatId,version:state.version};
    let stage = "启动 Codex";
    // Listing and choosing threads must still work when the last workspace
    // has disappeared. Project directories belong to the thread, not the RPC.
    const run = async reporter => client(config.codex, { desktop:true }, async (request,c,events) => {
      const rpc = (method,params) => {
        if (Object.hasOwn(stages,method)) reporter.progress?.("正在" +
          (activityQuery && method === "thread/turns/list" ? "核对会话状态" : stages[method]));
        return request(method,params);
      };
      stage = stages["account/read"];
      if (await accountKey(rpc) !== state.account) throw new RemoteError("Codex 账号已变化，请在电脑上重新授权。");
      await check();
      stage = ["sessions","archive"].includes(cmd) ? stages["thread/list"] : turn ? "准备 Codex 任务" : "查询 Codex";
      const params = { rpc, events, state, cmd, arg, pick, pages, workdir:runtime.codex.workdir || c.workdir, save };
      if (!turn) return navigate({...params,jobs});
      pages.next = null;
      menus.set(id,pages);
      return submit({ ...params, jobs, job, policy:runtime.codex, onEvent:reporter.event, reply:reporter.ask || reply, attachments:message.attachments });
    });
    let scheduled = false, reporter;
    try {
      reporter = message.reporter();
      const receipt = reporter.acknowledge(turn).catch(() => {});
      if (!turn) {
        await receipt;
        reporter.start("正在连接 Codex");
        const response = await run(reporter);
        await check();
        stage = "发送查询结果";
        if (reporter.query) await reporter.query(response,false,reply);
        else await reply(response);
        // An undelivered page must not silently remap the user's /use 1.
        menus.set(id,pages);
        entry.selected = true;
      } else {
        const task = message.enqueue(async () => {
          await receipt;
          const start = Date.now();
          reporter.start("正在连接 Codex");
          let result;
          try {
            if (job.cancelled) throw new RemoteError("已取消，未提交任务。");
            result = await run(reporter);
            await check();
          }
          catch (error) { await reporter.failure(safeError(error,stage)); return; }
          await reporter.success(result, Date.now()-start);
        });
        scheduled = true;
        void task.catch(() => reply("未确认任务或回复送达，请用 /last 查看。")).catch(()=>{}).finally(() => active.delete(id));
      }
    } catch (error) {
      if (["sessions","archive","projects","more"].includes(cmd)) menus.delete(id);
      if (stage === "发送查询结果") await reply("聊天平台未确认查询结果送达，请缩短查询范围后重试。");
      else if (reporter?.query) await reporter.query(safeError(error,stage),true,reply);
      else await reply(safeError(error,stage));
    }
    finally { if (!scheduled && active.get(id) === job) active.delete(id); }
    return true;
  }
  return { info, configure, handle, eligible, diagnose, forget:id => menus.delete(id) };
}
