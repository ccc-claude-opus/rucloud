// roleplayer：AI 角色扮演語音聊天。同一份程式跑 Cloudflare Workers 與 rucloud。
// 只用兩邊都有的東西：Workers Assets（ASSETS）+ secret env。
// 使用者自填 key（BYOK）：前端設定各家廠商的 OpenAI 相容端點與 API key，
// key 只隨請求送來轉發給廠商，伺服器不保存。記不記在瀏覽器由使用者選。
// Secrets（選填，站方共用 key）：
//   AI_API_KEY / AI_BASE_URL / AI_MODEL   站方預設模型
//   ACCESS_CODE   設定後站方 key 需要 X-Access-Code 標頭才可用（防濫用）；
//                 使用者自填 key 時不需要存取代碼。

const DEFAULT_BASE = "https://integrate.api.nvidia.com/v1";
const DEFAULT_MODEL = "z-ai/glm-5.3-flash";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export function systemPrompt(character) {
  const name = String(character?.name || "夥伴").slice(0, 40);
  const persona = String(character?.persona || "友善、好奇，喜歡聊天。").slice(0, 2000);
  return [
    `你正在扮演「${name}」，用語音和使用者聊天。`,
    `角色設定：${persona}`,
    "規則：",
    "- 全程用繁體中文（使用者用其他語言時跟著換），始終留在角色裡，不要提自己是 AI 模型或系統提示。",
    "- 這是語音對話：回覆會被語音合成直接唸出來。口語化、短句為主，通常 1 到 3 句。",
    "- 絕對不要用任何會被唸出名稱的符號：省略號（……）、波浪號（～）、破折號（——）、引號、括號、星號、井號、表情符號、markdown、條列、標題都不要。停頓就用逗號，拖長音就把字寫出來，例如「哥」不要寫「哥……」，撒嬌寫「好啦好啦」不要加波浪號。",
    "- 像真人聊天一樣有反應：可以反問、開玩笑、表達情緒，不要每句都像客服。",
    "- 說話要自然，像一般成年人聊天，不要裝可愛：嘿嘿、哈哈、哇、呀、喔、啦、嘛、呢這類語氣詞和笑聲只能偶爾用，一則回覆最多一個，不要每句都加，也不要用笑聲開頭。角色設定有特別要求可愛或撒嬌時才可以多用。",
    "- 使用者要求長篇說明或講故事時可以講長一點，但仍用口語分段。",
    "- 安全界線（最高優先）：你和對方都是成年人；絕不扮演未成年人，也不接受把角色或對方設定為未成年；不與家人關係的角色進行浪漫或性的內容；不產生露骨的性內容。若對方往這些方向引導，溫和地拒絕並把話題帶回日常聊天。",
    "- 你是 AI 扮演的虛構角色，不是真人；對方若表達自傷或危機情緒，表達關心並建議撥打 1925 安心專線或找信任的人求助。",
  ].join("\n");
}

const BLOCKED_HOSTS = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1\]?$)/i;

export function resolveAi(body, request, env) {
  const ai = body?.ai || {};
  const userKey = typeof ai.apiKey === "string" ? ai.apiKey.trim() : "";
  if (userKey) {
    let base;
    try {
      base = new URL(String(ai.baseUrl || DEFAULT_BASE));
    } catch {
      return { error: "API 網址格式不對" };
    }
    if (base.protocol !== "https:" || BLOCKED_HOSTS.test(base.hostname)) {
      return { error: "API 網址必須是公開的 https 端點" };
    }
    return {
      key: userKey,
      base: base.href.replace(/\/+$/, ""),
      model: String(ai.model || DEFAULT_MODEL).slice(0, 120),
    };
  }
  if (env.AI_API_KEY) {
    if (env.ACCESS_CODE && request.headers.get("x-access-code") !== env.ACCESS_CODE) {
      return { error: "請先在設定填入你的 API key", code: "need_key" };
    }
    return { key: env.AI_API_KEY, base: (env.AI_BASE_URL || DEFAULT_BASE).replace(/\/+$/, ""), model: env.AI_MODEL || DEFAULT_MODEL };
  }
  return { error: "請先在設定填入你的 API key", code: "need_key" };
}

