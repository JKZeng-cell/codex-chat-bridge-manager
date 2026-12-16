import { createCodexRunner } from "./codexRunner.js";
import { getCodexFailureMessage } from "./codexErrors.js";
import { createPlatformAdapter } from "./platformAdapters.js";
import { createThreadStore } from "./threadStore.js";
import { applyCompressedContext } from "./sessionCompression.js";
import { TaskQueue } from "./taskQueue.js";
import { createPlatformReplies } from "./platformReplies.js";
import { platformCliPrompt } from "./platformCli.js";
import { createPlatformCliManager } from "./platformCliManager.js";
import { resolveSkillInvocation } from "./skillInvocation.js";
import { quickInbound } from "./quickChat.js";
import {selectTopic,topicRequest} from "./chatTopics.js";
import {runNativeTopic} from "./nativeChat.js";
import {voicePrompt} from "./voiceInput.js";

export function createPlatformRuntime(config, options = {}) {
  const runner = options.runner || createCodexRunner(config);
  const store = options.store || createThreadStore(config.runtime.sessionThreadStorePath);
  const queue = new TaskQueue(config.runtime.maxConcurrentJobs);
  const chains = new Map();
  const seen = new Set();
  const cliManager = options.cliManager || createPlatformCliManager(config);
  let outstanding = 0;
  let accepting = 0;
  let listening = false;
  let status = { state: "stopped", startedAt: "", stoppedAt: "", lastError: "", lastMessageAt: "" };
  function onState(state, message = "") {
    if (status.state === state && (!message || status.lastError === message)) return;
    status = { ...status, state, ...(state === "running" ? { lastError: "" } : message ? { lastError: message } : {}) };
    options.onStateChange?.({ state, message });
  }
  function onError(error) { options.onLog?.({ level: "error", timestamp: new Date().toISOString(), message: error.message }); }

  async function onMessage(message) {
    if (!listening) return;
    accepting += 1;
    try { return await acceptMessage(message); }
    finally { accepting -= 1; }
  }

  async function acceptMessage(message) {
    const { id, chatId, userId, chatType } = message;
    if (!["running", "starting", "error"].includes(status.state) || !id || !chatId || (!message.voice && !message.text?.trim())) return;
    if (seen.has(id)) return;
    if (config.bot.platform === "weixin" && config.bot.platformConfig.ownerId && config.bot.platformConfig.ownerId !== userId) return;
    const accepted = await quickInbound(config, message.voice ? {...message,text:""} : message, options.claimQuick, options.quickHint);
    if (!accepted) return;
    if (accepted.paired || accepted.hint) { await message.reply(accepted.hint || "已连接，可以直接私聊我了。", true); return; }
    if (config.feishu.allowedChatIds.size && !config.feishu.allowedChatIds.has(chatId)) return;
    if (config.feishu.allowedOpenIds.size && !config.feishu.allowedOpenIds.has(userId)) return;
    let prompt = message.voice ? voicePrompt(message.text) : accepted.text.trim();
    if (message.voice && !prompt && chatType === "p2p" && config.feishu.allowPlainTextInP2P) {
      if (seen.has(id)) return;
      seen.add(id);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
      await message.reply("已收到语音，但没有可用的转写文字。请重说一次或改发文字。",true);
      return;
    }
    const prefix = config.feishu.commandPrefix;
    if (prefix && prompt.startsWith(prefix) && (!prompt[prefix.length] || /\s/.test(prompt[prefix.length]))) prompt = prompt.slice(prefix.length).trim();
    else if (chatType !== "p2p" || !config.feishu.allowPlainTextInP2P) return;
    if (!prompt || (message.voice && !voicePrompt(prompt))) return;
    const native=config.codex.nativeChats===true, owner={chatType,chatId,openId:userId};
    const chatKey=`${chatType}:${chatId}`;
    let sessionKey=native?null:chatKey,topic;
    const createdAt = new Date().toISOString();
    const prior=native?(await store.list()).filter(r=>r.chatId===chatId && r.chatType===chatType && r.openId===userId):[await store.get(chatKey)];
    if (seen.has(id) || prior.some(r=>r?.history?.some(entry=>entry.id===id))) return;
    seen.add(id);
    if (seen.size > 2000) seen.delete(seen.values().next().value);
    status.lastMessageAt = createdAt;
    if (native && options.remote && await options.remote.handle(config, {
      id, chatId, chatType, userId, text:prompt, reply:value=>message.reply(value,true),
      enqueue(task) {
        outstanding++;
        return queue.push(task).finally(()=>{outstanding--;});
      },
      reporter() {
        const r = createPlatformReplies(message, {enabled:config.feishu.streamingCardEnabled,
          intervalMs:options.replyIntervalMs, heartbeatMs:options.replyHeartbeatMs ?? 20000, timeoutMs:options.replyTimeoutMs, onError});
        return { acknowledge:turn=>r.acknowledge(turn && outstanding>0).catch(onError), start:label=>r.started(label),
          progress:r.progress, event:e=>r.onEvent(e), query:(value,failed)=>r.finish(value,failed),
          ask:text=>r.ask(text), success:value=>r.finish(value), failure:value=>r.finish(value,true) };
      }
    })) return;
    const routing=native?topicRequest(prompt):null;
    if(native && !routing.text){await message.reply("请在 /new 或 /continue 后写下问题。",true);return;}
    if(native)prompt=routing.text;
    const queued=()=>store.update(sessionKey, (current) => ({ ...current, sessionKey, chatId, chatType, openId: userId,
      ...(topic?{title:topic.title,topicOwner:userId,temporary:!config.feishu.sessionThreadsEnabled}:{}),
      updatedAt: createdAt, history: [...(current?.history || []), { id, createdAt, userPrompt: prompt, status: "queued" }] }));
    if(!native)await queued();
    outstanding += 1;
    const update = (patch, threadId) => !sessionKey?Promise.resolve():store.update(sessionKey, (current) => ({ ...current,
      ...(threadId ? { threadId } : {}), updatedAt: new Date().toISOString(),
      history: (current?.history || []).map((entry) => entry.id === id ? { ...entry, ...patch } : entry) }));
    const replies = createPlatformReplies(message, {
      enabled: config.feishu.streamingCardEnabled,
      intervalMs: options.replyIntervalMs,
      heartbeatMs: options.replyHeartbeatMs ?? 20000,
      timeoutMs: options.replyTimeoutMs,
      onError: (error) => { void update({ deliveryWarning: "部分流式回复未送达" }).catch(onError); onError(error); }
    });
    const receipt = replies.acknowledge(outstanding > 1).catch(async (error) => {
      onError(error);
      await update({ deliveryWarning: "接收确认未送达" }).catch(onError);
    });
    const previous = chains.get(chatKey) || Promise.resolve();
    const task = previous.catch(() => {}).then(() => queue.push(async () => {
      try {
        await receipt;
        replies.started("正在准备 Codex 会话");
        if(native){
          topic=selectTopic(await store.list(),owner,routing,config.feishu.sessionThreadsEnabled);
          sessionKey=topic.sessionKey;await queued();
        }
        await update({ status: "running" });
        const record = await store.get(sessionKey);
        const skills = config.bot.preferredSkills || [];
        const skillContext = skills.length ? "Prefer these installed skills when relevant:\n" + skills.join("\n") + "\n\n" : "";
        const cliStatus = config.bot.platformCliEnabled ? await cliManager.getStatus(config.bot) : null;
        const taskPrompt = await resolveSkillInvocation(prompt, config);
        const prefix=platformCliPrompt(config, cliStatus)+skillContext;
        const request={messageId:id,onEvent:event=>replies.onEvent(event)};
        const result=native && config.feishu.sessionThreadsEnabled?
          await runNativeTopic({config,store,key:sessionKey,title:topic.title,runner,request:{...request,prompt:prefix+taskPrompt},prepare:options.prepareNative}):
          await runner.run({...request,prompt:prefix+applyCompressedContext(taskPrompt,config.feishu.sessionThreadsEnabled?record:null),
            resumeSessionId:config.feishu.sessionThreadsEnabled?record?.threadId:undefined});
        await update({ status: "completed", completedAt: new Date().toISOString(), responseText: result.message,
          responseSummary: (result.message || "").slice(0, 320), durationMs: result.durationMs, deliveryStatus: "pending" }, config.feishu.sessionThreadsEnabled ? result.threadId : "");
        try { await replies.finish(result.message || "已完成"); await update({ deliveryStatus: "sent" }); }
        catch (error) { await update({ deliveryStatus: "failed", deliveryError: error.message }); onError(error); }
      } catch (error) {
        const detail = (error.details && getCodexFailureMessage(error.details)) || error.message;
        await update({ status: "failed", completedAt: new Date().toISOString(), errorText: detail });
        await replies.finish("执行未完成：" + detail.slice(0, 1500), true).catch(async (deliveryError) => {
          await update({ deliveryError: deliveryError.message }); onError(deliveryError);
        });
        onError(error);
      }
    }));
    chains.set(chatKey, task);
    void task.catch(onError).finally(() => { outstanding -= 1; if (chains.get(chatKey) === task) chains.delete(chatKey); });
  }

  const adapter = (options.adapterFactory || createPlatformAdapter)(config, { onState, onMessage, onError });
  return {
    async start() {
      if (["running", "starting"].includes(status.state)) return this.getStatus();
      if (outstanding || accepting) throw new Error("机器人仍有任务执行中，请完成后重新连接");
      await adapter.stop();
      status.lastError = "";
      status.startedAt = new Date().toISOString();
      onState("starting");
      listening=true;
      try { await adapter.start(); } catch (error) { listening=false; onState("error", error.message); throw error; }
      return this.getStatus();
    },
    async stop() {
      if (outstanding || accepting) throw new Error("机器人仍有任务执行中，请完成后断开");
      listening=false;
      await adapter.stop(); status.stoppedAt = new Date().toISOString(); onState("stopped");
      return this.getStatus();
    },
    getStatus() { return { ...status, botId: config.bot.id, botName: config.bot.name,
      workdir: config.codex.workdir, model: config.codex.model, logDir: config.runtime.logDir,
      timeoutMs: config.codex.timeoutMs, idleTimeoutMs: config.codex.idleTimeoutMs,
      sessionStorePath: config.runtime.sessionThreadStorePath,
      queue: { activeCount: queue.activeCount, pendingCount: Math.max(0, outstanding + accepting - queue.activeCount) } }; }
  };
}
