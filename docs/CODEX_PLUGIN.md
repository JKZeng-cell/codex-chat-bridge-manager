# Codex 桥接插件 / Codex Chat Bridge Plugin

macOS（Apple 芯片和 Intel）请使用[专用安装与验证说明](MACOS.md)。Windows 的跟随启动脚本不适用于 Mac。
For macOS on Apple silicon or Intel, use the [macOS installation guide](MACOS.md#english).

## 中文

这是直接安装到 Codex 的第三方原生插件，不是 Electron 管理器的远程控制面板。两者可以单独安装、启动、退出和使用。插件从空连接列表开始，不读取、复制或迁移桌面版的机器人凭据、权限或聊天记录。要同时使用两版，请绑定不同的机器人；同一个平台机器人不应由两个接收端同时监听。

**安装与打开。** 安装 Node.js 22.12+，并使用已登录、支持插件的 Codex。Windows x64 插件包内含飞书、企业微信、钉钉 CLI 和企业微信、钉钉配套技能，不需要安装本项目的桌面工作台。从稳定的解压目录或项目根目录运行：

```powershell
codex plugin marketplace add .
codex plugin add codex-chat-bridge@codex-chat-bridge-local
codex plugin list --marketplace codex-chat-bridge-local --json
```

在支持的 Codex 客户端，从侧栏打开**机器人连接**。如果现有窗口还在使用旧版，在新对话中选择 **Codex 桥接** 并说「打开机器人连接面板」。CLI 没有图形侧栏，可在对话中说「列出插件里的机器人」。

面板跟随 Codex 的主题和字体，可在窄侧栏或全宽视图使用。点一次**显示连接**即可查看已有机器人；再点卡片，直接查看状态、会话记忆和自动连接，不用再点「允许显示」。这些信息只在面板中展示，可随时隐藏，10 分钟后自动收起。只有主动展开访问名单、模型与技能或最近会话时，才请求读取对应数据。取消不会弹出顶部提示，也不会更改机器人；保存、启停和移除仍需确认。有四个及以上连接时可按名称或平台搜索。单独更新侧栏不会重启接收消息的后台。

1. 打开侧栏，插件会启动或复用自己的服务；启动失败可在原处点**重试启动**。首次连接时直接点飞书、企业微信、微信或钉钉，已有机器人时先点**添加连接**。点平台即显示二维码，不需要复制指令或另开对话。关闭扫码弹窗后可点**继续扫码**，不会创建第二个二维码。
2. 扫码确认后，插件自动连接平台，无需填写 ID。飞书或微信返回可验证的扫码账号时，直接私聊机器人即可。否则点**复制首条消息**并私聊发给机器人，末尾的「你好」可以换成你的问题。连接码仅限本机器人，10 分钟有效，不要转发或发到群聊。关闭侧栏或过期后，在原机器人卡片点**继续验证**，无需重新创建应用。
3. 之后直接私聊提问，不必加 `/codex`；调用已分配技能可发 `/codex /skill 技能名 任务描述`。默认只读、群聊关闭。配置模型、权限、名单和技能后，点**保存设置 → 确认保存**；已在线的机器人若提示待生效，空闲时点**重新连接**。取消保留草稿，不改变权限。

**按话题聊天。** 开启会话记忆后，新话题以「平台 · 机器人 · 话题」出现在 Codex 普通会话列表。插件在本机根据最近话题、指代和词义匹配：例如「再短一点」接着当前任务，「另一个问题：帮我查登录报错」另开会话，「回到之前的预算」可切回匹配话题。不确定时新开；也可用 `/new 问题` 强制新建，或 `/continue 问题` 强制续聊。不同机器人、聊天和群成员不混用上下文。关闭记忆后仅临时执行，不加入原生列表。旧的私聊下次续聊时可继承；也可从**最近会话 → 加入 Codex 列表**逐条加入仍有原生记录的旧会话，不重跑任务、不批量导入。

### 回执、进度和语音

0.6.2 起，授权私聊中的会话查询和执行任务先发送接收回执，再开始处理。回执失败或超时不会重跑任务。支持编辑的卡片按真实阶段、经过时间和公开答复刷新，等待审批时保留问题；纯文字渠道只发少量进度提醒。停止、审批等即时控制直接返回处理结果。

飞书私聊支持 60 秒内的语音提问。未附转写时，需允许机器人读取消息资源，在本机安装 Python、faster-whisper，并预先缓存多语言 small、base 或 tiny 模型。可通过环境变量 CODEX_BRIDGE_PYTHON 和 CODEX_BRIDGE_WHISPER_MODEL 指定解释器和模型目录。插件不会自行下载模型，音频只在内存中处理；转写文本按普通问题处理，记忆和访问设置保持有效。企业微信、微信和钉钉使用平台附带的转写；无转写时提示改发文字。配对、审批和斜杠指令请用文字发送。

### 从手机继续电脑上的会话

0.6.0 起，打开 **机器人连接 → 选择机器人 → 访问与能力 → 电脑模式 → 开启电脑模式**，核对用户 ID 尾号和授权范围。仅支持已完成快捷绑定、已开启会话记忆、只允许一名用户且未指定群聊的机器人。本机需登录 ChatGPT 账号，使用支持账号过滤、项目和原生会话接口的 Codex。升级不会自动授权。

**授权范围很大，请仅授予自己。** 该私聊可以读取当前账号在这台电脑上的普通 Codex 会话（不限机器人或项目），并按本机 Codex 配置执行任务，不使用机器人模式单独指定的模型、只读沙箱或技能列表。请求和回复会通过所绑定的聊天平台传输。切换账号、修改机器人设置后需重新确认；关闭电脑模式不删除原有会话。

| 私聊指令 | 用途 |
| --- | --- |
| /active、/进行中 | 也可问「目前有哪些在进展中的会话？」。每页检查最近 8 个非归档会话，/more 继续。跨进程未能确定的会话单独标记，不把未结束记录当成实时运行证明。 |
| `/sessions`、`/sessions 关键词` | 最近会话或按标题搜索。也可发送 `/会话`。 |
| `/use 2`、`/use 2 接着修改` | 选择列表第 2 条，或在同一条指令中选中并提问。编号 10 分钟有效。 |
| `/current`、`/last`、`/history` | 当前目录与会话、最近一轮、历史正文。只展示用户和助手公开消息，不返回工具日志或内部推理。 |
| `/archive`、`/more` | 查看归档列表（只读），或继续阅读下一页。 |
| `/projects`、`/project 1 [问题]` | 选择本机项目，可同时提问并新建会话。已有会话也可用 `/sessions` 直接进入其工作目录。 |
| `/new 帮我检查构建`、`/default` | 在当前目录另起会话，或回到机器人默认工作目录准备新建。 |
| `/skills`、`/skill 技能名 任务` | 查找或调用当前项目可用的 Codex 技能。 |
| `/status`、`/stop`、`/help` | 查看状态、仅停止这次由机器人发起的任务、查看指令。 |
| `/steer 补充要求` | 给正在运行的本次任务追加说明，已结束时不会另起任务。 |

电脑模式保持选中会话，不按语义自动换话题。避免电脑和手机同时在同一会话提交任务；已打开的电脑窗口可能需要重新打开会话才能看到新消息。可用一次性确认码回复可完整展示的命令审批（`/approve 码`、`/deny 码`）或单个非敏感问题（`/answer 码 回答`）。两分钟无回复不授权，不支持永久授权；复杂权限、登录等请回电脑处理。意外断线后先查 `/last`，不要直接重复提交。

**排查会话列表。** 如果机器人在线但无法列出会话，打开 **电脑模式 → 检查会话连接**，或在已安装插件目录运行 `node lifecycle.mjs doctor --desktop`。诊断使用随机空目录检查当前后台的登录识别和索引查询，不读取聊天正文、不发送消息，也不替代实际的私聊收发测试。

**移除机器人。** 在连接列表点该机器人右侧的垃圾桶，或在它的设置页底部点**移除机器人**。核对名称和平台后点**确认移除**。只断开并移除此插件的本地绑定，不删除平台应用、消息、已有 Codex 会话或其他机器人；再次连接需重新绑定。任务、扫码或授权正在进行时不能移除，确认后配置发生变化也需重新确认。

**更新接收后台。** 先安装新插件，再从**已安装版本的插件目录**执行 `node lifecycle.mjs upgrade`。它只在空闲时切换接收进程，保留绑定和自动启动设置，恢复升级前正在监听且配置未变的连接。显示 `busy` 时原后台继续运行，待任务、扫码或首聊验证完成后再试，不要强制结束进程。后台版本可在面板右上角「服务在线」上悬停查看。

**在线，但提示「Codex 会话服务已关闭」？** 机器人在线只表示聊天平台已连接。0.5.1 起，后台会在启动会话和执行任务前重新检查 Codex 程序；Windows 商店更新移动了程序时，会从当前用户注册的官方安装中重新定位。无需解绑，也不会自动重发失败的消息。在已安装的插件目录运行 `node lifecycle.mjs doctor` 可单独验证后台能否启动 Codex；它只做握手，不创建会话、不读取聊天，也不启动离线后台。

**飞书在线却没回复？** “在线”只说明长连接已建立，卡片标为“待验证”时还不能执行任务。点**继续验证 → 打开机器人私聊**避免发到同名机器人。若发出首条消息仍无回复，在**飞书没回复？ → 为原机器人补授权**中确认原应用的授权。若租户仍需手动配置，按[飞书收发消息说明](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq)启用机器人、使用长连接订阅 `im.message.receive_v1`、开通私聊读取与机器人发消息权限，并发布生效。插件不读取聊天记录来推测谁是主人。

插件被 Codex 加载时会启动自己的后台，无需打开 Electron、配置 HTTP 地址或注册系统服务。它使用本机命名管道或 Unix 套接字，拒绝未通过验证的请求，**不监听任何 TCP 管理端口**。数据位于 `$CODEX_HOME/plugin-data/codex-chat-bridge`；未指定时为 `~/.codex/plugin-data/codex-chat-bridge`。Codex 登录与可用模型来自 Codex 本身，平台绑定、平台 CLI 授权目录、队列和会话映射由插件单独管理。查看名称、历史、写入设置和启动机器人需要本地操作者确认；机器人发起的 Codex 子任务不得调用管理工具。

快捷流程只用于插件自己的机器人。账号尚未确认时，服务可以在线，但不能执行 Codex 任务；首条消息的连接码不进入模型、技能或聊天历史。升级本身不改动现有连接。若旧版绑定从未配置、无访问名单且仍离线，重新扫码验证相同平台凭据后可沿用原记录，而不是创建重复机器人。旧客户端若无法读取面板专用元数据，不会提交操作。对话中说「打开机器人连接面板」即可进入快捷流程；显式使用高级分步绑定工具仍需原生确认，并保持离线直到设置访问名单。

**Windows 可选：未打开对话也接收消息。** 如需从原 Codex 图标打开应用就开始监听，可安装当前用户的预启动助手。它只在检测到官方 Store 版 Codex 桌面进程时唤醒**插件自己的后台**。此助手不是运行插件的先决条件。登录助手和 Codex CLI 加载插件是两个独立的启动路径。

```powershell
.\plugins\codex-chat-bridge\windows\startup.ps1 -Action Install
.\plugins\codex-chat-bridge\windows\startup.ps1 -Action Status
.\plugins\codex-chat-bridge\windows\startup.ps1 -Action Remove
```

退出管理面板不会中断聊天任务。用 `node plugins/codex-chat-bridge/lifecycle.mjs status` 只读查看插件后台；`release` 仅在空闲时释放本插件实例，不影响桌面工作台或其他 Codex 配置。若要一直停用，先移除可选助手并在 Codex 的插件设置中停用插件，再于空闲时释放。卸载不删除用户数据。

**源码与检查。** `npm ci` 后运行 `npm run plugin:build`。Windows x64 完整工具包用 `npm run plugin:build -- --with-windows-tools`（需要已安装的官方飞书 CLI 构建依赖）。源码部署不含内置二进制时可使用系统安装的平台 CLI。运行 `node scripts/verify-plugin.mjs` 验证原生入口、资源和权限确认；`node scripts/verify-plugin-panel.cjs` 用测试数据验证界面。后台优先使用本机原生 Codex，也支持 Windows npm 安装；可通过 `CODEX_CHAT_BRIDGE_CODEX_BIN` 指定原生可执行文件。

## English

Version 0.6.2 waits for a bounded receipt attempt before running tasks and desktop queries. Editable cards show public progress, elapsed time and answer text. Text-only channels get limited reminders. In desktop mode, use /active to check up to eight recent non-archived conversations at a time, then /more. Incomplete records from other processes are not proof of a live task. The desktop doctor also counts grants valid for the signed-in account.

Feishu private voice questions up to 60 seconds use an included transcript or local Python with faster-whisper and a pre-cached multilingual small, base or tiny model. The installer does not download models. Set CODEX_BRIDGE_PYTHON and CODEX_BRIDGE_WHISPER_MODEL for custom paths. Audio is processed in memory; transcripts follow normal chat permissions and retention. WeCom, WeChat and DingTalk require a platform transcript. Use text for pairing, approvals and slash commands.

Starting with 0.6.1, use `/use 2 follow-up` or `/project 1 task` to select and submit together. For a failed `/sessions`, select **电脑模式 → 检查会话连接** or run `node lifecycle.mjs doctor --desktop` in the installed plugin directory. This checks login and indexed listing in a nonexistent project, not actual platform delivery.

**Desktop mode (0.6.0).** In the Codex sidebar, choose your bot, expand 电脑模式 and confirm the sole verified private sender. This requires quick pairing, memory, a single allowed user, no chat allowlist and a signed-in ChatGPT account. This is a separate, opt-in grant. It exposes all interactive local threads for that account, including their public message bodies, over the messaging platform. It uses native Codex project settings, permissions and skills rather than the isolated bot's limits. Grant this only to yourself. Saving bot settings invalidates access. Disable it in the same panel without deleting any threads.

Send `/sessions [title]`, then `/use 2` and continue in plain text. Use `/current`, `/history`, `/last`, `/more` and `/archive` (read-only) for navigation. Use `/projects`, `/project 1`, `/new task`, `/default`, `/skills`, `/skill name task`, `/status`, `/steer follow-up`, `/stop` and `/help`. Numbered menus expire in 10 minutes. Do not submit competing desktop turns. Reload an open thread if necessary. Only supported, fully displayed commands can be approved once within two minutes. Complex prompts and login require the computer.

**Remove a bot:** choose the trash icon next to the connection, or **移除机器人** in its settings. Check the name and platform, then confirm. This disconnects only the local plugin binding. Existing native threads, platform messages, the platform bot and other connections are preserved. Bind again to reconnect. Busy or changed connections cannot be removed with an outstanding confirmation.

**Upgrade the receiver:** after installing an updated plugin, run `node lifecycle.mjs upgrade` in the installed plugin directory. An idle-only handoff restores previously listening, unchanged connections without changing auto-start preferences or chat permissions. A busy worker keeps running. Finish pending tasks, scans or first-chat verification before retrying.

**Connected but unable to start a Codex chat:** the receiver rechecks the executable before starting a chat or running a turn. If a Windows Store update removes the old path, it can resolve the current registered Codex package without rebinding or replaying a message. Run `node lifecycle.mjs doctor` in the installed plugin directory to check the running receiver's native handshake without creating a thread, reading chat history or starting an offline receiver.

This is a third-party plugin installed **in Codex**, not a remote for the Electron bridge. The two editions work independently, including when running at the same time. The plugin starts empty; it never imports the desktop edition's accounts, permissions, or conversation mappings. Use distinct bot identities when both editions are listening.

Install Node.js 22.12+ and sign in to a plugin-capable Codex. Extract the Windows x64 bundle to a permanent directory and run the three Codex installation commands above. Open **机器人连接** in a supported sidebar, or select **Codex 桥接** in a fresh chat and ask to open the connections panel. Terminal users can invoke the same tools conversationally.

The panel follows the host theme and typography. Select **显示连接** (Show connections) once, then open a card to see its status, conversation-memory and auto-connect switches without another prompt. The overview stays in the panel and can be hidden at any time; it locks after ten minutes. Access lists, model and skill settings, and recent conversations load only when you open their respective sections. Canceling does not show a global warning or make changes. Saving, service actions and removal still require confirmation. A local name/platform search appears for four or more connections. Updating only the sidebar does not restart the listener.

Choose a platform and scan. Feishu and WeChat can identify the scanner from the provider's authorization response; only that account can chat directly. Otherwise choose **复制首条消息** (Copy first message) and DM it to the bot. Replace the greeting with your question. The one-use code expires after ten minutes and never enters Codex history. Choose **继续验证** on the original bot to resume or renew it. For Feishu, **打开机器人私聊** opens the correct bot; **飞书没回复？ → 为原机器人补授权** requests DM events and permissions for the same app if the old registration did not include them. An online transport alone does not prove message delivery. Once verified, DM without a prefix. Group access is off and auto-start is opt-in. Reauthorization never replaces an existing owner. Manual, consent-gated offline provisioning is still available.

Review and confirm model, reasoning effort, access, assigned skills and memory in the bot's settings. Reconnect when idle if a running bot has pending changes. With memory enabled, topics appear as named chats in the default Codex list. Local matching continues follow-ups, opens unrelated requests separately and can return to an earlier topic in the same bot/chat/sender scope. Use `/new <task>` or `/continue <task>` to override. With memory off, tasks are ephemeral. Existing native history can be added individually from Recent conversations without replaying a task; nothing is bulk imported.

When Codex loads the plugin, it wakes a private runtime over an authenticated OS pipe, not a TCP port. Credentials and state live under `$CODEX_HOME/plugin-data/codex-chat-bridge` (default `~/.codex/plugin-data/codex-chat-bridge`). The Windows package includes its own platform tools. No Electron installation or Windows login helper is required. The optional per-user helper can also wake the plugin when the official Windows Codex desktop app opens before a chat is started. Its Install/Status/Remove commands are above. To stop only an idle plugin worker, use `node plugins/codex-chat-bridge/lifecycle.mjs release`.
