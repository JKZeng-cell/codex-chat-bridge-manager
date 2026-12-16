import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { feishuVoice, voicePrompt } from "../src/voiceInput.js";

const voice = {message_id:"msg",content:JSON.stringify({file_key:"audio-key",duration:1300})};
const sdk = get => ({im:{v1:{messageResource:{get}}}});

test("Feishu voice uses file resources in memory and submits only the transcript",async()=>{
  const stream = Readable.from([Buffer.from("OggS"),Buffer.from("mock")]);
  const client = sdk(async request=>{
    assert.deepEqual(request,{path:{message_id:"msg",file_key:"audio-key"},params:{type:"file"}});
    return {getReadableStream:()=>stream};
  });
  const text = await feishuVoice(client,voice,async bytes=>{
    assert.equal(bytes.toString(),"OggSmock");
    return "  目前有哪些在进展中的会话？ ";
  });
  assert.equal(text,"目前有哪些在进展中的会话？");
  assert.equal(stream.destroyed,true);
  for (const denied of [null,{}, "  ", "\u200b/pair ABCDE-12345", "／approve abc", "/codex /send-file secret"])
    assert.equal(voicePrompt(denied),"");
});

test("failed audio downloads, oversize clips and unrecognized speech cannot reach the task runner",async()=>{
  const client = sdk(async()=>{throw new Error("secret URL");});
  await assert.rejects(feishuVoice(client,voice),e=>/权限/.test(e.message) && !e.message.includes("secret"));
  await assert.rejects(feishuVoice(client,{content:JSON.stringify({file_key:"x",duration:61000})}),/60 秒/);
  for (const audio of [Buffer.alloc(4 * 1024 * 1024 + 1),Buffer.from("not audio")]) {
    const stream=Readable.from([audio]);
    await assert.rejects(feishuVoice(sdk(async()=>({getReadableStream:()=>stream})),voice,
      async()=>assert.fail("must not decode")),/下载语音|识别语音/);
    assert.ok(stream.destroyed);
  }
  await assert.rejects(feishuVoice(sdk(async()=>({getReadableStream:()=>Readable.from([Buffer.from("OggS")])})),voice,
    async()=>" "),/没有听清/);
});
