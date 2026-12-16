import { buildRuntimeConfigFromBot } from "./config.js";
import { createBridgeRuntime } from "./bridgeRuntime.js";
import { createPlatformRuntime } from "./platformRuntime.js";
import { resolveBotTimeouts } from "./runTimeouts.js";
import { unclaimedQuick } from "./quickChat.js";

function keepRecent(items, limit = 100) {
  return items.slice(-limit);
}

export function createServiceManager(config, botStore, options = {}) {
  const runtimes = new Map();
  const runtimeLogs = new Map();
  const runtimeVersions = new Map();
  const operations = new Map();
  const runtimeFactory = options.createRuntime || ((runtimeConfig, hooks) =>
    runtimeConfig.bot.platform === "feishu" ? createBridgeRuntime(runtimeConfig, hooks) : createPlatformRuntime(runtimeConfig, hooks));

  function versionOf(bot) {
    const { createdAt, updatedAt, ...settings } = bot;
    return JSON.stringify(settings);
  }

  function serialize(botId, action) {
    const previous = operations.get(botId) || Promise.resolve();
    const operation = previous.catch(() => {}).then(action);
    operations.set(botId, operation);
    return operation.finally(() => {
      if (operations.get(botId) === operation) operations.delete(botId);
    });
  }

  function assertIdle(runtime) {
    const queue = runtime?.getStatus().queue;
    if (queue?.activeCount || queue?.pendingCount) {
      throw new Error("机器人仍有执行中或排队的任务，请等待完成后再应用配置或重启。");
    }
  }

  function appendLog(botId, entry) {
    const next = keepRecent([...(runtimeLogs.get(botId) || []), entry], 120);
    runtimeLogs.set(botId, next);
  }

  function createRuntime(bot, restoreLocked = false) {
    if (bot.requireAccessList && !bot.allowedChatIds?.length && !bot.allowedOpenIds?.length &&
        !(bot.quickPrivate && options.quickClaims?.waiting(bot.id)) &&
        !(restoreLocked && options.quickClaims && unclaimedQuick(bot))) {
      throw new Error("请先为此机器人设置允许的用户或会话，再启动连接");
    }
    const runtimeConfig = buildRuntimeConfigFromBot(bot, config);
    const runtime = runtimeFactory(runtimeConfig, {
      remote:options.remote,
      quickHint: sender => options.quickClaims?.firstHint(bot.id,sender),
      claimQuick: async (sender, text) => {
        if (!bot.quickPrivate || runtimes.get(bot.id) !== runtime) return null;
        const result = await options.quickClaims?.redeem(bot.id, sender, text);
        if (!result || runtimes.get(bot.id) !== runtime) return null;
        runtimeConfig.feishu.allowedOpenIds = new Set(result.saved.allowedOpenIds);
        runtimeVersions.set(bot.id,versionOf(result.saved));
        return {question:result.question};
      },
      onLog: (entry) => appendLog(bot.id, entry),
      onStateChange: (entry) => appendLog(bot.id, { ...entry, timestamp: new Date().toISOString() })
    });

    runtimes.set(bot.id, runtime);
    runtimeVersions.set(bot.id, versionOf(bot));
    return runtime;
  }

  async function getRuntime(botId) {
    const bot = await botStore.get(botId);
    if (!bot) {
      throw new Error("Bot not found");
    }
    const current = runtimes.get(botId);
    if (current && runtimeVersions.get(botId) === versionOf(bot)) {
      return current;
    }
    if (current) {
      assertIdle(current);
      await current.stop();
    }

    return createRuntime(bot);
  }

  return {
    changing: () => operations.size > 0,
    isBusy(id) {
      const queue = runtimes.get(id)?.getStatus().queue;
      return operations.has(id) || Boolean(queue?.activeCount || queue?.pendingCount);
    },
    transportState(id) { return runtimes.get(id)?.getStatus().state || "stopped"; },
    privateEventSeen(id) { return Boolean(runtimes.get(id)?.getStatus().lastPrivateEventAt); },
    async listStatuses() {
      const bots = await botStore.list();
      return Promise.all(
        bots.map(async (bot) => {
          const runtime = runtimes.get(bot.id);
          return {
            bot,
            service: runtime
              ? {
                  ...runtime.getStatus(),
                  configurationChanged: runtimeVersions.get(bot.id) !== versionOf(bot)
                }
              : {
                  botId: bot.id,
                  botName: bot.name,
                  state: "stopped",
                  queue: { activeCount: 0, pendingCount: 0 },
                  startedAt: "",
                  stoppedAt: "",
                  lastError: "",
                  lastMessageAt: "",
                  workdir: bot.workdir || config.codex.workdir,
                  model: bot.model || config.codex.model,
                  ...resolveBotTimeouts(bot, config.codex),
                  configurationChanged: false,
                  logDir: "",
                  sessionStorePath: "",
                  reconnectInfo: null
                },
            logs: runtimeLogs.get(bot.id) || []
          };
        })
      );
    },

    async start(botId) {
      return serialize(botId, async () => {
        const runtime = await getRuntime(botId);
        return runtime.start();
      });
    },

    async stop(botId) {
      return serialize(botId, async () => {
        const runtime = runtimes.get(botId);
        assertIdle(runtime);
        return runtime ? runtime.stop() : { botId, state: "stopped" };
      });
    },

    async restart(botId) {
      return serialize(botId, async () => {
        const bot = await botStore.get(botId);
        if (!bot) throw new Error("Bot not found");
        const current = runtimes.get(botId);
        assertIdle(current);
        if (current) await current.stop();
        // A websocket restart alone retains the old runner and credentials.
        const runtime = createRuntime(bot);
        return runtime.start();
      });
    },

    async startAutoStartBots() {
      const bots = await botStore.list();
      await Promise.all(bots.filter((item) => item.autoStart).map(async (bot) => {
        try { await this.start(bot.id); }
        catch (error) { appendLog(bot.id, { timestamp: new Date().toISOString(), level: "error", message: error.message }); }
      }));
    },

    async restoreConnections(matches) {
      const bots = await botStore.list();
      await Promise.all(bots.filter(matches).map(b => serialize(b.id, async () => {
        const bot = await botStore.get(b.id);
        if (!bot || !matches(bot) || runtimes.has(b.id)) return;
        // An unclaimed quick bot can receive the pairing hint, never a task:
        // no owner, access rule or first-message code is minted during upgrade.
        await createRuntime(bot, true).start();
      }).catch(error => appendLog(b.id, {timestamp:new Date().toISOString(),level:"error",message:error.message}))));
    },

    async lockPrivate(id,revision) {
      return serialize(id,async()=>{
        const current=runtimes.get(id);
        const bot=await botStore.get(id);
        if (!bot || bot.updatedAt!==revision || bot.quickPrivate || bot.allowedChatIds?.length || bot.allowedOpenIds?.length>1)
          throw new Error("连接或允许名单已变化，请重新确认。");
        assertIdle(current);
        if (current) await current.stop();
        const saved=await botStore.lockPrivate(id,revision);
        runtimes.delete(id);
        runtimeVersions.delete(id);
        return saved;
      });
    },

    remove(botId, revision, check, forgotten) {
      if (operations.has(botId)) return Promise.reject(Object.assign(new Error("机器人的运行状态正在变化，请重新确认。"),{statusCode:423}));
      return serialize(botId, async () => {
        await botStore.delete(botId, {expectedUpdatedAt:revision, beforeDelete:async bot => {
          check(bot);
          const runtime = runtimes.get(botId);
          const queue = runtime?.getStatus().queue;
          if (queue?.activeCount || queue?.pendingCount) throw Object.assign(new Error("机器人还有正在处理的任务"), {statusCode:423});
          if (runtime) await runtime.stop();
        }});
        runtimeLogs.delete(botId); runtimes.delete(botId); runtimeVersions.delete(botId);
        forgotten(botId);
      });
    },

    async startAll() {
      const bots = await botStore.list();
      for (const bot of bots) {
        await this.start(bot.id);
      }
    },

    async stopAll() {
      const ids = [...runtimes.keys()];
      for (const botId of ids) {
        await this.stop(botId);
      }
    },

    async restartAll() {
      const bots = await botStore.list();
      for (const bot of bots) {
        await this.restart(bot.id);
      }
    },

    getLogs(botId) {
      return runtimeLogs.get(botId) || [];
    },

    clear(botId) {
      runtimeLogs.delete(botId);
      runtimes.delete(botId);
      runtimeVersions.delete(botId);
    }
  };
}
