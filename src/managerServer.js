import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createBotStore } from "./botStore.js";
import { createBindingManager } from "./bindingManager.js";
import { createQuickClaims, unclaimedQuick } from "./quickChat.js";
import { createRemoteCodex } from "./remoteCodex.js";
import { createMaintenanceManager } from "./maintenanceManager.js";
import { createCliTaskManager } from "./cliTaskManager.js";
import { createPlatformCliManager } from "./platformCliManager.js";
import { readModelCatalog } from "./modelCatalog.js";
import { createCodexStatusMonitor } from "./codexStatus.js";
import { buildRuntimeConfigFromBot } from "./config.js";
import { compressSessionRecord } from "./sessionCompression.js";
import { listSkills } from "./skillRegistry.js";
import { createServiceManager } from "./serviceManager.js";
import { createThreadStore } from "./threadStore.js";
import { BOT_SANDBOXES, BOT_EFFORTS } from "./botPolicy.js";
import {ensureNativeMapping} from "./nativeChat.js";
import {topicTitle} from "./chatTopics.js";

const publicRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");

function json(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(`${JSON.stringify(payload, null, 2)}\n`);
}

function text(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "Content-Type": contentType,
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > 1024 * 1024) {
      throw Object.assign(new Error("请求内容过大"), { statusCode: 413 });
    }
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return {};
  }

  return JSON.parse(raw);
}

function sanitizeBot(bot) {
  if (!bot) {
    return null;
  }

  return {
    ...bot,
    platformConfig: { baseUrl: bot.platformConfig?.baseUrl || "", ownerId: bot.platformConfig?.ownerId || "" },
    appSecret: bot.appSecret ? "********" : ""
  };
}

function createSeedBots(config) {
  if (!config.feishu.appId || !config.feishu.appSecret) {
    return [];
  }

  return [
    {
      id: "default-bot",
      name: "Default Bot",
      appId: config.feishu.appId,
      appSecret: config.feishu.appSecret,
      commandPrefix: config.feishu.commandPrefix,
      allowedChatIds: [...config.feishu.allowedChatIds],
      allowedOpenIds: [...config.feishu.allowedOpenIds],
      cliIdentity: config.feishu.cliIdentity,
      preferCli: config.feishu.preferCli,
      allowPlainTextInP2P: config.feishu.allowPlainTextInP2P,
      attachmentsEnabled: config.feishu.attachmentsEnabled,
      streamingCardEnabled: config.feishu.streamingCardEnabled,
      grantRequesterManageAccess: config.feishu.grantRequesterManageAccess,
      sessionThreadsEnabled: config.feishu.sessionThreadsEnabled,
      replySkillEnabled: config.feishu.replySkillEnabled,
      replySkillPath: config.feishu.replySkillPath,
      workdir: config.codex.workdir,
      model: config.codex.model,
      maxConcurrentJobs: config.runtime.maxConcurrentJobs,
      autoStart: true
    }
  ];
}

