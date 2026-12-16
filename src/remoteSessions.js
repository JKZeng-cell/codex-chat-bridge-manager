import path from "node:path";
import { createHash } from "node:crypto";
import { RemoteError, isAnswer, runRemoteTurn } from "./remoteTurn.js";

const ttl = 10 * 60 * 1000;
const interactive = thread => thread && !thread.ephemeral && !thread.attachedToThreadId && !thread.parentThreadId &&
  ["appServer", "vscode", "cli"].includes(thread.source);
const label = (text, limit=48) => {
  const clean = String(text || "").replace(/[\s\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim().toWellFormed();
  return Array.from(clean.slice(0,limit*2)).slice(0,limit).join("") || "未命名";
};
const title = t => label(t.name || t.preview);
const help = [
  "Codex 电脑模式 · 直接发消息继续当前会话",
  "/sessions [关键词] 查看会话，/use 2 [问题] 选择并续聊",
  "/active 查看进行中的会话（也可以直接问「哪些会话在运行？」）",
  "/archive 查看归档（只读），/more 下一页",
  "/current 当前会话，/history 历史，/last 最近一轮",
  "/projects 项目，/project 2 [问题] 切换项目并新建",
  "/new [问题] 同项目新建，/default 回到默认目录",
  "/skills [关键词] 查找技能，/skill 名称 任务",
  "/status 进度，/steer 补充要求，/stop 停止当前任务"
].join("\n");

const aliases = new Map(Object.entries({
  会话:"sessions", 列表:"sessions", 进行中:"active", 切换:"use", 历史:"history", 最近:"last", 归档:"archive", 更多:"more",
  项目:"projects", 选择项目:"project", 新建:"new", 当前:"current", 技能:"skills", 补充:"steer", 停止:"stop", 状态:"status", 帮助:"help"
}));
export function parseRemote(text) {
  const match = text.trim().match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/u);
  if (!match) {
    // Only intercept a whole, read-only question, not quoted text or a task
    // that mentions other sessions. Authorization still happens in dispatch.
    const question = text.replace(/\s+/gu,"").replace(/[？?。！!]+$/u,"")
      .replace(/^(?:请问|请|帮我|麻烦)?(?:查一下|看一下|看看|查看|列出|显示)?(?:目前|现在|当前)?(?:电脑上|本机)?(?:的)?/u,"");
    if (/^(?:有(?:哪些|什么|没有|多少)?|哪些|多少)?(?:codex)?(?:正在|在|还在)?(?:进行|进展|执行|运行|处理)(?:中)?的?(?:codex)?(?:会话|对话)(?:有哪些|有多少|吗|呢)?$/iu.test(question) ||
        /^(?:有)?(?:哪些|多少)?(?:codex)?(?:会话|对话)(?:正在|在|还在)?(?:进行|进展|执行|运行|处理)(?:中)?(?:吗|呢)?$/iu.test(question))
      return { cmd:"active", arg:"" };
    if (/^(?:(?:有)?哪些(?:codex)?(?:会话|对话)|(?:codex)?会话列表)$/iu.test(question)) return { cmd:"sessions", arg:"" };
    return { cmd:"chat", arg:text.trim() };
  }
  const cmd = aliases.get(match[1]) || match[1].toLowerCase(), arg = match[2]?.trim() || "";
  if (cmd === "use" || cmd === "project") {
    const pick = arg.match(/^([1-8])\s+([\s\S]+)$/);
    if (pick) return { cmd:cmd === "use" ? "continue" : "new", arg:pick[2], pick:{cmd,arg:pick[1]} };
  }
  return { cmd, arg };
}

export async function threads(rpc, params) {
  const query = { sortKey:"updated_at", modelProviders:[], limit:8, ...params, currentAccountOnly:true };
  let page;
  try {
    // A regular list can synchronously repair old rollout files. It is not a
    // good hot path for a short-lived client on a large desktop profile.
    page = await rpc("thread/list", { ...query, useStateDbOnly:true });
  } catch (error) {
    if (error.failure !== "incompatible") throw error;
    // Older servers can reject the index hint. Keep all account/ID filters.
    page = await rpc("thread/list", query);
  }
  if (!Array.isArray(page?.data)) throw new RemoteError("Codex 返回的会话列表格式异常，请更新本机 Codex。");
  return { ...page, data:page.data.filter(t=>interactive(t) && t.id) };
}

async function resolveTarget(rpc, target, workdir) {
  if (!target) return { cwd:workdir };
  if (target.type === "project") {
    const { project } = await rpc("project/read", { projectId:target.id });
    if (project?.id !== target.id || !project.roots?.[0]?.path) throw new RemoteError("项目不可用，请重新发送 /projects。");
    return { cwd:project.roots[0].path, projectId:project.id, name:project.name };
  }
  const page = await threads(rpc, { archived:target.archived, includedThreadIds:[target.id] });
  const thread = page.data.find(t => t.id === target.id);
  if (!thread) throw new RemoteError("当前账号无法访问所选会话，请用 /sessions 或 /archive 重新选择。");
  return { cwd:thread.cwd, projectId:thread.projectId, thread, name:title(thread) };
}

function publicText(turn) {
  return (turn.items || []).flatMap(item => {
    if (isAnswer(item)) return ["Codex：" + item.text];
    if (item.type !== "userMessage") return [];
    const content = item.content.map(part => part.type === "text" ? part.text :
      part.type === "skill" ? "$" + part.name : "[附件]").join("\n");
    return ["我：" + content];
  }).join("\n\n");
}

const turns = (rpc, threadId, limit, cursor) => rpc("thread/turns/list", {
  threadId, limit, cursor, sortDirection:"desc", itemsView:"summary", deferImages:true
});

// A separate app-server often sees notLoaded even for a running desktop
// conversation. Query only the latest turn's status, never its contents.
async function activity(rpc, thread, jobs) {
  const { type, activeFlags = [] } = thread.status || {};
  if (type === "active") {
    if (activeFlags.includes("waitingOnApproval")) return "等待审批";
    if (activeFlags.includes("waitingOnUserInput")) return "等待输入";
    return "运行中";
  }
  if (jobs?.has(thread.id)) return "桥接处理中";
  if (type === "systemError") return null;
  try {
    const page = await rpc("thread/turns/list", {
      threadId:thread.id, limit:1, sortDirection:"desc", itemsView:"notLoaded", deferImages:true
    });
    if (!Array.isArray(page?.data)) return null;
    const last = page.data[0], status = last?.status;
    if (status === "inProgress") return "最近一轮显示进行中";
    // A cold reader can synthesize "interrupted" for a still-open turn in
    // another app-server. A crash can leave the same shape: don't claim liveness.
    if (status === "interrupted" && last.startedAt != null && last.completedAt == null && last.durationMs == null)
      return "尚无结束记录，需核实";
    return !page.data.length || ["completed","failed","interrupted"].includes(status) ? "" : null;
  } catch (error) {
    if (["login","storage","disconnected"].includes(error.failure)) throw error;
    return null;
  }
}
const listSkills = async (rpc, cwd) => (await rpc("skills/list", { cwds:[cwd] })).data
  .flatMap(row => row.skills || []).filter(s => s.enabled && s.name && s.path);

// Only the mapping for this particular result page can authorize a selection.
// Never resolve a numeric index against a newly sorted list, or accept a raw ID.
function menuItem(pages, cmd, arg) {
  const item = pages.menu?.items[Number(arg)-1];
  if (!/^[1-8]$/.test(arg) || !item || pages.menu.until <= Date.now() || item.type !== (cmd === "use" ? "thread" : "project"))
    throw new RemoteError("请先发送 " + (cmd === "use" ? "/sessions 或 /archive" : "/projects") + "，再使用列表中的编号。");
  return item;
}

const fingerprint = text => createHash("sha256").update(text).digest("hex");
const readable = rows => rows.map(publicText).filter(Boolean).join("\n\n-----\n\n") || "暂无文字记录。";

async function historyPage(rpc, threadId, cmd, cursor, anchor) {
  const count = cmd === "last" ? 1 : 3;
  const page = await turns(rpc, threadId, count, cursor);
  const text = readable(page.data);
  if (!anchor) return { text, anchor:{ hash:fingerprint(text), firstId:page.data[0]?.id, count:page.data.length, next:page.nextCursor } };
  if (fingerprint(text) === anchor.hash) return { text, anchor };
  // Another desktop turn may have pushed the original page down. Relocate it
  // without retaining conversation bodies, or stop rather than mix two pages.
  if (anchor.firstId) {
    const nearby = await turns(rpc, threadId, 12, cursor);
    const index = nearby.data.findIndex(t => t.id === anchor.firstId);
    if (index >= 0) {
      const previous = readable(nearby.data.slice(index,index+anchor.count));
      if (fingerprint(previous) === anchor.hash) return { text:previous, anchor };
    }
  }
  throw new RemoteError("这段会话已变化，已停止翻页。请重新发送 /" + cmd + "。");
}

export async function navigate({ rpc, cmd, arg, state, pages, workdir, save, jobs }) {
  if (cmd === "help") return help;
  let cursor, offset = 0, anchor;
  if (cmd === "more") {
    if (!pages.next || pages.next.until < Date.now()) throw new RemoteError("没有下一页或列表已过期，请重新查询。");
    ({ cmd, arg, cursor, offset = 0, anchor } = pages.next);
  }
  const next = value => {
    pages.next = value && { until:Date.now()+ttl, cmd, arg, ...value };
    return value ? "\n/more 继续查看" : "";
  };
  if (cmd === "active") {
    const page = await threads(rpc, { archived:false, cursor });
    const states = await Promise.all(page.data.map(thread => activity(rpc,thread,jobs)));
    const lines = states.flatMap((value,i) => value ? [value + " · " + title(page.data[i])] : []);
    const unknown = states.filter(value => value === null).length;
    return ["当前账号 · 本页检查 " + states.length + " 个会话",
      ...lines, !lines.length && "本页未发现可确认正在执行的会话。",
      unknown && (unknown + " 个会话状态暂不可用。"),
      states.includes("最近一轮显示进行中") && "最近一轮为保存的记录，不代表进程仍在线。",
      states.includes("尚无结束记录，需核实") && "未结束的记录可能仍在电脑端运行，也可能已意外中断。"
    ].filter(Boolean).join("\n") + next(page.nextCursor && {cursor:page.nextCursor});
  }
  if (["sessions", "archive", "projects"].includes(cmd)) {
    const projects = cmd === "projects", archived = cmd === "archive";
    const page = projects ? await rpc("project/list", { limit:8, cursor }) :
      await threads(rpc, { archived, cursor, searchTerm:arg || undefined });
    const items = page.data.map(t => ({ id:t.id, type:projects ? "project" : "thread", archived }));
    pages.menu = { until:Date.now()+ttl, items };
    const lines = page.data.map((t, i) => (i+1) + ". " + (projects ? label(t.name) : title(t) +
      (typeof t.cwd === "string" && t.cwd ? " · " + label(path.basename(t.cwd),16) : "")) + (t.id === state.target?.id ? "（当前）" : ""));
    return (lines.length ? lines.join("\n") + (projects ? "\n/project 编号 [问题] 切换项目" :
      archived ? "\n/use 编号 查看归档" : "\n/use 编号 [问题] 选择并续聊") :
      projects ? "暂无本地项目，可用 /sessions 选择项目中的会话。" : "没有匹配的会话。") + next(page.nextCursor && { cursor:page.nextCursor });
  }
  if (cmd === "use" || cmd === "project") {
    const item = menuItem(pages,cmd,arg);
    const selected = await resolveTarget(rpc, item, workdir);
    await save({ target:item, fresh:false });
    next(null);
    return "已选择：" + selected.name + "\n" + selected.cwd +
      (item.archived ? "\n归档只读，/history 查看。" : item.type === "project" ? "\n发送问题即可新建会话。" : "\n直接发消息续聊，/history 查看。");
  }
  if (cmd === "default") {
    await save({ target:null, fresh:false });
    next(null);
    return "下一条消息将在默认目录新建会话：" + workdir;
  }
  const { cwd, name, thread } = await resolveTarget(rpc, state.target, workdir);
  if (cmd === "current") return (name || "默认目录") + "\n" + cwd +
    (state.fresh || !thread ? "\n下一条消息新建会话" : state.target.archived ? "\n已归档，只读" : "\n下一条消息继续此会话");
  if (cmd === "new") {
    await save({ fresh:true });
    next(null);
    return "发送下一条消息即可新建会话：" + cwd;
  }
  if (cmd === "skills") {
    const names = (await listSkills(rpc, cwd)).map(s => s.name).filter(n => n.toLowerCase().includes(arg.toLowerCase())).sort();
    return (names.slice(offset, offset+12).join("\n") || "没有匹配的技能。") + "\n/skill 名称 任务" +
      next(names.length > offset+12 && { offset:offset+12 });
  }
  if (cmd === "history" || cmd === "last") {
    if (!thread) throw new RemoteError("请先用 /sessions 和 /use 编号 选择会话。");
    const page = await historyPage(rpc, thread.id, cmd, cursor, anchor);
    let end = Math.min(page.text.length, offset+500);
    if (end < page.text.length && /[\ud800-\udbff]/.test(page.text[end-1])) end--;
    return page.text.slice(offset,end) + next(end < page.text.length ? { cursor, offset:end, anchor:page.anchor } :
      cmd !== "last" && page.anchor.next && { cursor:page.anchor.next });
  }
  throw new RemoteError("未知指令，发送 /help 查看。");
}

export async function submit({ rpc, events, cmd, arg, state, pages, pick, workdir, save, jobs, job, policy, reply, onEvent, attachments }) {
  const target = pick ? menuItem(pages,pick.cmd,pick.arg) : state.target;
  const { cwd, projectId, thread } = await resolveTarget(rpc, target, workdir);
  const fresh = cmd === "new" || (cmd !== "continue" && (state.fresh || !thread));
  if (!fresh && (!thread || target.archived)) throw new RemoteError("请选择未归档的会话，或发送 /new 问题。");
  const input = [];
  if (cmd === "skill") {
    const parts = arg.match(/^(\S+)\s+([\s\S]+)$/);
    if (!parts) throw new RemoteError("请发送 /skill 技能名 任务。");
    const matches = (await listSkills(rpc, cwd)).filter(s => s.name === parts[1]);
    if (matches.length !== 1) throw new RemoteError("技能不存在或重名，请用 /skills 查看当前项目技能。");
    input.push({ type:"skill", name:parts[1], path:matches[0].path });
    arg = parts[2];
  }
  if (!arg) throw new RemoteError("请补充任务内容。");
  input.push({ type:"text", text:arg, text_elements:[] });
  if (job.cancelled) throw new RemoteError("任务已取消。");
  if (!fresh) {
    if (thread.status?.type === "active" || jobs.has(thread.id)) throw new RemoteError("会话正忙，请等待本轮结束。");
    jobs.add(thread.id);
  }
  let threadId;
  try {
    if (!fresh && (await turns(rpc, thread.id, 1)).data[0]?.status === "inProgress")
      throw new RemoteError("电脑端仍在执行，请稍后再发。");
    // Do not inherit the bot runner's CLI policy overrides. Codex resolves the
    // local project, model, sandbox and approval defaults for this native turn.
    const result = fresh ? await rpc("thread/start", { cwd, projectId:projectId || undefined, ephemeral:false, threadSource:"chat_bridge" }) :
      await rpc("thread/resume", { threadId:thread.id, cwd, excludeTurns:true });
    threadId = result.thread?.id;
    if (!threadId || (!fresh && threadId !== thread.id) || result.thread.status?.type === "active")
      throw new RemoteError("未确认目标会话或会话正忙，未提交任务。");
    if (job.cancelled) throw new RemoteError("任务已取消。");
    if (fresh) {
      jobs.add(threadId);
      await save({ target:{ type:"thread", id:threadId, archived:false }, fresh:false });
    } else if (state.fresh || pick) await save({ target, fresh:false });
    input.push(...(attachments?.() || []));
    return await runRemoteTurn({ rpc, events, threadId, input, job, policy, onEvent, reply });
  } finally {
    if (!fresh) jobs.delete(thread.id);
    else if (threadId) jobs.delete(threadId);
  }
}
