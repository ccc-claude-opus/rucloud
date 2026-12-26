# roleplayer — AI 角色扮演語音聊天

選一個角色，按麥克風說話，AI 用角色的口吻回你並唸出來。也可以打字。
同一份程式跑 **Cloudflare Workers**、**rucloud**，並且是 **PWA**（可加到手機主畫面）。

## 功能

- 內建角色：蘇格拉底、俠客沈青、貓娘小鈴、Lean 教授、偵探老周；可自訂角色（名字、persona、開場白）
- 語音輸入：瀏覽器 Web Speech API（zh-TW，Chrome 效果最好）
- 語音輸出：AI 回覆串流顯示、一句一句唸；說話或送出新訊息會打斷朗讀
- 對話記憶：每個角色分開存在瀏覽器 localStorage，不用登入
- 語言模型：使用者自填 key（BYOK），內建 NVIDIA / OpenAI / DeepSeek / Gemini / OpenRouter / xAI / Groq / MiniMax 預設與自訂 OpenAI 相容端點；key 只存瀏覽器（可選記住或每次輸入），伺服器不保存、不需要存取代碼

## API key（使用者自填）

開網站按 ⚙️，選廠商、貼上自己的 API key、選要不要記在這台瀏覽器
（不記就只存到關閉分頁，下次重新輸入）。key 經本站轉發給廠商，伺服器不保存。

站方也可以用 secret env 提供共用 key（選填）：`AI_API_KEY` / `AI_BASE_URL` / `AI_MODEL`，
並用 `ACCESS_CODE` 保護共用 key；使用者自填 key 時不需要存取代碼。

## 本機開發

```bash
rucloud dev .          # rucloud 本機跑（secret 放 .dev.vars）
npm run dev            # 或 wrangler dev（Cloudflare 本機）
npm test               # worker 單元測試（mock 語言模型）
```

`.dev.vars` 範例（不要 commit）：

```
AI_API_KEY=...
AI_MODEL=z-ai/glm-5.3-flash
```

## 部署到 rucloud（roleplayer.rucloud.cc）

在 rucloud.cc repo 用 upload-site 部署這個資料夾，再設定 secret：

```bash
cd /Users/Shared/ccc/project/site/rucloud.cc
scripts/upload-site.sh /Users/Shared/ccc/project/muse/roleplayer roleplayer
scripts/put-secrets.sh roleplayer secret/roleplayer.env AI_API_KEY AI_BASE_URL AI_MODEL ACCESS_CODE   # 選填：站方共用 key
```

## 部署到 Cloudflare

```bash
npx wrangler secret put AI_API_KEY
npx wrangler secret put ACCESS_CODE   # 選填
npm run deploy
```

## 已知限制

- 瀏覽器語音辨識在 iPhone Safari 支援差，建議 Chrome；聲音是系統 TTS，比較機械。
- 沒有帳號系統，對話只存在該瀏覽器；清掉瀏覽器資料就沒了。
- 若站方放了共用 key 又沒設 `ACCESS_CODE`，任何人都能用那把 key 的額度；純 BYOK 部署不用放任何 secret。
