import { randomBytes } from "node:crypto";

const privateResult = data => ({content:[], _meta:{"chat-bridge/directory":data}});
const platforms = new Set(["feishu","wecom","weixin","dingtalk"]);
const states = new Set(["starting","running","stopping","stopped","error"]);

// Tickets belong to this stdio instance and are delivered only to the view.
// Preparing the confirmation must not read the directory or wake a worker.
export function createPanelDirectory(readRows, now = Date.now) {
  const grants = new Map();
  function issue(action, until, preferences) {
    const ticket = randomBytes(24).toString("base64url");
    grants.set(ticket,{action,until,preferences}); return {ticket,expiresAt:until};
  }
  return async ({action,ticket,preferences}) => {
    for (const [k,v] of grants) if (v.until <= now()) grants.delete(k);
    if (action === "prepare") {
      if (grants.size >= 64) throw new Error("打开的确认面板过多，请稍后重试。");
      return privateResult(issue("show",now()+90000,preferences===true));
    }
    const grant=grants.get(ticket);
    grants.delete(ticket);
    if (action === "close") return privateResult({closed:true});
    if (!grant || grant.action !== action) throw new Error("本次查看已结束，请再次选择「显示连接」。");
    const until=action === "show" ? now()+600000 : grant.until;
    const bots=(await readRows()).map(({bot:b,service:s}) => ({
      id:b.id, name:typeof b.name==="string"?b.name.slice(0,300):"", platform:platforms.has(b.platform || "feishu")?(b.platform || "feishu"):"unknown",
      state:states.has(s.state)?s.state:"unknown", busy:Boolean(s.queue?.activeCount || s.queue?.pendingCount),
      ...(grant.preferences ? {revision:b.updatedAt,preferences:{memory:b.sessionThreadsEnabled!==false,autoStart:b.autoStart===true}} : {}),
      needsFirstChat:Boolean(b.quickPrivate && b.requireAccessList && b.sandbox==="read-only" && !b.allowedChatIds?.length && !b.allowedOpenIds?.length)
    }));
    if (now() >= until) throw new Error("本次查看已过期，请再次选择「显示连接」。");
    return privateResult({...issue("refresh",until,grant.preferences),bots});
  };
}
