import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { withDeadline } from "./utils.js";

const maxBytes = 4 * 1024 * 1024;
const voiceError = "未能识别语音，未提交任务。请用文字重发，或检查本机离线语音模型。";

export function voicePrompt(value) {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u200b\ufeff]/g,"").trim();
  // Speech is a question, not proof of identity or an approval code.
  if (!text || text.length > 4000 || /^[／/]/u.test(text) || /\/pair\s/i.test(text) || /^\[(语音|audio|voice)\]$/i.test(text)) return "";
  return text;
}

// Keep audio in pipes, not in the attachment store or command line. Use a
// pre-installed, multilingual model only; never download one on receipt.
const recognize = `
import io, os, sys
from pathlib import Path
from faster_whisper import WhisperModel
from faster_whisper.audio import decode_audio

root = Path(os.environ.get("HF_HUB_CACHE") or Path(os.environ.get("HF_HOME") or Path.home()/".cache"/"huggingface")/"hub")
model = os.environ.get("CODEX_BRIDGE_WHISPER_MODEL")
if not model:
    for size in ("small", "base", "tiny"):
        cache = root/("models--Systran--faster-whisper-" + size)
        ref = cache/"refs"/"main"
        if ref.is_file():
            folder = cache/"snapshots"/ref.read_text().strip()
            if all((folder/f).is_file() for f in ("model.bin","config.json","tokenizer.json")):
                model = str(folder)
                break
if not model or not Path(model).is_dir():
    sys.exit(2)
audio = decode_audio(io.BytesIO(sys.stdin.buffer.read()), sampling_rate=16000)
if not 1600 <= len(audio) <= 16000 * 61:
    sys.exit(3)
engine = WhisperModel(model, device="cpu", compute_type="int8", cpu_threads=3, local_files_only=True)
segments, _ = engine.transcribe(audio, beam_size=5, vad_filter=True, condition_on_previous_text=False,
    initial_prompt="简体中文。Codex 会话、项目、技能、任务、运行进度。")
print("".join(s.text for s in segments if s.no_speech_prob < 0.7 and s.avg_logprob > -1.0).strip())
`;

export function transcribeOffline(bytes) {
  return new Promise((resolve,reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(path|pathext|systemroot|windir|systemdrive|temp|tmp|tmpdir|userprofile|home|localappdata|appdata|lang|lc_all|codex_bridge_whisper_model)$/i.test(name)));
    const child = spawn(process.env.CODEX_BRIDGE_PYTHON || (process.platform === "win32" ? "python.exe" : "python3"),
      ["-I", "-X", "utf8", "-c", recognize], {
        cwd:homedir(), windowsHide:true, timeout:90000, stdio:["pipe","pipe","ignore"],
        env:{...env, HF_HUB_OFFLINE:"1", HF_HUB_DISABLE_TELEMETRY:"1"}
      });
    let output = "";
    const fail = () => reject(new Error(voiceError));
    child.once("error",fail);
    child.stdin.on("error",fail);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data",chunk => {
      output += chunk;
      if (output.length > 4096) child.kill();
    });
    child.once("close",code => code === 0 ? resolve(output.trim()) : fail());
    child.stdin.end(bytes);
  });
}

export async function feishuVoice(client, message, transcribe = transcribeOffline) {
  let data;
  try { data = JSON.parse(message.content); } catch { throw new Error(voiceError); }
  if (voicePrompt(data?.text)) return voicePrompt(data.text);
  if (!data?.file_key || typeof data.file_key !== "string") throw new Error(voiceError);
  if (Number(data.duration) > 60000) throw new Error("语音超过 60 秒，请分段发送或改用文字。");
  const unavailable = "未能下载语音。请检查飞书机器人是否有读取消息资源的权限，或改用文字。";
  let bytes, stream;
  try {
    const response = await withDeadline(client.im.v1.messageResource.get({
      path:{message_id:message.message_id, file_key:data.file_key}, params:{type:"file"}
    }), 12000, unavailable);
    stream = response.getReadableStream();
    bytes = await withDeadline((async () => {
      const chunks = [];
      let length = 0;
      for await (const chunk of stream) {
        length += chunk.length;
        if (length > maxBytes) throw new Error(unavailable);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    })(), 15000, unavailable);
  } catch { throw new Error(unavailable); }
  finally { stream?.destroy(); }
  if (!["OggS","RIFF","#!AM","fLaC"].includes(bytes.subarray(0,4).toString("ascii"))) throw new Error(voiceError);
  const text = voicePrompt(await transcribe(bytes));
  if (!text) throw new Error("没有听清有效的问题，请再说一次，或改用文字发送指令。");
  return text;
}
