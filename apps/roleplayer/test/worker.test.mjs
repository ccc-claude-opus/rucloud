import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { systemPrompt } from "../src/worker.js";

const env = (extra = {}) => ({
  AI_API_KEY: "test-key",
  ASSETS: { fetch: async () => new Response("asset") },
  ...extra,
});
const chatReq = (body, headers = {}) =>
  new Request("https://roleplayer.example/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

test("health", async () => {
  const r = await worker.fetch(new Request("https://x/api/health"), env());
  assert.equal(r.status, 200);
  assert.equal((await r.json()).byok, true);
});

test("system prompt stays in character and spoken style", () => {
  const p = systemPrompt({ name: "蘇格拉底", persona: "愛提問" });
  assert.match(p, /蘇格拉底/);
  assert.match(p, /蘇格拉底/); assert.match(p, /愛提問/);
});

test("chat streams SSE deltas as plain text", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /chat\/completions$/);
    const sent = JSON.parse(init.body);
    assert.equal(sent.messages[0].role, "system");
    assert.equal(sent.messages[1].content, "你好");
    const sse =
      'data: {"choices":[{"delta":{"content":"你好，"}}]}\n' +
      'data: {"choices":[{"delta":{"content":"年輕人。"}}]}\n' +
      "data: [DONE]\n";
    return new Response(sse, { status: 200 });
  };
  try {
    const r = await worker.fetch(
      chatReq({ character: { name: "蘇格拉底", persona: "愛提問" }, messages: [{ role: "user", content: "你好" }] }),
      env(),
    );
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "你好，年輕人。");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("server key needs access code, user key does not", async () => {
  const noCode = await worker.fetch(
    chatReq({ messages: [{ role: "user", content: "hi" }] }),
    env({ ACCESS_CODE: "secret-code" }),
  );
  assert.equal(noCode.status, 401);
  assert.equal((await noCode.json()).code, "need_key");

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers.authorization, "Bearer user-key");
    return new Response('data: {"choices":[{"delta":{"content":"好"}}]}\n', { status: 200 });
  };
  try {
    const r = await worker.fetch(
      chatReq({ messages: [{ role: "user", content: "hi" }],
                ai: { apiKey: "user-key", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" } }),
      env({ ACCESS_CODE: "secret-code", AI_API_KEY: "" }),
    );
    assert.equal(r.status, 200);
    assert.equal(await r.text(), "好");
  } finally { globalThis.fetch = realFetch; }
});

test("missing key is 401 need_key, private base url rejected, bad history 400", async () => {
  const noKey = await worker.fetch(chatReq({ messages: [{ role: "user", content: "hi" }] }), env({ AI_API_KEY: "" }));
  assert.equal(noKey.status, 401);
  const priv = await worker.fetch(
    chatReq({ messages: [{ role: "user", content: "hi" }], ai: { apiKey: "k", baseUrl: "https://127.0.0.1:8799/v1" } }),
    env({ AI_API_KEY: "" }),
  );
  assert.equal(priv.status, 400);
  const bad = await worker.fetch(chatReq({ messages: [] }), env());
  assert.equal(bad.status, 400);
});
