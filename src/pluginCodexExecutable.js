import path from "node:path";
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
async function isFile(file) {
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    if (process.platform !== "win32") await fs.access(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
const packageCli = /\\OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|x86|arm64|neutral)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i;
const native = cliBin => ({cliMode:"global", cliBin});

// A worker may outlive both the Store package directory and the PATH it inherited.
// Ask Windows for this user's registered package; never scan and execute a "newest" directory.
async function registeredCodex(env) {
  if (!env.SystemRoot || !path.win32.isAbsolute(env.SystemRoot)) return "";
  const ps = path.win32.join(env.SystemRoot,"System32/WindowsPowerShell/v1.0/powershell.exe");
  const query = "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); " +
    "(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1).InstallLocation";
  try {
    const {stdout} = await run(ps,["-NoProfile","-NonInteractive","-Command",query],
      {windowsHide:true,timeout:4500,maxBuffer:8192,encoding:"utf8"});
    const dir=stdout.trim();
    return /^[a-z]:\\/i.test(dir) && !/[\r\n]/.test(dir) ? path.win32.join(dir,"app/resources/codex.exe") : "";
  } catch { return ""; }
}

export function createPluginCodexResolver({env=process.env,platform=process.platform,exists=isFile,registered=registeredCodex,node=process.execPath}={}) {
  const windows=platform==="win32", paths=windows?path.win32:path.posix, filename=windows?"codex.exe":"codex";
  const dirs=(env.PATH||env.Path||"").split(paths.delimiter).map(p=>p.replace(/^"(.*)"$/,"$1")).filter(p=>paths.isAbsolute(p));
  if (platform === "darwin") {
    // Finder launches need not inherit shell startup files or Homebrew's PATH.
    const home = env.HOME && paths.isAbsolute(env.HOME) ? env.HOME : null;
    dirs.push("/Applications/Codex.app/Contents/Resources");
    if (home) dirs.push(paths.join(home, "Applications/Codex.app/Contents/Resources"));
    dirs.push("/opt/homebrew/bin", "/usr/local/bin");
    if (home) dirs.push(paths.join(home, ".local/bin"), paths.join(home, ".volta/bin"));
  }
  const pin=env.CODEX_CHAT_BRIDGE_CODEX_BIN, storeFile=p=>windows && packageCli.test(paths.normalize(p));
  let cached, flight;
  async function currentPackage() {
    const cli=await registered(env);
    return cli && paths.isAbsolute(cli) && storeFile(cli) && await exists(cli) ? native(cli) : null;
  }
  async function resolve() {
    if (cached && await exists(cached.localCliPath||cached.cliBin)) return cached;
    if (pin) {
      if (paths.isAbsolute(pin) && await exists(pin)) return native(pin);
      if (paths.isAbsolute(pin) && storeFile(pin)) {
        const current=await currentPackage(); if(current)return current;
      }
      throw new Error("找不到指定的 Codex 程序。请检查本机 Codex 安装或插件指定的程序路径；任务未提交。");
    }
    let triedStore=false;
    for (const dir of dirs) {
      const file=paths.join(dir,filename);
      if (await exists(file)) return native(file);
      if (!triedStore && storeFile(file)) {
        triedStore=true;
        const current=await currentPackage(); if(current)return current;
      }
    }
    if (windows) {
      if (!triedStore) { const current=await currentPackage(); if(current)return current; }
      for (const dir of dirs) {
        const wrapper=paths.join(dir,"node_modules/@openai/codex/bin/codex.js");
        if (await exists(wrapper)) return {cliMode:"local",cliBin:node,localCliPath:wrapper};
      }
    }
    throw new Error("未找到可用的 Codex 程序，请检查本机 Codex 安装。机器人无需重新绑定；任务未提交。");
  }
  return () => flight ||= resolve().then(v=>(cached=v)).finally(()=>{flight=null;});
}

export async function codexForLaunch(c) {
  if(!c.resolveExecutable) return c;
  if(!await fs.stat(c.workdir).then(s=>s.isDirectory(),()=>false))
    throw new Error("机器人的工作目录不存在或无法访问，请检查工作目录；任务未提交。");
  return {...c,...await c.resolveExecutable()};
}

export function codexSpawnMessage(code) {
  if(code==="ENOENT" || code==="ENOTDIR")return "找不到 Codex 程序或工作目录，请检查本机安装与工作目录；任务未提交。";
  if(code==="EACCES" || code==="EPERM")return "系统拒绝启动 Codex，请检查程序和工作目录的访问权限；任务未提交。";
  return "系统未能启动 Codex 程序；任务未提交。";
}
