import crypto from "node:crypto";
import { assertPlatform, trustedWeixinBase } from "./platforms.js";
import { timeoutMinutes } from "./runTimeouts.js";
import { BOT_EFFORTS, BOT_SANDBOXES, policyChoice } from "./botPolicy.js";

import { queueFileOperation, readJsonFile, updateJsonFile } from "./fileStore.js";

function toArray(value) {
  if (!value) {
    return [];
  }

  return Array.isArray(value)
    ? value.map((item) => String(item).trim()).filter(Boolean)
    : String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

function normalizeBotRecord(input, current = null) {
  const now = new Date(Math.max(Date.now(), (Date.parse(current?.updatedAt) || 0) + 1)).toISOString();
  const id = current?.id || input.id || crypto.randomUUID();

  return {
    id,
    platform: assertPlatform(current?.platform || input.platform || "feishu"),
    platformConfig: { ...(current?.platformConfig || {}), ...(input.platformConfig || {}) },
    name: String(input.name || current?.name || "Feishu Bot").trim(),
    appId: String(input.appId || current?.appId || "").trim(),
    appSecret: String(input.appSecret || current?.appSecret || "").trim(),
    commandPrefix: String(input.commandPrefix || current?.commandPrefix || "/codex").trim(),
    allowedChatIds: toArray(input.allowedChatIds ?? current?.allowedChatIds),
    allowedOpenIds: toArray(input.allowedOpenIds ?? current?.allowedOpenIds),
    requireAccessList: current?.requireAccessList ?? (input.requireAccessList === true),
    ...(current?.quickPrivate || (!current && input.quickPrivate === true) ? { quickPrivate: true } : {}),
    cliIdentity: String(input.cliIdentity || current?.cliIdentity || "bot").trim() || "bot",
    preferCli: input.preferCli ?? current?.preferCli ?? true,
    platformCliEnabled: input.platformCliEnabled ?? current?.platformCliEnabled ?? false,
    allowPlainTextInP2P: input.allowPlainTextInP2P ?? current?.allowPlainTextInP2P ?? true,
    attachmentsEnabled: input.attachmentsEnabled ?? current?.attachmentsEnabled ?? true,
    streamingCardEnabled: input.streamingCardEnabled ?? current?.streamingCardEnabled ?? true,
    grantRequesterManageAccess:
      input.grantRequesterManageAccess ?? current?.grantRequesterManageAccess ?? true,
    sessionThreadsEnabled: input.sessionThreadsEnabled ?? current?.sessionThreadsEnabled ?? true,
    replySkillEnabled: input.replySkillEnabled ?? current?.replySkillEnabled ?? true,
    replySkillPath: String(input.replySkillPath || current?.replySkillPath || "").trim(),
    preferredSkills: toArray(input.preferredSkills ?? current?.preferredSkills),
    workdir: String(input.workdir || current?.workdir || "").trim(),
    model: String(input.model ?? current?.model ?? "").trim(),
    sandbox: policyChoice(input.sandbox ?? current?.sandbox, BOT_SANDBOXES, "机器人沙箱"),
    reasoningEffort: policyChoice(input.reasoningEffort ?? current?.reasoningEffort, BOT_EFFORTS, "推理强度"),
    maxConcurrentJobs: Number(input.maxConcurrentJobs ?? current?.maxConcurrentJobs ?? 1) || 1,
    taskTimeoutMinutes: timeoutMinutes(input.taskTimeoutMinutes !== undefined ? input.taskTimeoutMinutes : current?.taskTimeoutMinutes, "任务总时限"),
    idleTimeoutMinutes: timeoutMinutes(input.idleTimeoutMinutes !== undefined ? input.idleTimeoutMinutes : current?.idleTimeoutMinutes, "无输出超时"),
    autoStart: input.autoStart ?? current?.autoStart ?? true,
    createdAt: current?.createdAt || now,
    updatedAt: now
  };
}

function validateBotRecord(bot) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(bot.id)) throw new Error("机器人标识无效");
  if (bot.appSecret === "[object Object]") throw new Error("机器人密钥格式无效");
  if (!bot.name) {
    throw new Error("Bot name is required");
  }

  if (!bot.appId) {
    throw new Error("机器人 ID 不能为空");
  }

  if (!bot.appSecret) {
    throw new Error("机器人密钥不能为空");
  }

  if (bot.platform === "weixin") trustedWeixinBase(bot.platformConfig.baseUrl);
  return bot;
}

export const untouchedStaged = b => Boolean(b && !b.quickPrivate && b.requireAccessList && b.sandbox === "read-only" && b.createdAt &&
  b.updatedAt === b.createdAt && !b.autoStart && !b.attachmentsEnabled && !b.grantRequesterManageAccess &&
  !b.allowedOpenIds?.length && !b.allowedChatIds?.length);

