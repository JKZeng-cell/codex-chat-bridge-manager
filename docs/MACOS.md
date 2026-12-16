# Codex 桥接插件 0.6.3 · macOS

适用于 Apple 芯片和 Intel Mac。需要支持插件的 Codex、已登录的 Codex CLI 和 Node.js 22.12 或更高版本。插件使用本机 Codex，不需要 Windows 工作台、Rosetta 或管理员权限。请确认设备上安装的 Codex 自身支持这台 Mac。

## 快速安装

在终端运行（需要 Git）：

```sh
codex plugin marketplace add JKZeng-cell/codex-chat-bridge-manager --ref plugin-macos-v0.6.3
codex plugin add codex-chat-bridge@codex-chat-bridge-local
```

也可以下载 Mac ZIP，解压并将文件夹保存在固定位置。终端进入解压后的根目录，运行：

```sh
/bin/sh plugins/codex-chat-bridge/macos/launch.sh install
```

两种方式选一种。若已添加同名市场，请先用 `codex plugin marketplace list` 确认来源，不要同时启用两个副本。重新打开 Codex，新建对话，打开「Codex 桥接」或输入「打开机器人连接面板」。插件由 Codex 加载 MCP 时唤醒，不注册系统登录项。后台可在会话关闭后继续收消息，Mac 休眠或离线时不可用。

1. 选择飞书、企业微信、微信或钉钉并扫码。平台未确认身份时，将一次性连接消息私发给机器人，不要发到群聊。
2. 私聊发送问题，使用 `/new` 新建话题。模型、推理强度、工作目录、权限和技能在插件内管理。
3. 需要查看本机其他项目时才开启「电脑模式」。只允许本人私聊，使用当前账号和项目权限。用 `/sessions`、`/active`、`/use`、`/history` 选择或续接会话。

## 排查与停止

插件查找 PATH、Homebrew、用户目录和 Codex.app 内的 CLI。非标准安装可为启动 Codex 的环境设置绝对路径 `CODEX_CHAT_BRIDGE_NODE` 和 `CODEX_CHAT_BRIDGE_CODEX_BIN`。脚本不读取 shell 启动文件，不修改全局 PATH。终端里可用不代表访达启动时也可用。

在解压目录或对应版本的插件缓存目录中找到 `macos/launch.sh`。以下命令以解压根目录为例：

```sh
/bin/sh plugins/codex-chat-bridge/macos/launch.sh status
/bin/sh plugins/codex-chat-bridge/macos/launch.sh doctor
/bin/sh plugins/codex-chat-bridge/macos/launch.sh release
```

依次为状态、无任务握手检查、空闲时停止。只需使用对应一行。新安装后请先打开插件再检查。停止后再次调用插件可重新启动。如需长期停用，请先在 Codex 禁用插件，确保任务和绑定验证结束，再停止后台。

配置在 `$CODEX_HOME/plugin-data/codex-chat-bridge`（默认 `~/.codex/plugin-data/codex-chat-bridge`）。不要公开凭据或连接码。Mac 版不含 Windows 可执行文件；平台 CLI 扩展和飞书原始语音的 Python/faster-whisper 离线转写环境需按需另装，不是扫码私聊的必需条件。

## English

This is a native Codex plugin for Apple silicon and Intel Macs. Use a plugin-capable Codex installation, a signed-in local Codex CLI and Node.js 22.12+. Run either the two Git marketplace commands above or the ZIP installer from the extracted root. Keep a local marketplace folder in place. Reopen Codex and ask to open the bot connections panel. No Electron bridge, Windows helpers, Rosetta or system login item is required.

Scan a QR code and, if prompted, send the one-time message privately to the bot. Computer mode is optional: it grants access to other projects under the signed-in account and their permissions. The worker starts on MCP initialization and can keep receiving messages after a chat closes. Use the launcher commands above to check status, test the handshake or stop an idle worker. Optional platform CLI integrations and offline speech recognition require their own local installations.
