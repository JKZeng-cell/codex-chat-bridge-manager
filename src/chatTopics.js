import { randomUUID } from "node:crypto";

const words = new Intl.Segmenter("zh", {granularity:"word"});
const stop = new Set("请 请问 帮 帮忙 帮我 麻烦 可以 能否 给 我 你 一下 一个 这个 那个 之前 上次 刚才 继续 现在 怎么 如何 做 写 看 想 要 的 了 再 把 为 和 有 用 改 到 回到 关于 please the a an this that can you i me my help write make for with to in on and of back previous about".split(" "));
const concepts = [
  ["预算","开支","花销","经费","budget","expenses"],["合同","合约","契约","contract","agreement"],
  ["登录","登陆","登入","login","signin"],["海报","宣传图","poster"],["报告","汇报","report"],
  ["行程","旅行","旅游","itinerary","trip"],["测试","用例","test","tests"],["数据库","database","sql"],
  ["邮件","电邮","email"],["故障","报错","异常","error","bug"],["排期","日程","schedule"]
];
const aliases=new Map(concepts.flatMap(([key,...rest])=>[key,...rest].map(t=>[t,key])));
function tokens(text) {
  const result=new Set();
  for(const {segment,isWordLike} of words.segment(String(text||"").slice(0,420).normalize("NFKC").toLowerCase())) {
    if(!isWordLike || stop.has(segment) || segment.length<2)continue;
    result.add(aliases.get(segment)||segment);
  }
  return result;
}
const explicit = /^\/(new|continue)(?:\s+|$)/i;
const reset = /^(?:换(?:一个|个)?(?:新)?(?:话题|问题)|另(?:一个|一件)(?:问题|事|话题)|新话题|(?:new|different|unrelated) (?:topic|question)\b|switch topics\b)/i;
const follow = /^(?:继续|接着|然后呢|展开(?:说说)?|说详细|再(?:来|试|改|短|长|写|加|做|给|解释|精简|详细)|(?:简短|详细|精简)一点|为什么[？?]?$|(?:把|将|基于|按照|针对|就)(?:刚才|上面|上述|这个|那个|上次)|换个(?:颜色|说法)|(?:continue|go on|try again|why\??$|make (?:it|that)|add (?:a |some )?tests?\b|explain (?:it|that)|what about (?:it|that)))/i;
const returnTo = /(?:回到|接着(?:之前|上次)|之前的|上次的|back to|return to|revisit)/i;
const replyCue=/^(?:(?:好(?:的|啊|呀)?|可以|行|没问题|就这样|是的|对|不用了|yes|no|ok(?:ay)?|sounds good)[\s。！？.!?]*$|(?:按|选|用|试试|比较)(?:第[一二三四五\d]+|前者|后者)|(?:把它|换成|改成|翻译成|那如果|那要是|举个例子|详细说说)|(?:the (?:first|second) one|shorten it|give (?:me )?an example|what if)\b)/i;

export function topicRequest(input) {
  const text=input.trim(), match=explicit.exec(text);
  return {text:match?text.slice(match[0].length).trim():text, mode:match?.[1]?.toLowerCase()||"auto"};
}
export const topicTitle = text=>Array.from(text.replace(/[\s\u0000-\u001f]+/g," ").trim()).slice(0,56).join("");
function samples(r) {
  return [r.title,...(r.history||[]).filter(e=>e.status==="completed").slice(-3).map(e=>e.userPrompt)].filter(Boolean);
}
export function selectTopic(records,{chatId,chatType,openId},request,memory=true) {
  // IDs come exclusively from this bot's own store, and group members have separate contexts.
  const eligible=memory && openId?records.filter(r=>r.chatId===chatId && r.chatType===chatType && r.openId===openId && !r.temporary &&
    (r.topicOwner===openId || (chatType==="p2p" && !r.topicOwner && (r.threadId || r.compressedSummary))) &&
    (r.threadId || r.compressedSummary || r.history?.some(e=>e.status==="completed")))
    .sort((a,b)=>(b.updatedAt||"").localeCompare(a.updatedAt||"")).slice(0,12):[];
  const active=eligible[0], {text,mode}=request;
  let chosen;
  if(mode==="continue") chosen=active;
  else if(active && mode!=="new" && !reset.test(text)){
    const query=tokens(text);
    const ranked=eligible.map(r=>{
      let score=0;
      for(const sample of samples(r)){
        const terms=tokens(sample), shared=[...query].filter(k=>terms.has(k)).length;
        if(shared)score=Math.max(score,shared/Math.sqrt(Math.max(1,terms.size*query.size)));
      }
      return {r,score};
    }).sort((a,b)=>b.score-a.score);
    const best=ranked[0];
    if((returnTo.test(text) || /^(?:继续|接着|continue with)\s*\S/i.test(text)) && best.score>=0.2) chosen=best.r;
    else if(follow.test(text) || replyCue.test(text))chosen=active;
    else if(best.score>=0.34)chosen=best.r;
    else if(/(?:刚才|上述|上面那个|the above|your last (?:answer|reply))/i.test(text))chosen=active;
  }
  return chosen?{sessionKey:chosen.sessionKey,title:chosen.title||topicTitle(samples(chosen)[0]||text)}:
    {sessionKey:"topic:"+randomUUID(),title:topicTitle(text)};
}
