import { randomInt, timingSafeEqual } from "node:crypto";

const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const proofMessage = /^\/pair(?:\s|$)/i;
const validSender = id => typeof id === "string" && /^[^\s,\x00-\x1f\x7f]{1,256}$/u.test(id);
export const unclaimedQuick = b => Boolean(b?.quickPrivate && b.requireAccessList && b.sandbox === "read-only" &&
  b.updatedAt && !b.allowedOpenIds?.length && !b.allowedChatIds?.length);
export const verifiedScanner = (platform, credentials) => {
  if (platform === "feishu" && typeof credentials.scannerOpenId === "string" && /^ou_[a-zA-Z0-9]{1,128}$/.test(credentials.scannerOpenId)) return credentials.scannerOpenId;
  return platform === "weixin" && validSender(credentials.platformConfig?.ownerId) ? credentials.platformConfig.ownerId : "";
};

// Codes stay in the private worker's memory, bound to a single staged bot revision.
// Losing the worker cannot turn an unclaimed listener into an unrestricted bot.
export function createQuickClaims(store, { now = Date.now, ttl = 600000 } = {}) {
  const pending = new Map(), hints = new Map();
  function active(id) {
    const p = pending.get(id);
    if (p && !p.busy && p.until <= now()) { p.state = "expired"; p.code = ""; pending.delete(id); }
    return pending.get(id);
  }
  return {
    waiting: id => Boolean(active(id)),
    redeeming: id => Boolean(active(id)?.busy),
    forget(id) {
      const p = active(id);
      if (p) { p.code = ""; p.state = "expired"; pending.delete(id); }
      hints.delete(id);
    },
    resume: bot => {
      const p = active(bot.id);
      return p?.revision === bot.updatedAt ? p.view : null;
    },
    busy: () => [...pending.keys()].some(id => Boolean(active(id))),
    finishVerified(bot) {
      const p = active(bot.id);
      if (p?.revision === bot.updatedAt) { p.state = "ready"; p.code = ""; pending.delete(bot.id); }
    },
    firstHint(id, sender) {
      for (const [key, entry] of hints) if (entry.until <= now()) hints.delete(key);
      if (!hints.has(id) && hints.size >= 128) return false;
      const entry = hints.get(id) || {until:now()+60000, senders:new Set()};
      if (entry.senders.size >= 12 || entry.senders.has(sender)) return false;
      hints.set(id,entry); entry.senders.add(sender); return true;
    },
    arm(bot, autoStart) {
      if (active(bot.id) || !unclaimedQuick(bot)) throw new Error("该机器人不能重新配对。");
      const chars = Array.from({length:10}, () => alphabet[randomInt(alphabet.length)]).join("");
      const p = { code:chars.slice(0,5)+"-"+chars.slice(5), state:"claim", until:now()+ttl, revision:bot.updatedAt, autoStart:autoStart === true };
      pending.set(bot.id,p);
      p.view = () => {
        active(bot.id);
        return {phase:p.state, ...(p.state === "claim" ? {code:p.code, expiresAt:p.until} : {})};
      };
      return p.view;
    },
    async redeem(id, sender, text) {
      const p = active(id);
      if (!p || p.busy || !validSender(sender)) return null;
      const match = /^\/pair\s+([A-Z2-9]{5}-[A-Z2-9]{5})(?:\s+([\s\S]*))?$/i.exec(text);
      if (!match || !timingSafeEqual(Buffer.from(p.code), Buffer.from(match[1].toUpperCase()))) return null;
      p.busy = true;
      try {
        const saved = await store.claimQuick(id, sender, p.revision, p.autoStart);
        p.state = "ready";
        return { saved, question:(match[2] || "").trim().replace(new RegExp(p.code, "gi"), "[已隐藏]") };
      } catch (error) {
        p.state = "expired"; throw error;
      } finally { p.code = ""; pending.delete(id); }
    }
  };
}

// Gate every inbound feature, including help, history and attachments, before
// parsing a command. In particular a proof or its replay never reaches Codex.
export async function quickInbound(config, { userId, chatId, chatType, text }, claim, firstHint) {
  if (!config.bot?.quickPrivate) return { text };
  const {allowedOpenIds: users, allowedChatIds: chats} = config.feishu;
  if (!validSender(userId) || !chatId || !["p2p","group"].includes(chatType)) return null;
  const command = (text || "").replace(/[\u200b\ufeff]/g,"").trim();
  if (proofMessage.test(command)) {
    if (chatType !== "p2p" || users.size || chats.size || !claim) return null;
    const result = await claim(userId,command);
    if (!result) return firstHint?.(userId) ? {hint:"首条连接消息无效或已过期。请在 Codex 的机器人卡片点「继续验证」，复制最新消息后私聊发送。"} : null;
    if (!config.feishu.allowedOpenIds.has(userId)) return null;
    return !result.question || proofMessage.test(result.question) ? { paired:true } : {text:result.question};
  }
  if (/\/pair\s+[A-Z2-9]{5}-[A-Z2-9]{5}\b/i.test(command)) return null;
  if (!users.size && !chats.size) {
    return chatType === "p2p" && command && firstHint?.(userId) ? {hint:"首次使用，请在 Codex 机器人卡片点「继续验证」，将显示的连接消息私聊发给我，可附上你的问题。"} : null;
  }
  if (chatType === "group" && !chats.has(chatId) ||
      users.size && !users.has(userId) || chats.size && !chats.has(chatId)) return null;
  return {text};
}
