import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir,readFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import path from "node:path";

// Build the same allowlisted archive on the Mac runners and the release host.
const ref = process.argv[2] || "HEAD";
if (!/^(HEAD|[a-f0-9]{40}|plugin-macos-v\d+\.\d+\.\d+)$/.test(ref)) throw new Error("Expected a macOS release commit or tag");
const git = (...args) => execFileSync("git",["-c","core.autocrlf=false",...args],{encoding:"utf8"});
const root = "plugins/codex-chat-bridge";
const read = file => git("show", ref + ":" + file);
const manifest = JSON.parse(read(root + "/.codex-plugin/plugin.json"));
assert.match(manifest.version,/^\d+\.\d+\.\d+$/);
assert.equal(read(root + "/.mcp.json"),read("scripts/macos-plugin.mcp.json"),"Use the Mac release tree");
assert.doesNotMatch(read(root+"/macos/launch.sh"), /\r/);
const files = git("ls-tree","-r","--name-only",ref,root).trim().split("\n")
  .filter(file => !file.startsWith(root + "/windows/"));
for (const file of files) {
  assert.match(file.slice(root.length+1), /^(?:[a-z-]+\.mjs|\.mcp\.json|\.codex-plugin\/plugin\.json|assets\/bridge(?:-(?:light|dark)\.png|\.svg)|panel\/(?:index\.html|panel\.(?:css|js))|macos\/(?:launch\.sh|\.gitattributes)|skills\/bridge-operator\/SKILL\.md|engine\/(?:host\.mjs|THIRD-PARTY\.txt|platforms\.css))$/);
}
const name = "CodexChatBridgePlugin-" + manifest.version + "-macos";
const zip = path.resolve("dist/plugins",name+".zip");
await mkdir(path.dirname(zip),{recursive:true});
git("archive","--format=zip","--prefix="+name+"/","--output="+zip,ref,".agents/plugins/marketplace.json",
  "docs/MACOS.md","docs/CODEX_PLUGIN.md","LICENSE","NOTICE.md",...files);
console.log(createHash("sha256").update(await readFile(zip)).digest("hex"),name+".zip");
