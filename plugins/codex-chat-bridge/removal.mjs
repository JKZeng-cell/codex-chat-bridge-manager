import {randomBytes} from "node:crypto";

const platforms={feishu:"飞书",wecom:"企业微信",weixin:"微信",dingtalk:"钉钉"};
const privateReply=value=>({content:[],_meta:{"chat-bridge/removal":value}});

export function createRemoval({inspect,erase,now=Date.now}) {
  const offers=new Map();
  async function target(id) {
    const v=await inspect(id);
    if(v?.botId!==id || !Object.hasOwn(platforms,v.platform) || typeof v.name!=="string" ||
       !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.revision))
      throw new Error("未能核对机器人，没有移除连接。");
    return {botId:id,revision:v.revision,platform:v.platform,name:v.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu," ").slice(0,120)};
  }
  async function remove(v) {
    const result=await erase(v.botId,v.revision);
    if (result?.removed!==true || result.botId!==v.botId) throw new Error("后台未确认移除结果，请刷新列表核对，不要重复提交。");
    return {removed:true,botId:v.botId};
  }
  return {
    async preview({botId,dismiss}) {
      for(const [key,v] of offers) if(v.expiresAt<=now()) offers.delete(key);
      if(dismiss) { offers.delete(dismiss); return privateReply({closed:true}); }
      const v=await target(botId);
      if(offers.size>=32) throw new Error("等待确认的操作过多，请关闭多余的确认框。");
      const ticket=randomBytes(24).toString("base64url"),expiresAt=now()+90000;
      offers.set(ticket,{...v,expiresAt});
      return privateReply({ticket,expiresAt,botId,name:v.name,platform:v.platform});
    },
    async apply(ticket) {
      const v=offers.get(ticket); offers.delete(ticket);
      if(!v || v.expiresAt<=now()) throw new Error("移除确认已过期或已取消，没有再次提交。");
      return privateReply(await remove(v));
    },
    async confirmed(id,confirm) {
      const v=await target(id);
      await confirm("从本插件移除「"+v.name+"」（"+platforms[v.platform]+"，标识 "+id+"）？将断开本机绑定，保留平台机器人、聊天记录和 Codex 会话。");
      return remove(v);
    }
  };
}
