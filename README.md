# Codex 桥接插件 0.6.2 / Codex Chat Bridge

在 Codex 侧栏扫码绑定飞书、企业微信、微信或钉钉，直接从手机向本机 Codex 提问。独立第三方插件，无需安装 Electron 工作台。

## 快速安装

需要 Git、Node.js 22.12+ 和已登录、支持 `codex plugin` 的 Codex CLI。在终端中依次运行，第一条成功后再执行第二条：

```powershell
codex plugin marketplace add JKZeng-cell/codex-chat-bridge-manager --ref plugin-v0.6.2
codex plugin add codex-chat-bridge@codex-chat-bridge-local
```

重新打开 Codex，在侧栏选择 **Codex 桥接 → 添加连接**，选择平台并扫码。若提示首次验证，请将连接消息私聊发给自己的机器人。不要把验证码发到群聊。

## Windows x64 完整包

快速安装版包含插件和预构建的本地服务，不含平台 CLI 和配套技能。如果需要内置飞书、企业微信、钉钉 CLI 和 31 个配套技能，请改用[完整 ZIP 包](https://github.com/JKZeng-cell/codex-chat-bridge-manager/releases/download/plugin-v0.6.2/CodexChatBridgePlugin-0.6.2-win-x64.zip)。两种方式选一种即可。

校验下载文件后解压到固定目录，在包含 `.agents` 和 `plugins` 的根目录运行：

```powershell
codex plugin marketplace add .
codex plugin add codex-chat-bridge@codex-chat-bridge-local
```

ZIP SHA-256：`09a275f2ff6ea3463a8d6aa3c71b54137941067424a378fc7ee6f08cb95aad6b`

## 使用说明

- 任务和会话查询先回执，再处理。支持编辑的消息动态更新公开进度和经过时间，纯文本渠道减少重复提醒。
- 飞书私聊支持 60 秒内的语音提问。未附转写时需要本机 Python、faster-whisper 和已缓存的多语言模型；其他平台使用平台提供的转写。安装包不含语音模型。
- **电脑模式默认关闭。** 仅在已验证的本人私聊中使用。开启后可读取当前账号的其他项目会话，并按本机项目权限执行任务。请在机器人设置的 **访问与能力 → 电脑模式** 核对身份与授权范围。
- 电脑模式下，`/sessions` 列出会话，`/use 1` 选择续聊，`/active` 检查近期会话进度，`/more` 翻页。没有结束记录不代表任务仍在运行。

[中英文使用指南与升级步骤](https://github.com/JKZeng-cell/codex-chat-bridge-manager/blob/plugin-v0.6.2/docs/CODEX_PLUGIN.md)

## English

An independent third-party Codex plugin for Feishu, WeCom, WeChat and DingTalk. Use the two quick-install commands above with Git, Node.js 22.12+ and a signed-in Codex CLI with plugin support. Reopen Codex and pair your bot from the sidebar. For bundled Windows x64 platform tools and skills, use the ZIP instead. Desktop mode is opt-in and grants access to other projects on the same account; enable it only for your own verified private chat.