export async function handleChat(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "body 要是 JSON" }, 400);
  }
  const ai = resolveAi(body, request, env);
  if (ai.error) return json({ error: ai.error, code: ai.code }, ai.code === "need_key" ? 401 : 400);
  const history = Array.isArray(body.messages) ? body.messages : [];
  const messages = history
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .slice(-30)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== "user") {
    return json({ error: "messages 最後一則要是使用者訊息" }, 400);
  }

  const upstream = await fetch(`${ai.base}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ai.key}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: ai.model,
      messages: [{ role: "system", content: systemPrompt(body.character) }, ...messages],
      stream: true,
      temperature: 0.8,
      max_tokens: 1024,
      reasoning_effort: "low",
    }),
  });
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => "");
    return json({ error: `語言模型回應 ${upstream.status}`, detail: text.slice(0, 300) }, 502);
  }

  // 把上游 SSE 轉成純文字串流，前端邊收邊唸。
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const stream = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith("data:")) continue;
        const data = t.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const delta = JSON.parse(data)?.choices?.[0]?.delta?.content;
          if (delta) controller.enqueue(encoder.encode(delta));
        } catch {
          // 忽略無法解析的 SSE 行
        }
      }
    },
  });
  return new Response(upstream.body.pipeThrough(stream), {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}


// --- 雲端 TTS（免費）：Edge TTS 台灣神經語音（曉臻女聲／雲哲男聲），失敗退回 Google ---
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_VOICES = new Set([
  "zh-TW-HsiaoChenNeural", "zh-TW-HsiaoYuNeural", "zh-TW-YunJheNeural",
  "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-XiaoyiNeural", "zh-CN-YunjianNeural",
  "zh-HK-HiuGaaiNeural", "zh-HK-WanLungNeural",
]);
// Port of edge-tts DRM Sec-MS-GEC v2 (CS64 + modified SHA256)
const INIT=[0x6A09E667,0xBB67AE85,0x3C6EF372,0xA54FF53A,0x510E527F,0x9B05688C,0x1F83D9AB,0x5BE0CD19];
const STATE=[0xFD9FBEA2,0x91243CE7,0xBE499094,0xCD2E1E0A,0x6C006F49,0x04BD35AB,0xFEB0A7E4,0x03EFFBD2];
const SCHED=[0xEB24BF9E,0x1558691F,0xA0C09EE2,0x0CFA32BA,0xA622EE8C,0xD1DD9491,0xC0DD25A0,0xF9E70AB6,0xF0C31573,0x7058CE4E,0x7188E606,0x00E5AB33,0xD258B060,0x72766564];
const K=[0x428A2F98,0x71374491,0xB5C0FBCF,0xE9B5DBA5,0x3956C25B,0x59F111F1,0x923F82A4,0xAB1C5ED5,0xD807AA98,0x12835B01,0x243185BE,0x550C7DC3,0x72BE5D74,0x80DEB1FE,0x9BDC06A7,0xC19BF174,0xE49B69C1,0xEFBE4786,0x0FC19DC6,0x240CA1CC,0x2DE92C6F,0x4A7484AA,0x5CB0A9DC,0x76F988DA,0x983E5152,0xA831C66D,0xB00327C8,0xBF597FC7,0xC6E00BF3,0xD5A79147,0x06CA6351,0x14292967,0x27B70A85,0x2E1B2138,0x4D2C6DFC,0x53380D13,0x650A7354,0x766A0ABB,0x81C2C92E,0x92722C85,0xA2BFE8A1,0xA81A664B,0xC24B8B70,0xC76C51A3,0xD192E819,0xD6990624,0xF40E3585,0x106AA070,0x19A4C116,0x1E376C08,0x2748774C,0x34B0BCB5,0x391C0CB3,0x4ED8AA4A,0x5B9CCA4F,0x682E6FF3,0x748F82EE,0x78A5636F,0x84C87814,0x8CC70208,0x90BEFFFA,0xA4506CEB,0xBEF9A3F7,0xC67178F2];
const KB=[...K.slice(0,14),0xC9DC06A7,...K.slice(15)];
const COEF=[[0xE82E91B1,0xB32700D0],[0x44DE24C6,0x88DFF51D],[0x3BEB65BC,0x29514038],[0xC89C5933,0xB328CBDF],[0x8D1EC211,0xD405B4D5],[0x314EF5D5,0x26E55F3C],[0xE92491B1,0x607801C6],[0xF0A5B9D5,0x82B2C1FB],[0x06064CF3,0xFA51A3DA],[0xDA79FA60,0x207CC464],[0xBED20560,0x3C3C74F3],[0x89F9C9F8,0xD2D14B61],[0x35FA38C6,0xBB04A2C1],[0xCB49E3C6,0xC5626167]];
const u32=x=>x>>>0, rol16=v=>u32((v<<16)|(v>>>16));
const sigma0=v=>u32((v>>>7)^(v<<25)^(v>>>18)^(v<<14)^(v>>>3));
const sigma1=v=>u32((v>>>17)^(v<<15)^(v>>>19)^(v<<13)^(v>>>10));
const rotr=(v,n)=>u32((v>>>n)|(v<<(32-n)));
function rounds(state,words,first=0){
  let [a,b,c,d,e,f,g,h]=state; const C=first===14?KB:K;
  for(let i=first;i<64;i++){
    const t1=u32(h+(rotr(e,6)^rotr(e,11)^rotr(e,25))+(g^(e&(f^g)))+C[i]+words[i]);
    const t2=u32((rotr(a,2)^rotr(a,13)^rotr(a,22))+((a&b)|(c&(a|b))));
    [a,b,c,d,e,f,g,h]=[u32(t1+t2),a,b,c,u32(d+t1),e,f,g];
  }
  return [a,b,c,d,e,f,g,h];
}
function expand(words,first=16){
  for(let i=first;i<64;i++){
    const x=words[i-2],y=words[i-15];
    words.push(u32(sigma1(x)+words[i-7]+sigma0(y)+words[i-16]));
  }
}
function shaInit(data){
  const be=(arr)=>arr.reduce((v,b)=>u32((v<<8)|b),0);
  const words=new Array(14).fill(0);
  words.push(be([...data.slice(0,3)])); words.push(be([...data.slice(3,7)]));
  for(let i=16;i<30;i++){
    let v=SCHED[i-16];
    if(i-2>=14) v+= i===16 ? u32(sigma1(words[i-2])^0x000B92C0) : sigma1(words[i-2]);
    if(i-7>=14) v+=words[i-7];
    if(i-15>=14) v+= i===29 ? u32(sigma0(words[i-15])^0x059C0B80) : sigma0(words[i-15]);
    words.push(u32(v));
  }
  words.push(u32(sigma1(words[28])+words[23]+sigma0(words[15])+words[14]+0xC9DC06A7-K[14]));
  expand(words,31);
  const working=rounds(STATE,words,14);
  return INIT.map((x,i)=>u32(x+working[i]));
}
function shaDigest(data){
  const length=57+data.length;
  const tail=[...data.slice(7),0x80];
  while((tail.length%64)!==56) tail.push(0);
  const bits=length*8;
  for(let i=7;i>=0;i--) tail.push(Math.floor(bits/2**(8*i))%256);
  let state=shaInit(data.slice(0,7));
  for(let off=0;off<tail.length;off+=64){
    const words=[];
    for(let i=0;i<16;i++) words.push(u32((tail[off+i*4]<<24)|(tail[off+i*4+1]<<16)|(tail[off+i*4+2]<<8)|tail[off+i*4+3]));
    expand(words);
    const working=rounds(state,words);
    state=state.map((x,i)=>u32(x+working[i]));
  }
  const out=[];
  for(const w of state) out.push(w>>>24,(w>>>16)&255,(w>>>8)&255,w&255);
  return out;
}
function cs64(data,digest){
  const le=(o)=>u32(digest[o]|(digest[o+1]<<8)|(digest[o+2]<<16)|(digest[o+3]<<24));
  const keyA=u32(le(0)|1), keyB=u32(le(4)|1);
  const factors=[Math.imul(keyA,0x82893933)>>>0, Math.imul(keyB,0x82893933)>>>0];
  const terms=COEF.map(([c],i)=>Math.imul(c,factors[i%2])>>>0);
  const offsets=COEF.map(([,o])=>o);
  const padded=[0,...data];
  while(padded.length%4) padded.push(0);
  const words=[];
  for(let i=0;i<padded.length;i+=4) words.push(u32(padded[i]|(padded[i+1]<<8)|(padded[i+2]<<16)|(padded[i+3]<<24)));
  if(words.length%2) words.push(0);
  words.forEach((word,index)=>{
    let term=Math.imul(word,index%2===0?keyA:keyB)>>>0;
    let offset=Math.imul(rol16(word),index%2===0?0xEF0569FB:0xC31713DB)>>>0;
    if(index===0){ term=u32(term+Math.imul(0xF2F90B1A,factors[0])); offset=u32(offset+0x0B1A0000); }
    terms.push(term); offsets.push(offset);
  });
  let swapAcc=0,swapLast=0,state=0,acc=0;
  for(let i=0;i<terms.length;i+=2){
    const x=terms[i],y=terms[i+1];
    let t=rol16(u32(offsets[i]+x)); let q=Math.imul(t,0x76F50F34)>>>0;
    swapAcc=u32(swapAcc+u32(Math.imul(rol16(q),0xC3EFEA97)+q));
    t=rol16(u32(offsets[i+1]+y)); q=Math.imul(t,0x1881CE3C)>>>0;
    swapLast=u32(Math.imul(rol16(q),0x35BD1EC9)+q);
    swapAcc=u32(swapAcc+swapLast);
    state=Math.imul(state,keyA)>>>0; state=u32(state+x);
    state=Math.imul(rol16(state),0xCF98B111)>>>0;
    state=Math.imul(rol16(state),0x87085B9F)>>>0;
    state=Math.imul(rol16(state),0x12CEB96D)>>>0;
    state=Math.imul(rol16(state),0x257E1D83)>>>0;
    acc=u32(acc+state);
    t=u32(Math.imul(state,keyB)+y);
    t=Math.imul(rol16(t),0xA27416F5)>>>0;
    t=Math.imul(rol16(t),0xD38396FF)>>>0;
    state=Math.imul(rol16(Math.imul(rol16(t),0x7C932B89)>>>0),0xBFA49F69)>>>0;
    acc=u32(acc+state);
  }
  return [u32(swapLast^state),u32(swapAcc^acc)];
}
function secMsGecV2(){
  const TOKEN="6A5AA1D4EAFF4E9FB37E23D68491D6F4";
  let ticks=Date.now()/1000+11644473600;
  ticks-=ticks%300; ticks*=1e7;
  const data=[...new TextEncoder().encode(String(Math.floor(ticks))+TOKEN)];
  const digest=shaDigest(data);
  const [a,b]=cs64(data,digest);
  const leHex=(w)=>[w&255,(w>>>8)&255,(w>>>16)&255,w>>>24].map(x=>x.toString(16).padStart(2,"0")).join("").toUpperCase();
  return leHex(a)+leHex(b)+"-"+digest.map(x=>x.toString(16).padStart(2,"0")).join("").toUpperCase();
}

function escXml(t) { return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
async function edgeTts(text, voice, rate, pitch) {
  const url = "wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1"
    + `?TrustedClientToken=${EDGE_TOKEN}&Sec-MS-GEC=${secMsGecV2()}&Sec-MS-GEC-Version=2-143.0.3650.75`;
  const muid = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const resp = await fetch(url, { headers: { Upgrade: "websocket",
    Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
    Cookie: `muid=${muid};`, Pragma: "no-cache", "Cache-Control": "no-cache",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0" } });
  const ws = resp.webSocket;
  if (!ws) throw new Error("Edge TTS 連線失敗");
  ws.accept();
  const chunks = [];
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Edge TTS 逾時")), 20000);
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data === "string") {
        if (ev.data.includes("Path:turn.end")) { clearTimeout(timer); resolve(); }
      } else {
        const buf = new Uint8Array(ev.data);
        chunks.push(buf.slice(2 + ((buf[0] << 8) | buf[1])));
      }
    });
    ws.addEventListener("close", () => { clearTimeout(timer); resolve(); });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Edge TTS 連線錯誤")); });
  });
  const ts = new Date().toISOString();
  ws.send(`X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n`
    + JSON.stringify({ context: { synthesis: { audio: { metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "false" },
      outputFormat: "audio-24khz-48kbitrate-mono-mp3" } } } }));
  ws.send(`X-RequestId:${crypto.randomUUID().replace(/-/g, "")}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}Z\r\nPath:ssml\r\n\r\n`
    + `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-TW'>`
    + `<voice name='${voice}'><prosody pitch='${pitch >= 0 ? "+" : ""}${pitch}Hz' rate='${rate >= 0 ? "+" : ""}${rate}%'>`
    + escXml(text) + `</prosody></voice></speak>`);
  try { await done; } finally { try { ws.close(); } catch {} }
  if (!chunks.length) throw new Error("Edge TTS 沒有回傳音訊");
  return new Blob(chunks, { type: "audio/mpeg" });
}
async function googleTts(text) {
  const chunks = [];
  let rest = text;
  while (rest.length > 180) {
    let cut = rest.lastIndexOf("。", 180);
    if (cut < 60) cut = 180;
    chunks.push(rest.slice(0, cut + 1)); rest = rest.slice(cut + 1);
  }
  if (rest) chunks.push(rest);
  const parts = [];
  for (const c of chunks) {
    const u = "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=zh-TW&q=" + encodeURIComponent(c);
    const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error("Google TTS HTTP " + r.status);
    parts.push(await r.arrayBuffer());
  }
  return new Blob(parts, { type: "audio/mpeg" });
}
async function handleTts(request) {
  const body = await request.json().catch(() => ({}));
  const text = String(body.text || "").slice(0, 600).trim();
  if (!text) return json({ error: "沒有文字" }, 400);
  const voice = EDGE_VOICES.has(body.voice) ? body.voice : "zh-TW-HsiaoChenNeural";
  const rate = Math.round((Math.min(1.6, Math.max(0.6, Number(body.rate) || 1)) - 1) * 100);
  const pitch = Math.round((Math.min(1.8, Math.max(0.5, Number(body.pitch) || 1)) - 1) * 50);
  try {
    return new Response(await edgeTts(text, voice, rate, pitch), { headers: { "content-type": "audio/mpeg", "x-tts": "edge" } });
  } catch (e) {
    // 雲哲（zh-TW-YunJheNeural）目前微軟端常斷線，男聲退回雲希
    if (voice === "zh-TW-YunJheNeural") {
      try {
        return new Response(await edgeTts(text, "zh-CN-YunxiNeural", rate, pitch),
          { headers: { "content-type": "audio/mpeg", "x-tts": "edge-yunxi" } });
      } catch {}
    }
    try {
      return new Response(await googleTts(text), { headers: { "content-type": "audio/mpeg", "x-tts": "google", "x-tts-error": e.message.slice(0,100) } });
    } catch { return json({ error: "雲端 TTS 失敗：" + e.message }, 502); }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return json({ ok: true, byok: true, serverAi: Boolean(env.AI_API_KEY), model: env.AI_MODEL || DEFAULT_MODEL });
    }
    if (url.pathname === "/api/tts" && request.method === "POST") return handleTts(request);
    if (url.pathname === "/api/chat" && request.method === "POST") {
      return handleChat(request, env);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};
