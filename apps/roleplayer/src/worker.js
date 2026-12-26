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
      temperature: 0.9,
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return json({ ok: true, byok: true, serverAi: Boolean(env.AI_API_KEY), model: env.AI_MODEL || DEFAULT_MODEL });
    }
    if (url.pathname === "/api/chat" && request.method === "POST") {
      return handleChat(request, env);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "not found" }, 404);
    return env.ASSETS.fetch(request);
  },
};
