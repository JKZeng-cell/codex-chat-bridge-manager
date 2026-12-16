import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import manifest from "./.codex-plugin/plugin.json" with { type: "json" };

export const panelURI = "ui://chat-bridge/connections-v14.html";
export const isPanelURI = uri => uri === panelURI || /^ui:\/\/chat-bridge\/connections-v(?:[3-9]|1[0-3])\.html$/.test(uri);
// Codex's sidebar reads MCP tool icons, independently of the marketplace artwork.
export const bridgeIcons = [["light",manifest.interface.composerIcon],["dark",manifest.interface.composerIconDark]].map(([theme, asset]) => ({
  src: "data:image/png;base64," + readFileSync(new URL(asset, import.meta.url)).toString("base64"),
  mimeType: "image/png", sizes: ["96x96"], theme
}));
const mimeType = "text/html;profile=mcp-app";
const meta = { ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [] } },
  "openai/widgetDescription": "本机机器人连接管理面板，支持扫码绑定、设置权限和进入 Codex 线程。" };
export const panelResource = { uri: panelURI, name: "bridge-connections", title: "机器人连接", mimeType, icons: bridgeIcons, _meta: meta };
export const panelTool = { name: "bridge_open", title: "机器人连接", icons: bridgeIcons,
  description: "Open the native panel for quick QR-to-private-chat setup and connection management. No bot or credential information is disclosed on opening.",
  inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  _meta: { ui: { resourceUri: panelURI, visibility: ["app", "model"] }, "openai/outputTemplate": panelURI,
    "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }] } } };
let html;
export async function readPanel(uri = panelURI) {
  html ||= Promise.all(["panel/index.html", "panel/panel.css", "panel/panel.js", "engine/platforms.css"].map((f) => fs.readFile(new URL(f, import.meta.url), "utf8")))
    .then(([doc, css, js, marks]) => doc.replace("/* PANEL_STYLE */", () => css.replace("__BRIDGE_MASK__", bridgeIcons[0].src) + "\n" + marks)
      .replace("/* PANEL_SCRIPT */", () => js.replace('"__PANEL_VERSION__"', () => JSON.stringify(manifest.version)).replace(/<\/script/gi, "<\\/script")));
  return { uri, mimeType, text: await html, _meta: meta };
}
