import {createHash} from "node:crypto";

export function connectionKey(bot) {
  if (!bot || typeof bot.id !== "string" || typeof bot.updatedAt !== "string" || !bot.updatedAt)
    throw new Error("无法核对原有连接，未开始更新。");
  return createHash("sha256").update(JSON.stringify([bot.id,bot.updatedAt])).digest("base64url");
}
export function activeKeys(rows) {
  if (!Array.isArray(rows) || rows.some(r=>!["running","starting","stopped","stopping","error"].includes(r.service?.state)))
    throw new Error("无法识别旧后台的连接状态，未开始更新。");
  return rows.filter(r=>["running","starting"].includes(r.service.state)).map(r=>connectionKey(r.bot));
}
export function checkedKeys(keys) {
  if (!Array.isArray(keys) || keys.length>256 || keys.some(k=>typeof k!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(k)) ||
      new Set(keys).size!==keys.length) throw new Error("无法安全恢复原有连接，未开始更新。");
  return new Set(keys);
}
