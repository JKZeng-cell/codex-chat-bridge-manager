# CODEX第三方对话机器人连接管理器

**桌面版 1.2.0**：[Windows 安装包与便携版](https://github.com/JKZeng-cell/codex-chat-bridge-manager/releases/tag/v1.2.0) · [更新说明](docs/releases/v1.2.0.md)。
扫码后按提示验证私聊，直接提问。要访问已有的电脑会话，请在「连接 → 机器人 → 电脑模式」单独确认授权；默认不会开放其他项目。

**简体中文** | [English](README.en.md)

**Codex Chat Bridge Manager：在飞书、企业微信、微信和钉钉中使用本机 Codex CLI。**

本地运行的开源 AI 编程助手桥接工具，提供 Windows 桌面版和浏览器管理界面。
将聊天消息交给本机 Codex 执行，并向原会话返回接收确认、进度和结果；
集中管理多个机器人、会话历史、上下文压缩与 CLI/Skills 授权。

Local-first Codex CLI chat bridge for Feishu/Lark, WeCom, WeChat and DingTalk.
Manage bots, streaming replies, sessions and context through a Windows desktop app
or local web UI. Includes an agent-readable API reference and a read-only Agent Skill.

[下载桌面版](https://github.com/JKZeng-cell/codex-chat-bridge-manager/releases/latest) · [源码启动](#快速开始) · [Agent 接入](docs/AGENT_GUIDE.md) · [安全说明](SECURITY.md)

**独立 Codex 插件：** 安装[原生桥接插件](docs/CODEX_PLUGIN.md)，从支持的侧边栏打开「机器人连接」，或在新对话中说「打开机器人连接面板」。扫码、启停、模型、权限、技能和会话记忆都在插件内管理。不需要安装或启动本项目的 Electron 桌面版；两版可以同时运行，但不共享机器人、凭据或会话映射。

**手机续聊电脑会话：** 在机器人设置中单独授权[电脑模式](docs/CODEX_PLUGIN.md#从手机继续电脑上的会话)，私聊发送 `/sessions`、`/use 1`，然后直接提问。仅授权本人：此模式可读取当前账号的本地会话正文，并使用本机 Codex 的权限和技能。

**扫码开始私聊：** 手机确认后插件自动连接。能识别扫码账号时直接发消息；否则复制侧栏的一次性首条私聊消息，可同时附上问题。之后直接对话，不用填 ID 或反复输入命令前缀。

- **聊天触发任务**：消息进入独立队列，由当前电脑的 Codex CLI 执行；无需公开回调服务器。
- **桌面集中管理**：快捷绑定、流式回复、历史搜索、上下文压缩、系统状态和托盘后台运行。
- **Agent 可发现、可调用**：[llms.txt](llms.txt)、[AGENTS.md](AGENTS.md)、[OpenAPI](docs/openapi.json) 和[可安装 Skill](.agents/skills/codex-chat-bridge-manager/SKILL.md)。

电脑需保持运行，使用前需要可用的 Codex 授权及对应平台权限。
微信采用 iLink 机器人协议，并不代表支持任意个人微信账号；平台实测范围见下方能力表与[验证记录](docs/VALIDATION.md)。

> 独立第三方项目，非 OpenAI 或聊天平台官方产品。界面参考 Codex 的黑白灰视觉语言。
> 所有截图使用虚拟演示数据，不代表真实授权状态。
> Independent third-party project, not an official OpenAI or chat-platform product.
> Screenshots use fictional demo data. The application UI is currently Chinese.

![浅色连接卡片](docs/screenshots/connections-light.png)

## 目录

- [核心能力](#核心能力)
- [界面预览](#界面预览)
- [平台支持](#平台支持)
- [快速开始](#快速开始)：Windows 桌面版 / 从源码运行
- [AI Coding Agent 接入](#ai-coding-agent-接入)
- [技能、模型与更新](#技能模型与更新)
- [数据与安全](#数据与安全)
- [开发与验证](#开发与验证)
- [许可](#许可)

## 核心能力

- **快捷连接**：选择平台并扫码；卡片式管理多个连接，飞书也支持已有应用手动接入。
- **清晰会话**：搜索历史、阅读 Markdown、复制代码、查看错误详情、压缩长会话上下文。
- **独立机器人**：配置与历史分开保存，队列限制并发，同一会话顺序执行。
- **及时回复**：消息通过权限校验并入队后确认；飞书、企业微信与钉钉使用原位流式更新，微信按完成的答复段落发送。
- **内置办公工具**：随桌面版提供钉钉 DWS、企业微信 CLI 与 31 项官方技能，无需全局安装；扫码授权后启用，按机器人隔离配置。
- **个性头像**：连接设置提供 16 款内置头像，自动保存在当前浏览器，同步显示于侧栏、连接卡片与会话；不会修改聊天平台头像。
- **集中维护**：启动、断开、重启服务，查看日志，更新飞书 CLI 与官方技能。
- **运行状态**：查看服务运行时长、在线机器人和任务队列；检测 Codex CLI 版本与登录状态，登录成功不等于模型网络连通已验证。
- **Codex 风格**：黑白灰、轻量侧栏、浅色/深色/跟随系统，窄屏自适应与区域独立滚动。

## 界面预览

### 阅读会话，保持上下文清晰

用户消息与 Codex 回复分层呈现，支持标题、列表、表格与代码块。原始 HTML 不执行，
长代码和宽表格内部滚动，错误摘要与详细日志分开显示。

![深色会话与 Markdown](docs/screenshots/sessions-dark.png)

### 一个入口，添加多种连接

![快捷绑定平台选择](docs/screenshots/quick-bind.png)

机器人、标识、路径和消息均为虚拟数据，见 [截图说明](docs/screenshots/README.md)。

### 个性化机器人头像

在「连接 → 机器人设置 → 更换头像」中选择，点击即保存到当前浏览器，
侧栏、连接卡片和会话同步更新。可选经典机器人恢复默认；不会修改聊天平台头像。

![16 款内置机器人头像，虚拟数据演示](docs/screenshots/avatar-picker.png)

## 平台支持

| 能力 | 飞书 | 企业微信 | 微信 | 钉钉 |
| --- | --- | --- | --- | --- |
| 快捷绑定 | CLI 创建应用/扫码 | 智能机器人扫码 | iLink 机器人扫码 | 扫码注册机器人 |
| 文本消息与独立会话 | 支持 | 支持 | 支持 | 支持 |
| 连接卡片与服务控制 | 支持 | 支持 | 支持 | 支持 |
| 历史与上下文压缩 | 支持 | 支持 | 支持 | 支持 |
| 接收确认 | 支持 | 支持 | 支持 | 支持 |
| 流式回复 | 流式卡片 | 原位流式消息 | 完成段落分段发送 | AI 卡片，权限不足回退文本 |
| 附件 | 支持 | 暂不支持 | 暂不支持 | 暂不支持 |
| CLI 授权 | 飞书 CLI | 企业微信 CLI | 不适用 | 钉钉 DWS |
| CLI/Skill 分发 | 内置，飞书官方更新机制 | 内置，随应用更新 | 不适用 | 内置，随应用更新 |

平台接口、地区、企业策略与账号权限可能影响可用性。绑定协议与消息适配有模拟测试，
**不代表四个平台均已完成实机扫码验证**。管理界面目前为中文，项目介绍提供中英双语。

## 快速开始

### Windows 桌面版

本次功能更新见 [v1.0.5 回复与 CLI 说明](docs/releases/v1.0.5.md)。已发布安装包以 Release 页面为准。
本机安装修复见 [v1.0.6 安装修复说明](docs/releases/v1.0.6.md)。
钉钉卡片与企业微信等待修复见 [v1.0.7 回复修复说明](docs/releases/v1.0.7.md)。
钉钉重连与心跳修复见 [v1.0.8 连接稳定性说明](docs/releases/v1.0.8.md)。源码版本不等于已发布安装包版本。

从 [GitHub Release](https://github.com/JKZeng-cell/codex-chat-bridge-manager/releases/latest) 下载
Windows x64 安装版（Setup.exe）或免安装版（Portable.exe）。内置 Electron、Codex CLI
与飞书 CLI，并内置钉钉 DWS、企业微信 CLI 及配套官方技能，无需另装 Node.js 或全局 CLI。
首次使用可通过菜单「应用 → Codex 登录」授权。

应用数据独立保存在 `%APPDATA%/CodexChatBridgeManager`，管理服务仅监听本机 3211 端口，
不读取网页工作台的 `.env`、机器人、会话或 CLI 授权目录。Codex 可使用当前系统用户已有的
Codex 授权；免安装版同样使用上述数据目录，不将凭据写在程序旁。

当前应用包未进行代码签名，Windows 可能显示来源提示。仅从本仓库下载并核对 SHA-256。
安装和免安装版解压建议临时目录所在磁盘至少保留 2 GB 可用空间。
安装版从 1.0.6 起会请求管理员权限，以兼容原先装在 Program Files 中的版本；应用日常运行不提权。
安装临时空间不足时会尝试使用安装目录所在磁盘的独立临时目录，不修改系统 TEMP 设置。
若提示权限或空间不足，请先解决对应问题，不必反复结束进程；升级保留配置、会话与授权。
最小化或点击窗口关闭按钮会隐藏到系统托盘，机器人服务继续在后台运行。
点击或双击托盘图标可恢复工作台；右键托盘选择「退出」，或使用「应用 → 退出」可停止服务。
退出时仍会保护执行中的任务与工具更新，请先等待完成。系统托盘不可用时，关闭窗口会正常退出，
不会留下无法恢复的隐藏窗口。安装更新使用独立退出请求，不会把“隐藏到托盘”误当成已经退出。

在「设置 → 启动设置」中可开启或关闭「开机自启动」。默认不会主动开启；开启后在当前用户
登录 Windows 时启动应用并进入托盘。开关读取 Windows 的真实状态，被系统禁用时会提示。
这不改变各机器人的「自动连接」设置。浏览器版与源码开发模式不支持修改系统启动项。
免安装版使用原始 Portable.exe 的位置，不注册临时解压文件；移动、更名或删除前请先关闭
自启动，移动后可重新开启。此功能从 1.0.10 桌面构建起提供，旧安装包不会自动获得。
1.0.10 若出现自启动“保存失败”的误报，请升级到 1.0.11 或更高版本；旧名称启动项会在主动保存时处理。

### 从源码运行

需要 **Node.js 22.12+**（推荐 **24 LTS**）、Git、可用的 Codex 账号或 API 配置，
以及有权创建/授权机器人的平台账号。安装依赖需要联网。

```sh
git clone https://github.com/JKZeng-cell/codex-chat-bridge-manager.git
cd codex-chat-bridge-manager
npm ci
npx codex login
npm start
```

手动打开 [本地工作台](http://127.0.0.1:3210/)，服务不会自动打开浏览器。

1. 进入“连接”，点击“添加连接”，选择平台并在手机完成扫码和权限确认。
2. 点击连接卡片设置工作目录；模型默认跟随本机 CLI，也可选择账号可用模型。
3. 保存并连接，在聊天工具向机器人发送消息；群聊使用命令前缀，默认 `/codex`。
4. “会话”查看历史与压缩摘要，“技能”选择偏好，“系统”查看状态和更新工具。

飞书 CLI 的应用配置与用户授权分开：先连接 CLI，再授权文档、日历等用户能力。
Windows 优先使用已配置的全局 `lark-cli`，没有时使用项目依赖，见 [CLI 指南](docs/LARK_CLI.md)。

空白工作台无需 `.env`。高级配置可复制 `.env.example` 为 `.env`；
已有 `FEISHU_APP_ID` / `FEISHU_APP_SECRET` 会兼容加载为默认机器人。
旧单机器人模式 `npm run bridge` 仍保留，需要相应飞书环境变量。

## AI Coding Agent 接入

如果你正在查找「Codex 飞书机器人」「Codex 企业微信/钉钉接入」或可供 coding agent
检查的本地聊天桥接工具，从 [Agent 接入指南](docs/AGENT_GUIDE.md) 开始。
修改仓库代码时先读 [AGENTS.md](AGENTS.md)；检查已运行服务时，使用只读状态命令：

```sh
npm run --silent agent:status
npm run --silent agent:status -- --base-url http://127.0.0.1:3211
```

第一条针对源码版默认端口 3210，第二条针对桌面版 3211。服务必须先运行；
命令不自动启动服务、绑定机器人、发送消息或执行 Codex 任务。
可选 `--resource bots|skills|sessions`；查询会话摘要需提供 `--bot-id`，不输出聊天正文。

独立安装入口为 [Agent Skill](.agents/skills/codex-chat-bridge-manager/SKILL.md)，
原始接口见 [本地 API 指南](docs/LOCAL_API.md) 和 [OpenAPI 只读子集](docs/openapi.json)。
**HTTP 管理服务不是 MCP server，也不接受任意提示词执行。** 可选 Codex 插件使用独立的本机 stdio MCP。Agent 必须在本机访问，
授权、写配置、重启、更新工具与压缩上下文需要用户明确请求；二维码需要用户本人确认。

## 平台回复与 CLI

所有平台仅对通过允许列表与触发规则、已写入队列的消息发送接收确认；重复消息不重复执行。
开启「高级设置 → 流式回复」后，仅公开答复参与实时更新，推理和命令日志不会被流式转发。
节流合并短时间内的更新，任务完成后以最终结果收口。微信不支持原位编辑，采用完成段落分段发送；
关闭流式回复仍保留接收确认和最终回复。真实逐字更新取决于 Codex CLI 是否产生增量事件。
钉钉需开通互动卡片实例写权限和 AI 卡片流式更新权限；卡片失败时自动回退文本。

钉钉与企业微信的 CLI 授权独立于机器人绑定，不自动复用或复制本机已有 CLI 登录态：

1. 打开钉钉或企业微信连接设置，CLI 面板会自动识别内置版本与技能，无需运行安装命令。
2. 点击「授权 CLI」，用手机完成官方授权；已有授权可点击「检测」刷新。
3. 点击「启用并连接」，即可向机器人提出办公任务。也可通过「高级设置 → 平台 CLI」手动开关。业务操作仍需要相应企业权限，写操作应先确认。
4. 内置技能会按请求类型自动提供给 Codex 读取；技能页可查看「内置官方技能」，也可额外选择个人技能。不覆盖 `.codex/skills` 或 `.agents/skills`。

桌面版固定内置 [企业微信 CLI 1.3.4](https://github.com/WecomTeam/wecom-cli)（15 项技能）与 [钉钉 DWS 1.0.65](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli)（16 项技能）。原生工具与技能来源、版本及校验值记录在 `build/platform-tools.lock.json`，随应用更新。
本集成兼容企业微信 CLI ≥ 1.2.1、DWS ≥ 1.0.65；源码运行可执行 `node scripts/platform-tools.js` 准备同一套内置资源。
配置存放于应用状态目录的 `bots/<bot-id>/cli/<platform>`，支持各机器人分别授权。
可通过 `WECOM_CLI_BIN` / `DINGTALK_CLI_BIN` 指定原生可执行文件；不支持 `.cmd`、`.bat` 或 `.ps1` 启动器。
桌面版优先且仅使用随包工具；内置文件损坏时提示修复应用，不偷偷切换全局工具。
源码模式可自行指定兼容的本机 CLI；界面不会替用户执行全局安装/升级命令，也不会覆盖已有技能。

## 技能、模型与更新

### 长任务等待与超时

默认不再因累计执行十分钟终止任务：总时长不限，连续 30 分钟没有 Codex 进程输出才超时。
在“连接 → 机器人设置 → 高级设置”中调整任务总时限和无输出超时，单位为整数分钟；
0 表示不限，留空跟随默认。任务执行中可先保存，完成后重新连接应用新设置。

源码启动可设置 `CODEX_TIMEOUT_MS=0` 和 `CODEX_IDLE_TIMEOUT_MS=1800000`。
显式保留的旧值 `CODEX_TIMEOUT_MS=600000` 仍会在十分钟终止；可通过机器人设置覆盖为 0。
标准输出和错误输出都会延长静默等待，平台等待提示不算任务输出。
更多限制与边界见 [v1.0.9 长任务说明](docs/releases/v1.0.9.md)。

技能从当前用户的 `~/.codex/skills`、`~/.agents/skills` 读取，勾选设置机器人偏好，
不等于安装任意远程技能。飞书 CLI/官方技能更新需要联网，可能修改全局 CLI 与官方技能目录；
绑定、授权或任务执行中会阻止冲突更新。

模型列表读取本机 Codex 目录缓存，不保证账号支持；缓存不可用时仅提供“跟随默认”，
不猜测模型名称。上下文压缩保存本地摘要，并在后续消息创建新线程；原始历史保留，
但摘要可能丢失细节。

## 数据与安全

源码版默认监听 `127.0.0.1:3210`，桌面版使用 `127.0.0.1:3211`。
管理界面没有独立登录，请勿公网暴露、代理或穿透。
机器人消息可以触发本机操作，应限制可信用户、会话和工作目录，保留 Codex 沙箱。
详细限制见 [安全说明](SECURITY.md)。

以下为源码版的默认路径；桌面版数据独立保存在 `%APPDATA%/CodexChatBridgeManager`，
不会自动导入源码版的配置、机器人、会话或飞书 CLI 授权。

| 源码版默认本地路径 | 用途 |
| --- | --- |
| `state/manager/` | 配置、绑定与授权任务 |
| `state/bots/<id>/` | 各机器人会话及运行状态 |
| `state/lark-cli-workconfig/` | 飞书 CLI 配置和授权 |
| `runs/` | 执行日志 |
| `.env` | 可选本机配置 |

源码版路径可由环境变量更改。部分凭据以明文保存，请保护目录和备份，勿上传至 GitHub。
官方平台图标本地内嵌；可选 OpenAI Sans 字体访问官方 CDN，断网时使用本机字体。

## 开发与验证

Windows x64 桌面构建：`npm ci` 后运行 `npm run desktop:dist`，产物在 `dist/`。
打包明确列出允许收录的源码与运行工具，不包含本机配置、历史、授权、日志或截图测试目录。

```sh
npm test
npm run check:release
npm audit --omit=dev
```

CI 在 Windows / Ubuntu、Node.js 22 / 24 上运行。
实际验证与未覆盖的实机范围见 [验证报告](docs/VALIDATION.md)。
欢迎阅读 [贡献指南](CONTRIBUTING.md)。

```mermaid
flowchart LR
  Chat["飞书 / 企业微信 / 微信 / 钉钉"] <--> Adapter["平台适配器"]
  Adapter <--> Queue["独立机器人与会话队列"]
  Queue <--> Codex["本机 Codex CLI"]
  UI["本地浏览器工作台"] <--> Manager["管理服务"]
  Manager --> Queue
  Manager <--> Store["本地配置 / 历史 / 摘要"]
```

前端 `src/public/` 使用原生 HTML/CSS/JavaScript，无构建步骤。
管理入口 `src/managerServer.js`；绑定与消息在 `src/bindingManager.js`、
`src/platformAdapters.js`；执行在 `src/platformRuntime.js`、`src/bridgeRuntime.js`。
进阶飞书能力见 [模块工作流](docs/FEISHU_MODULE_WORKFLOWS.md)。

## 常见问题

**可以在飞书或钉钉里使用 Codex 吗？** 可以通过本项目的机器人桥接本机 Codex CLI，
但需要对应平台权限、Codex 授权和一台保持运行的电脑。

**需要公网服务器或开放端口吗？** 不需要公开回调服务器。管理后台仅供本机使用，
不要为了远程调用而穿透或代理出去。

**可以让 AI agent 自动调用吗？** 可以使用随仓库提供的只读 Skill 和本地 HTTP 接口。
Skill 安装不等于安装应用或获得授权；本项目没有 MCP server，也没有任意提示词提交接口。

## 许可

原创代码使用 [MIT](LICENSE) 许可。第三方标志、字体及依赖保留各自权利，
见 [第三方声明](NOTICE.md)。不授予品牌商标许可。