export function createBotStore(filePath, options = {}) {
  const seedBots = Array.isArray(options.seedBots) ? options.seedBots : [];

  async function ensureSeeded() {
    if (!seedBots.length) return;
    const existing = await readJsonFile(filePath, null);
    if (existing != null || seedBots.length === 0) {
      return;
    }

    await updateJsonFile(
      filePath,
      () => ({
        bots: seedBots.map((bot) => validateBotRecord(normalizeBotRecord(bot)))
      }),
      { bots: [] }
    );
  }

  return {
    async list() {
      await ensureSeeded();
      const data = await queueFileOperation(filePath, () => readJsonFile(filePath, { bots: [] }));
      return Array.isArray(data?.bots)
        ? [...data.bots].sort((left, right) => left.name.localeCompare(right.name))
        : [];
    },

    async get(id) {
      const bots = await this.list();
      return bots.find((bot) => bot.id === id) || null;
    },

    async save(input) {
      await ensureSeeded();
      let savedBot = null;

      return updateJsonFile(
        filePath,
        (current) => {
          const bots = Array.isArray(current?.bots) ? [...current.bots] : [];
          const index = bots.findIndex((bot) => bot.id === input.id);
          const currentBot = index >= 0 ? bots[index] : null;
          if (Object.hasOwn(input, "expectedUpdatedAt") && (!currentBot || currentBot.updatedAt !== input.expectedUpdatedAt)) {
            throw Object.assign(new Error("机器人配置已变化，请重新读取后确认"), { statusCode: 409 });
          }
          const nextBot = validateBotRecord(normalizeBotRecord(input, currentBot));
          if (bots.some((bot) => bot.id !== nextBot.id && (bot.platform || "feishu") === nextBot.platform && bot.appId === nextBot.appId)) {
            throw new Error("此机器人已经绑定，请从连接卡片进入管理");
          }
          savedBot = nextBot;

          if (index >= 0) {
            bots[index] = nextBot;
          } else {
            bots.push(nextBot);
          }

          return {
            bots
          };
        },
        { bots: [] }
      ).then(() => savedBot);
    },

    async update(id, patch) {
      const current = await this.get(id);
      if (!current) {
        throw new Error("Bot not found");
      }

      return this.save({
        ...current,
        ...patch,
        expectedUpdatedAt: patch.expectedUpdatedAt ?? current.updatedAt,
        id
      });
    },

    async adoptUnconfigured(id, platform, credentials, owner, autoStart) {
      let saved = null;
      await updateJsonFile(filePath, data => {
        const bots = [...(data?.bots || [])], i = bots.findIndex(b => b.id === id), b = bots[i];
        if (!untouchedStaged(b) || b.platform !== platform ||
            b.appId !== credentials.appId || b.appSecret !== credentials.appSecret) return data;
        saved = validateBotRecord({...b,quickPrivate:true,allowedOpenIds:owner?[owner]:[],
          autoStart:Boolean(owner && autoStart),updatedAt:new Date().toISOString()});
        bots[i]=saved; return {...data,bots};
      },{bots:[]});
      return saved;
    },

    async lockPrivate(id, revision) {
      let saved;
      await updateJsonFile(filePath, data => {
        const bots = [...data.bots], index = bots.findIndex(b => b.id === id), bot = bots[index];
        if (!bot || bot.updatedAt !== revision || bot.quickPrivate || bot.allowedChatIds?.length || bot.allowedOpenIds?.length > 1)
          throw new Error("只支持没有群聊、最多允许一名用户的原连接，请刷新后确认。");
        const locked = {...bot,quickPrivate:true,requireAccessList:true};
        saved = validateBotRecord(normalizeBotRecord({sandbox:"read-only",sessionThreadsEnabled:true,
          allowPlainTextInP2P:true,attachmentsEnabled:false,grantRequesterManageAccess:false},locked));
        bots[index] = saved;
        return {...data,bots};
      });
      return saved;
    },

    async claimQuick(id, sender, expectedUpdatedAt, autoStart) {
      let saved;
      await updateJsonFile(filePath, data => {
        const bots = [...(data?.bots || [])], index = bots.findIndex(b => b.id === id), bot = bots[index];
        if (!bot || !bot.quickPrivate || !bot.requireAccessList || bot.sandbox !== "read-only" ||
            bot.updatedAt !== expectedUpdatedAt || bot.allowedOpenIds?.length || bot.allowedChatIds?.length ||
            typeof sender !== "string" || !/^[^\s,\x00-\x1f\x7f]{1,256}$/u.test(sender)) {
          throw new Error("绑定状态已变化，未更改机器人权限。");
        }
        saved = validateBotRecord(normalizeBotRecord({allowedOpenIds:[sender], autoStart:autoStart === true},bot));
        bots[index] = saved; return {...data,bots};
      },{bots:[]});
      return saved;
    },

    async delete(id, {expectedUpdatedAt, beforeDelete} = {}) {
      await ensureSeeded();

      return updateJsonFile(
        filePath,
        async (current) => {
          const bots = current?.bots || [], bot = bots.find(b => b.id === id);
          if (expectedUpdatedAt !== undefined) {
            if (!bot) throw Object.assign(new Error("未找到此机器人"), {statusCode:404});
            if (bot.updatedAt !== expectedUpdatedAt) throw Object.assign(new Error("机器人配置已变化"), {statusCode:409});
          }
          // Check and stop the matching revision inside the serialized file update.
          if (bot && beforeDelete) await beforeDelete(bot);
          return {...current, bots:bots.filter(b => b.id !== id)};
        },
        { bots: [] }
      );
    }
  };
}
