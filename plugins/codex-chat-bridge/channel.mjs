import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";

export function profileDirectory(env = process.env) {
  const home = env.CODEX_HOME || path.join(os.homedir(), ".codex");
  if (!path.isAbsolute(home)) throw new Error("CODEX_HOME 必须为绝对路径");
  return path.join(home, "plugin-data", "codex-chat-bridge");
}
const mac = (key, text) => crypto.createHmac("sha256",key).update(text).digest("hex");
const equal = (a,b) => typeof a === "string" && /^[a-f0-9]{64}$/.test(a) && crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));

// macOS has a small sockaddr_un.sun_path. Keep the same private address for
// shell and Finder launches even when their TMPDIR values differ.
export async function macSocketPath(name, {root="/tmp", uid=process.getuid()} = {}) {
  if (!/^codex-bridge-[a-f0-9]{32}$/.test(name)) throw new Error("Invalid bridge socket name");
  const dir = path.join(root, "codex-chat-bridge-" + uid);
  try { await fs.mkdir(dir, {mode:0o700}); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0)
    throw new Error("插件通信目录权限不安全，请检查当前用户的临时目录。");
  const socket = path.join(dir, name + ".sock");
  if (Buffer.byteLength(socket) > 103) throw new Error("插件通信目录路径过长。");
  return socket;
}

export async function privateChannel(profile, { create = true } = {}) {
  const file = path.join(profile, "ipc.key");
  if (create) await fs.mkdir(profile, {recursive:true,mode:0o700});
  let key;
  for (let i=0; i<20 && !key; i++) {
    try {
      const raw = await fs.readFile(file,"utf8");
      if (/^[a-f0-9]{64}$/.test(raw)) key = raw;
      else if (!raw && create) await wait(25);
      else throw new Error("无效的插件运行时凭据；未修改文件");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      if (!create) return null;
      const value = crypto.randomBytes(32).toString("hex");
      try { await fs.writeFile(file,value,{flag:"wx",mode:0o600}); key=value; }
      catch (race) { if (race.code!=="EEXIST") throw race; }
    }
  }
  if (!key) throw new Error("插件运行时目录尚未就绪");
  const name = "codex-bridge-" + mac(key, "local-ipc-address").slice(0,32);
  const socketPath = process.platform === "win32" ? "\\\\.\\pipe\\" + name :
    process.platform === "darwin" ? await macSocketPath(name) :
    process.platform === "linux" ? "\0" + name : path.join(os.tmpdir(), name + ".sock");
  const used = new Map();
  function authenticate(req,res) {
    const nonce = req.headers["x-bridge-nonce"], proof = req.headers["x-bridge-proof"];
    const stamp = typeof nonce==="string" && /^(\d{13})\.[a-f0-9]{32}$/.exec(nonce), now = Date.now();
    if (!stamp || Math.abs(now-Number(stamp[1]))>45000 || used.has(nonce) ||
      !equal(proof,mac(key,[nonce,req.method,req.url].join("\n")))) { res.writeHead(403).end(); return false; }
    for (const [id,time] of used) { if (time+45000>=now) break; used.delete(id); }
    used.set(nonce,now);
    res.setHeader("X-Bridge-Reply",mac(key,"reply\n"+nonce));
    return true;
  }
  function fetcher(input,opts={}) {
    const url = new URL(input);
    if (url.origin!=="http://127.0.0.1" || url.username || url.password) throw new Error("插件仅支持私有 IPC");
    const target = url.pathname+url.search, method = opts.method || "GET";
    const nonce = Date.now()+"."+crypto.randomBytes(16).toString("hex");
    return new Promise((resolve,reject) => {
      const req = http.request({socketPath,path:target,method,agent:false,signal:opts.signal,headers:{...opts.headers,Host:"127.0.0.1",
        "x-bridge-nonce":nonce,"x-bridge-proof":mac(key,[nonce,method,target].join("\n"))}}, res => {
        if (!equal(res.headers["x-bridge-reply"],mac(key,"reply\n"+nonce))) { res.destroy(); reject(new Error("插件运行时身份不匹配")); return; }
        resolve(new Response([204,304].includes(res.statusCode)?null:Readable.toWeb(res),{status:res.statusCode,
          headers:{"content-type":res.headers["content-type"]||"text/plain"}}));
      });
      req.on("error",reject); req.end(opts.body);
    });
  }
  return { socketPath, authenticate, fetcher };
}