export function createManagerServer(config, options = {}) {
  const botStore = createBotStore(path.join(config.runtime.managerStateDir, "bots.json"), {
    seedBots: createSeedBots(config)
  });
  const cliTaskManager = createCliTaskManager(config);
  const platformCliManager = options.platformCliManager || createPlatformCliManager(config);
  const desktop = options.desktopBridge === true && config.codex.nativeChats === true && !options.socketPath;
  const plugin = options.pluginQuickChat === true && options.socketPath && options.privateRequest;
  const quickClaims = desktop || plugin ? createQuickClaims(botStore) : null;
  const remote = quickClaims && config.codex.nativeChats ? createRemoteCodex(config, botStore, options.nativeClient) : null;
  const serviceManager = options.serviceManager || createServiceManager(config, botStore, {quickClaims, remote, createRuntime:options.createRuntime});
  const bindingManager = createBindingManager(config, botStore, serviceManager, {quickClaims});
  const maintenanceManager = createMaintenanceManager(config);
  const codexStatus = options.codexStatus || createCodexStatusMonitor(config);
  const startedAt = Date.now();
  const removing = new Set();
  const publishing = new Set();
  const locked = msg => Object.assign(new Error(msg), {statusCode:423});
  function checkRemoval(bot) {
    if (publishing.has(bot.id) || bindingManager.isActive(bot) || quickClaims?.redeeming(bot.id) || platformCliManager.isActive(bot.id) ||
        (bot.platform === "feishu" && cliTaskManager.isActive?.()) || maintenanceManager.getStatus().state === "running")
      throw locked("请等待正在进行的绑定、授权或更新完成后再移除。");
  }

  async function getSessionStore(botId) {
    const bot = await botStore.get(botId);
    if (!bot) {
      throw new Error("Bot not found");
    }

    const runtimeConfig = buildRuntimeConfigFromBot(bot, config);
    return {
      bot,
      store: createThreadStore(runtimeConfig.runtime.sessionThreadStorePath),
      runtimeConfig
    };
  }

  async function buildOverview() {
    const statuses = await serviceManager.listStatuses();
    const cli = await cliTaskManager.getStatus();

    return {
      defaults: { taskTimeoutMinutes: config.codex.timeoutMs / 60000, idleTimeoutMinutes: config.codex.idleTimeoutMs / 60000 },
      system: {
        state: "running",
        pid: process.pid,
        managerHost: config.manager.host,
        managerPort: config.manager.port,
        uptimeMs: Date.now() - startedAt,
        nodeVersion: process.version,
        platform: process.platform,
        cwd: process.cwd(),
        workdir: config.codex.workdir,
        stateDir: config.runtime.stateDir,
        logDir: config.runtime.logDir,
        cliConfigDir: config.cli.configDir
      },
      bots: statuses.map((entry) => ({
        bot: sanitizeBot(entry.bot),
        service: entry.service,
        logs: entry.logs
      })),
      models: await readModelCatalog(undefined,{includeEfforts:desktop}),
      codex: codexStatus.getStatus(),
      cli,
      maintenance: maintenanceManager.getStatus()
    };
  }

  async function changeAccess(bot, input) {
    checkRemoval(bot);
    if (removing.has(bot.id) || serviceManager.isBusy(bot.id)) throw locked("请等待机器人空闲后操作。");
    publishing.add(bot.id);
    try { return await remote.configure(bot, input); }
    finally { publishing.delete(bot.id); }
  }

  async function publishSession({botId,sessionKey,expectedId,revision}) {
    const {bot,store,runtimeConfig}=await getSessionStore(botId);
    if(bot.updatedAt!==revision)throw Object.assign(new Error("机器人配置已变化"),{statusCode:409});
    if(!runtimeConfig.feishu.sessionThreadsEnabled || !runtimeConfig.codex.nativeChats)throw locked("需先启用会话记忆");
    if(removing.has(botId) || publishing.has(botId) || serviceManager.isBusy(botId))throw locked("请在任务空闲时加入会话");
    publishing.add(botId);
    try {
      const r=await store.get(sessionKey);
      if(!r || typeof expectedId!=="string" || !expectedId || r.threadId!==expectedId)throw Object.assign(new Error("会话已变化"),{statusCode:409});
      const next=await ensureNativeMapping({config:runtimeConfig,store,key:sessionKey,title:r.title||topicTitle(r.history?.find(e=>e.userPrompt)?.userPrompt||"机器人会话"),
        expectedId,requireHistory:true,prepare:options.prepareNative});
      return {sessionKey,threadId:next.threadId,title:next.title,nativePrepared:true};
    } finally {publishing.delete(botId);}
  }

  // Only the native window can request a pairing proof or approve a desktop
  // grant. The desktop's loopback HTTP API must not inherit plugin IPC routes.
  const desktopBridge = desktop ? {
    start: ({platform,name}) => bindingManager.start({platform,name,quick:true,autoStart:true}),
    status: id => bindingManager.quickStatus(id),
    retry: id => bindingManager.retryQuick(id),
    resume: id => bindingManager.continueQuick(id),
    repair: id => bindingManager.continueQuick(id,true),
    cancel: id => bindingManager.cancel(id),
    publish: publishSession,
    async thread({botId,sessionKey,expectedId}) {
      const {store}=await getSessionStore(botId);
      const record=await store.get(sessionKey);
      if (!record?.nativePrepared || record.threadId!==expectedId) throw new Error("会话已变化，请刷新后再试。");
      return record.threadId;
    },
    async info(id) {
      const bot = await botStore.get(id);
      if (!bot) throw new Error("连接不存在，请刷新。");
      const link = await remote.info(bot);
      return {...link, revision:bot.updatedAt, name:bot.name, claimed:bot.quickPrivate === true,
        needsClaim:unclaimedQuick(bot), canLock:!bot.quickPrivate && !bot.allowedChatIds?.length && bot.allowedOpenIds?.length<=1,
        owner:bot.allowedOpenIds?.length===1 ? "…" + bot.allowedOpenIds[0].slice(-6) : ""};
    },
    async change({id,revision,version,action}) {
      const bot = await botStore.get(id);
      if (!bot || bot.updatedAt!==revision) throw new Error("连接设置已变化，请刷新后重试。");
      if (action==="lock") {
        checkRemoval(bot);
        if (removing.has(id) || serviceManager.isBusy(id)) throw locked("请等待机器人空闲。");
        publishing.add(id);
        try {
          const lockedBot = await serviceManager.lockPrivate(id,revision);
          if (unclaimedQuick(lockedBot)) return {pairing:await bindingManager.continueQuick(id)};
          await serviceManager.start(id);
          return {locked:true};
        } finally { publishing.delete(id); }
      }
      if (!["enable","disable"].includes(action)) throw new Error("不支持的操作");
      return changeAccess(bot,{revision,version,enabled:action==="enable"});
    },
    check:remote.diagnose
  } : null;

  async function handleApi(req, res, url) {
    if (desktop && url.pathname.startsWith("/api/plugin/")) return json(res,404,{error:"仅限插件内部接口"});
    if (req.method === "GET" && url.pathname === "/api/plugin/info") {
      return json(res, 200, { apiVersion: 1, quickPrivateChat:Boolean(quickClaims), recoverPrivateChat:Boolean(quickClaims), models: await readModelCatalog(undefined, { includeEfforts: true }),
        ...(quickClaims ? {removeBot:true, runtimeVersion:options.pluginVersion} : {}),
        ...(remote ? {desktopMode:true,desktopEligible:(await botStore.list()).filter(remote.eligible).length} : {}),
        sandboxes: BOT_SANDBOXES, reasoningEfforts: BOT_EFFORTS });
    }
    const link = remote && url.pathname.match(/^\/api\/plugin\/bots\/([a-zA-Z0-9_-]{1,100})\/remote$/);
    if (link && ["GET","POST"].includes(req.method)) {
      const id = link[1], bot = await botStore.get(id);
      if (!bot) throw Object.assign(new Error("未找到此机器人"), {statusCode:404});
      if (req.method === "GET") return json(res, 200, await remote.info(bot));
      const input = await readBody(req);
      return json(res, 200, await changeAccess(bot,input));
    }
    const removal = quickClaims && url.pathname.match(/^\/api\/plugin\/bots\/([a-zA-Z0-9_-]{1,100})\/removal$/);
    if (removal && ["GET","POST"].includes(req.method)) {
      const id=removal[1];
      if (removing.has(id)) throw locked("此机器人正在移除。");
      const bot=await botStore.get(id);
      if (!bot) throw Object.assign(new Error("未找到此机器人"), {statusCode:404});
      checkRemoval(bot);
      if (req.method === "GET") {
        if (serviceManager.isBusy(id)) throw locked("请等待机器人任务完成后移除。");
        return json(res,200,{botId:id,name:bot.name,platform:bot.platform,revision:bot.updatedAt});
      }
      const {expectedUpdatedAt} = await readBody(req);
      if (typeof expectedUpdatedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expectedUpdatedAt))
        throw Object.assign(new Error("缺少已确认的配置版本"), {statusCode:400});
      if (removing.has(id)) throw locked("此机器人正在移除。");
      removing.add(id);
      try {
        await serviceManager.remove(id,expectedUpdatedAt,checkRemoval,key=>bindingManager.forgetBot(key));
        remote?.forget(id);
        return json(res,200,{removed:true,botId:id});
      } finally { removing.delete(id); }
    }
    if (req.method === "GET" && url.pathname === "/api/plugin/sessions") {
      const { store } = await getSessionStore(url.searchParams.get("botId"));
      const records = await store.list();
      return json(res, 200, { total: records.length, sessions: records.slice(0, 100).map((s) => ({
        sessionKey: s.sessionKey, title:s.title, nativePrepared:s.nativePrepared===true, threadId: s.threadId, updatedAt: s.updatedAt,
        turns: s.history?.length || 0, compressed: Boolean(s.compressedSummary)
      })) });
    }
    if(quickClaims && req.method==="POST" && url.pathname==="/api/plugin/sessions/publish"){
      return json(res,200,await publishSession(await readBody(req)));
    }
    if (req.method === "POST" && url.pathname === "/api/codex/status") {
      return json(res, 200, await codexStatus.refresh());
    }
    const platformCliMatch = url.pathname.match(/^\/api\/platform-cli\/([a-zA-Z0-9_-]{1,100})(?:\/(check|authorize|cancel|enable))?$/);
    if (platformCliMatch) {
      if (removing.has(platformCliMatch[1])) throw locked("此机器人正在移除。");
      const bot = await botStore.get(platformCliMatch[1]);
      if (!bot) throw Object.assign(new Error("机器人不存在"), { statusCode: 404 });
      const action = platformCliMatch[2];
      if (req.method === "GET" && !action) return json(res, 200, await platformCliManager.getStatus(bot));
      if (req.method === "POST" && action === "enable") {
        if (maintenanceManager.getStatus().state === "running" || platformCliManager.isActive(bot.id)) throw new Error("请等待工具更新或授权完成");
        const info = await platformCliManager.getStatus(bot, true);
        if (!info.authorized || !info.supported) throw new Error("请先完成当前连接的 CLI 授权");
        const entry = (await serviceManager.listStatuses()).find((item) => item.bot.id === bot.id);
        if (entry?.service.queue.activeCount || entry?.service.queue.pendingCount) throw new Error("请等待当前机器人任务完成后应用配置");
        await botStore.update(bot.id, { platformCliEnabled: true });
        let applied = true;
        try { await serviceManager.start(bot.id); } catch { applied = false; }
        return json(res, 200, { ...info, applied, message: applied ? "CLI 已启用，正在连接机器人" : "CLI 配置已保存，请在任务完成后重新连接机器人" });
      }
      if (req.method === "POST" && ["check", "authorize", "cancel"].includes(action)) {
        if (action === "authorize") {
          if (maintenanceManager.getStatus().state === "running") throw new Error("请等待工具更新完成后授权");
          const entry = (await serviceManager.listStatuses()).find((item) => item.bot.id === bot.id);
          if (entry?.service.queue.activeCount || entry?.service.queue.pendingCount) throw new Error("请等待当前机器人任务完成后授权");
        }
        return json(res, 200, await (action === "authorize" ? platformCliManager.startAuthorization(bot)
          : action === "cancel" ? platformCliManager.cancelAuthorization(bot) : platformCliManager.getStatus(bot, true)));
      }
      throw Object.assign(new Error("不支持的 CLI 操作"), { statusCode: 405 });
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/cli/") && url.pathname !== "/api/cli/auth/cancel") {
      if (maintenanceManager.getStatus().state === "running") throw new Error("请等待工具更新完成后再授权");
      if (url.pathname === "/api/cli/configure" && (await cliTaskManager.getStatus()).authTask?.running) throw new Error("请先完成或取消正在进行的用户授权");
    }
    if (quickClaims && req.method === "POST" && url.pathname === "/api/plugin/quick-bindings") {
      if (maintenanceManager.getStatus().state === "running") throw new Error("请等待更新完成后再绑定");
      const {platform, name, autoStart} = await readBody(req);
      return json(res, 202, bindingManager.start({platform, name, quick:true, autoStart:autoStart === true}));
    }
    const resumeQuick = quickClaims && url.pathname.match(/^\/api\/plugin\/quick-bots\/([a-zA-Z0-9_-]{1,100})\/(resume|repair)$/);
    if (resumeQuick && req.method === "POST") {
      if (removing.has(resumeQuick[1])) throw locked("此机器人正在移除。");
      if (maintenanceManager.getStatus().state === "running") throw new Error("请等待更新完成后再继续验证");
      return json(res, 200, await bindingManager.continueQuick(resumeQuick[1],resumeQuick[2] === "repair"));
    }
    const quickMatch = quickClaims && url.pathname.match(/^\/api\/plugin\/quick-bindings\/([a-f0-9-]{36})(\/retry)?$/);
    if (quickMatch && req.method === "GET" && !quickMatch[2]) return json(res, 200, await bindingManager.quickStatus(quickMatch[1]));
    if (quickMatch?.[2] && req.method === "POST") return json(res, 200, await bindingManager.retryQuick(quickMatch[1]));
    if (req.method === "POST" && url.pathname === "/api/bindings") {
      if (maintenanceManager.getStatus().state === "running") throw new Error("请等待更新完成后再绑定");
      const {platform, name, configureFirst} = await readBody(req);
      return json(res, 202, bindingManager.start({platform, name, configureFirst}));
    }
    const bindingMatch = url.pathname.match(/^\/api\/bindings\/([a-f0-9-]+)(\/poll)?$/);
    if (bindingMatch) {
      if (req.method === "GET" || req.method === "POST") return json(res, 200, await bindingManager.get(bindingMatch[1], req.method === "POST"));
      if (req.method === "DELETE") return json(res, 200, bindingManager.cancel(bindingMatch[1]));
    }
    if (url.pathname === "/api/maintenance") {
      if (req.method === "GET") return json(res, 200, maintenanceManager.getStatus());
      if (req.method === "POST") {
        if (bindingManager.isActive() || platformCliManager.isActive()) throw new Error("请先完成或取消绑定与 CLI 授权，再执行更新");
        const { action } = await readBody(req);
        if (action !== "check") {
          const entries = await serviceManager.listStatuses();
          if (entries.some(({ service }) => service.queue.activeCount || service.queue.pendingCount)) throw new Error("请等待机器人任务完成后更新工具");
          const cli = await cliTaskManager.getStatus();
          if (cli.authTask?.running) throw new Error("请先完成或取消飞书用户授权");
        }
        return json(res, 202, maintenanceManager.start(action));
      }
    }
    if (req.method === "GET" && url.pathname === "/api/overview") {
      return json(res, 200, await buildOverview());
    }

    if (req.method === "GET" && url.pathname === "/api/system/status") {
      return json(res, 200, {
        system: {
          state: "running",
          uptimeMs: Date.now() - startedAt,
          nodeVersion: process.version,
          platform: process.platform,
          pid: process.pid,
          cwd: process.cwd(),
          workdir: config.codex.workdir,
          stateDir: config.runtime.stateDir,
          logDir: config.runtime.logDir,
          managerHost: config.manager.host,
          managerPort: config.manager.port,
          cliConfigDir: config.cli.configDir
        },
        codex: codexStatus.getStatus(),
        services: (await serviceManager.listStatuses()).map((entry) => ({ ...entry, bot: sanitizeBot(entry.bot) }))
      });
    }

    if (req.method === "POST" && url.pathname === "/api/services") {
      const body = await readBody(req);
      const action = body.action || "startAll";

      if (action === "startAll") {
        await serviceManager.startAll();
      } else if (action === "stopAll") {
        await serviceManager.stopAll();
      } else if (action === "restartAll") {
        await serviceManager.restartAll();
      } else {
        throw new Error("Unsupported global service action");
      }

      return json(res, 200, {
        ok: true,
        action,
        services: (await serviceManager.listStatuses()).map((entry) => ({ ...entry, bot: sanitizeBot(entry.bot) }))
      });
    }

    if (req.method === "GET" && url.pathname === "/api/bots") {
      const bots = await botStore.list();
      return json(res, 200, {
        bots: bots.map(sanitizeBot)
      });
    }

    if (req.method === "POST" && url.pathname === "/api/bots") {
      const body = await readBody(req);
      if (desktop && (publishing.has(body.id) || quickClaims.redeeming(body.id))) throw locked("请等待当前确认完成。");
      if (desktop) {
        const current = body.id ? await botStore.get(body.id) : null;
        if (body.id && !current) throw locked("连接已移除，请刷新。");
        if (unclaimedQuick(current)) throw locked("请先完成本人私聊验证，再修改配置。");
        if (current) body.expectedUpdatedAt ??= current.updatedAt;
        // Ownership comes from a verified scan, DM proof or native confirmation, not a form post.
        delete body.quickPrivate;
        if (current?.quickPrivate) {
          body.allowedChatIds = current.allowedChatIds;
          body.allowedOpenIds = current.allowedOpenIds;
          body.appId = current.appId;
        }
        const allowed = [body.allowedOpenIds ?? current?.allowedOpenIds, body.allowedChatIds ?? current?.allowedChatIds];
        if ((body.sandbox ?? current?.sandbox) === "workspace-write" && !allowed.some(ids => String(ids || "").replace(/[,\s]/g,"")))
          throw new Error("请先指定允许的用户或会话，再开放工作区写入权限。");
      }
      if (removing.has(body.id)) throw locked("此机器人正在移除。");
      if (platformCliManager.isActive(body.id)) throw new Error("请先完成或取消此机器人的 CLI 授权");
      const bot = await botStore.save(body);
      return json(res, 200, {
        bot: sanitizeBot(bot)
      });
    }

    const deleteBotMatch = url.pathname.match(/^\/api\/bots\/([^/]+)$/);
    if (req.method === "DELETE" && deleteBotMatch) {
      const botId = decodeURIComponent(deleteBotMatch[1]);
      if (desktop) {
        const bot = await botStore.get(botId);
        if (!bot || removing.has(botId)) throw locked("连接不存在或正在移除。");
        removing.add(botId);
        try {
          await serviceManager.remove(botId,bot.updatedAt,checkRemoval,key=>bindingManager.forgetBot(key));
          remote.forget(botId);
          return json(res,200,{ok:true});
        } finally { removing.delete(botId); }
      }
      if (platformCliManager.isActive(botId)) throw new Error("请先完成或取消此机器人的 CLI 授权");
      const entry = (await serviceManager.listStatuses()).find((item) => item.bot.id === botId);
      if (entry?.service.queue.activeCount || entry?.service.queue.pendingCount) throw new Error("请等待机器人任务完成后移除连接");
      await serviceManager.stop(botId);
      await botStore.delete(botId);
      serviceManager.clear(botId);
      return json(res, 200, { ok: true });
    }

    const serviceMatch = url.pathname.match(/^\/api\/bots\/([^/]+)\/service$/);
    if (req.method === "POST" && serviceMatch) {
      const botId = decodeURIComponent(serviceMatch[1]);
      const body = await readBody(req);
      const action = body.action || "start";
      let service = null;

      if (action === "start") {
        service = await serviceManager.start(botId);
      } else if (action === "stop") {
        service = await serviceManager.stop(botId);
      } else if (action === "restart") {
        service = await serviceManager.restart(botId);
      } else {
        throw new Error("Unsupported service action");
      }

      return json(res, 200, { service });
    }

    const skillMatch = url.pathname.match(/^\/api\/bots\/([^/]+)\/skills$/);
    if (req.method === "POST" && skillMatch) {
      const botId = decodeURIComponent(skillMatch[1]);
      const body = await readBody(req);
      const bot = await botStore.update(botId, {
        preferredSkills: Array.isArray(body.preferredSkills) ? body.preferredSkills : [],
        replySkillEnabled: body.replySkillEnabled,
        replySkillPath: body.replySkillPath || ""
      });
      return json(res, 200, {
        bot: sanitizeBot(bot)
      });
    }

    if (req.method === "GET" && url.pathname === "/api/sessions") {
      const botId = url.searchParams.get("botId");
      if (!botId) {
        throw new Error("Missing botId");
      }

      const { store } = await getSessionStore(botId);
      const sessions = await store.list();
      return json(res, 200, {
        sessions
      });
    }

    if (req.method === "GET" && url.pathname === "/api/session") {
      const botId = url.searchParams.get("botId");
      const sessionKey = url.searchParams.get("sessionKey");
      if (!botId || !sessionKey) {
        throw new Error("Missing botId or sessionKey");
      }

      const { store } = await getSessionStore(botId);
      const session = await store.get(sessionKey);
      return json(res, 200, {
        session
      });
    }

    if (req.method === "POST" && url.pathname === "/api/session/compress") {
      const body = await readBody(req);
      const { botId, sessionKey } = body;
      if (!botId || !sessionKey) {
        throw new Error("Missing botId or sessionKey");
      }
      const entry = (await serviceManager.listStatuses()).find((item) => item.bot.id === botId);
      if (entry?.service.queue.activeCount || entry?.service.queue.pendingCount) throw new Error("请等待当前机器人的任务完成后压缩上下文");

      const { store } = await getSessionStore(botId);
      const session = await store.update(sessionKey, (current) => {
        if (!current) {
          throw new Error("Session not found");
        }

        return compressSessionRecord(current);
      });

      return json(res, 200, {
        session
      });
    }

    if (req.method === "GET" && url.pathname === "/api/skills") {
      const botId = url.searchParams.get("botId");
      const bot = botId ? await botStore.get(botId) : null;
      const skills = await listSkills(config.skills.roots, {
        bundledRoots: config.skills.bundledRoots,
        selectedPaths: bot?.preferredSkills || [],
        replySkillPath: bot?.replySkillPath || config.skills.replySkillDefault
      });

      return json(res, 200, {
        skills,
        replySkillDefault: config.skills.replySkillDefault
      });
    }

    if (req.method === "GET" && url.pathname === "/api/cli/status") {
      return json(res, 200, await cliTaskManager.getStatus());
    }

    if (req.method === "POST" && url.pathname === "/api/cli/configure") {
      const body = await readBody(req);
      const bot = await botStore.get(body.botId);
      if (!bot) {
        throw new Error("Bot not found");
      }

      if ((bot.platform || "feishu") !== "feishu") throw new Error("仅飞书机器人支持飞书 CLI 授权");
      return json(res, 200, await cliTaskManager.configureForBot(bot));
    }

    if (req.method === "POST" && url.pathname === "/api/cli/auth/start") {
      const body = await readBody(req);
      return json(res, 200, await cliTaskManager.startAuthorization(body));
    }

    if (req.method === "POST" && url.pathname === "/api/cli/auth/cancel") {
      return json(res, 200, await cliTaskManager.cancelAuthorization());
    }

    return false;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
        return json(res, 403, { error: "管理服务仅允许通过本机地址访问" });
      }
      if (options.privateRequest && await options.privateRequest(req, res, url)) return;

      if (url.pathname.startsWith("/api/")) {
        if (!["GET", "HEAD"].includes(req.method) && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
          return json(res, 403, { error: "不允许跨站操作本地机器人" });
        }
        const handled = await handleApi(req, res, url);
        if (handled !== false) {
          return;
        }
      }

      const requestedPath = url.pathname === "/" ? "/index.html" : url.pathname;
      const filePath = path.normalize(path.join(publicRoot, requestedPath));
      if (!filePath.startsWith(publicRoot + path.sep)) {
        return text(res, 403, "Forbidden");
      }

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        return text(res, 404, "Not found");
      }

      const extension = path.extname(filePath);
      const contentType =
        extension === ".html"
          ? "text/html; charset=utf-8"
          : extension === ".css"
            ? "text/css; charset=utf-8"
            : extension === ".js"
              ? "application/javascript; charset=utf-8"
              : "text/plain; charset=utf-8";

      return text(res, 200, fs.readFileSync(filePath, "utf8"), contentType);
    } catch (error) {
      return json(res, error.statusCode || 500, {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  return {
    getAddress() { return server.address(); },
    desktopBridge,
    checkDesktopIndex:remote?.diagnose,
    async getShutdownStatus({connectionKey} = {}) {
      const entries = await serviceManager.listStatuses();
      return { busy: removing.size > 0 || publishing.size > 0 || Boolean(serviceManager.changing?.()) || entries.some(({ service }) => service.queue.activeCount || service.queue.pendingCount) ||
        maintenanceManager.getStatus().state === "running" || bindingManager.isActive() || Boolean(quickClaims?.busy()) ||
        platformCliManager.isActive() || Boolean(cliTaskManager.isActive?.()),
        ...(connectionKey ? {keys:entries.filter(e=>["running","starting"].includes(e.service.state)).map(e=>connectionKey(e.bot))} : {}) };
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        if (options.socketPath) server.listen(options.socketPath, resolve);
        else server.listen(config.manager.port, config.manager.host, resolve);
      });
      void (quickClaims && options.restoreConnection ? serviceManager.restoreConnections(options.restoreConnection) : serviceManager.startAutoStartBots()).catch((error) => {
        console.error("Failed to auto-start bots", error);
      });
    },

    async stop() {
      platformCliManager.close();
      bindingManager.close();
      maintenanceManager.close();
      await serviceManager.stopAll();
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error && error.code !== "ERR_SERVER_NOT_RUNNING") {
            reject(error);
            return;
          }
          resolve();
        });
        // Renderer polling or an unfinished HTTP body must not keep an idle app alive.
        server.closeAllConnections();
      });
    }
  };
}
