import { isAppNavigation } from "./desktop-policy.js";

const actions = new Set(["info","start","status","resume","repair","cancel","retry","check","publish"]);

export function registerBridgeIpc({ipcMain,getWindow,origin,bridge,dialog,shell}) {
  const channel="desktop:bridge";
  function guard(event) {
    const contents=getWindow()?.webContents;
    if (!contents || contents.isDestroyed?.() || event.sender!==contents ||
        event.senderFrame!==contents.mainFrame || !isAppNavigation(event.senderFrame?.url,origin))
      throw new Error("仅允许在桌面工作台管理连接。");
  }
  ipcMain.handle(channel,async (event,action,data)=>{
    guard(event);
    if (actions.has(action)) return bridge[action](data);
    if (action==="open") {
      const id=await bridge.thread(data);
      if (typeof id!=="string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id))
        throw new Error("没有可打开的原生会话。");
      guard(event);
      try { await shell.openExternal("codex://threads/"+id); }
      catch { throw new Error("请安装 Codex 桌面客户端，或从 Codex 会话列表打开。"); }
      return true;
    }
    if (action!=="change" || !["lock","enable","disable"].includes(data?.action)) throw new Error("未知操作。");
    const state=await bridge.info(data.id);
    const lock=data.action==="lock", enable=data.action==="enable";
    if (state.revision!==data.revision || state.version!==data.version ||
        (lock ? !state.canLock : enable===state.enabled || (enable && !state.eligible)))
      throw new Error("连接状态已变化，请刷新后再试。");
    const name=String(state.name).replace(/[\p{Cc}\p{Cf}]/gu,"").slice(0,80);
    const title=lock?"切换为本人私聊":enable?"开启电脑模式":"关闭电脑模式";
    const detail=lock ?
      "将断开后重新连接，开启会话记忆和私聊，设为只读并关闭附件和文档管理授权。" +
        (state.owner?"仅允许已有用户 "+state.owner+"，请确认这是本人。":"需要使用一次性连接消息验证本人。") :
      enable ? "仅允许本人私聊 "+state.owner+"。可查看当前账号其他项目的会话，并按本机 Codex 项目权限执行任务。机器人自身的模型、沙箱和技能限制不再适用，消息将经聊天平台传输。" :
        "恢复机器人独立设置，保留已有会话和绑定。";
    const answer=await dialog.showMessageBox(getWindow(),{type:"warning",title,message:"为「"+name+"」"+title+"？",
      detail,buttons:["取消","确认"+(lock?"切换":enable?"开启":"关闭")],defaultId:0,cancelId:0});
    if (answer.response!==1) return {cancelled:true};
    guard(event);
    return bridge.change(data);
  });
  return ()=>ipcMain.removeHandler(channel);
}
