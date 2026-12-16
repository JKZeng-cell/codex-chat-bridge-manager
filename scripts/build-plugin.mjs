import path from "node:path";
import fs from "node:fs/promises";
import { build } from "esbuild";
import { PLATFORM_ICONS } from "../src/public/platform-icons.js";
import { hashFile, preparePlatformTools } from "./platform-tools.js";

const root = path.resolve(import.meta.dirname, ".."), output = path.join(root, "plugins", "codex-chat-bridge", "engine");
await fs.mkdir(output, { recursive: true });
const built = await build({ absWorkingDir: root, entryPoints: ["scripts/plugin-host-entry.mjs"], outfile: path.join(output, "host.mjs"),
  platform: "node", target: "node22", format: "esm", mainFields: ["main", "module"], bundle: true, minify: true, metafile: true,
  external: ["bufferutil", "utf-8-validate"], legalComments: "eof", logLevel: "warning",
  banner: { js: 'import { createRequire as __bridgeRequire } from "node:module"; const require = __bridgeRequire(import.meta.url), __dirname = import.meta.dirname, __filename = import.meta.filename;' } });
const packages = new Set();
for (const key of Object.keys(built.metafile.inputs)) {
  const match = key.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (match) packages.add(match[1]);
}
const notices = [];
for (const dir of [...packages].sort()) {
  const abs = path.join(root, dir);
  const pkg = JSON.parse(await fs.readFile(path.join(abs, "package.json"), "utf8"));
  notices.push(pkg.name + " " + pkg.version + " | " + JSON.stringify(pkg.license || pkg.licenses || ""));
  const licenses = (await fs.readdir(abs, { withFileTypes: true })).filter((f) => f.isFile() && /^(licen[sc]e|copying|notice)(?:$|[.-])/i.test(f.name));
  for (const file of licenses) notices.push(await fs.readFile(path.join(abs, file.name), "utf8"));
}
notices.unshift(await fs.readFile(path.join(root, "LICENSE"), "utf8"));
await fs.writeFile(path.join(output, "THIRD-PARTY.txt"), notices.join("\n\n"));
await fs.writeFile(path.join(output, "platforms.css"), Object.entries(PLATFORM_ICONS)
  .map(([key, icon]) => '.platform-mark[data-platform="' + key + '"]{background-image:url("' + icon.dataUrl + '")}').join("\n"));
console.log("Plugin runtime built with " + packages.size + " dependency notices.");
if(process.argv.includes("--with-windows-tools")) {
  const dir=path.join(output,"tools"), from=path.join(root,"build","runtime"), lark=path.join(root,"node_modules","@larksuite","cli");
  await fs.mkdir(dir,{recursive:true});
  let inventory;
  try {inventory=JSON.parse(await fs.readFile(path.join(from,"platform-tools.json"),"utf8"));}
  catch(err) {if(err.code!=="ENOENT")throw err;inventory=await preparePlatformTools(root);}
  const pins=JSON.parse(await fs.readFile(path.join(root,"build","platform-tools.lock.json"),"utf8"));
  for(const [name,file,prefix] of [["wecom","wecom-cli.exe","wecomcli-"],["dingtalk","dws.exe","dingtalk-"]]){
    const tool=inventory[name];
    if(tool.version!==pins[name].version || tool.skillsCommit!==pins[name].skills.commit || tool.source!==pins[name].binary.url ||
      (await hashFile(path.join(from,file)))!==tool.sha256) throw new Error("Unverified platform tool: "+name);
    await fs.copyFile(path.join(from,file),path.join(dir,file));
    for(const skill of tool.skills){
      if(!/^[a-z0-9-]+$/.test(skill.name)||!skill.name.startsWith(prefix))throw new Error("Invalid bundled skill name");
      const src=path.join(from,"skills",skill.name);
      if(await hashFile(path.join(src,"SKILL.md"))!==skill.sha256)throw new Error("Unexpected skill content");
      await fs.cp(src,path.join(dir,"skills",skill.name),{recursive:true});
    }
  }
  await fs.copyFile(path.join(lark,"bin","lark-cli.exe"),path.join(dir,"lark-cli.exe"));
  await fs.copyFile(path.join(lark,"LICENSE"),path.join(dir,"LARK-CLI-LICENSE"));
  for(const file of ["DINGTALK-CLI-LICENSE","DINGTALK-CLI-NOTICE","WECOM-CLI-LICENSE","platform-tools.json"])
    await fs.copyFile(path.join(from,file),path.join(dir,file));
  console.log("Bundled the three independent Windows x64 platform CLIs and " + Object.values(inventory).reduce((n,t)=>n+t.skills.length,0) + " official skills.");
}
