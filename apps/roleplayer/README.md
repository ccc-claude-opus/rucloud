# roleplayer — AI 角色扮演語音聊天

選一個角色，按麥克風說話，AI 用角色的口吻回你並唸出來。也可以打字。
同一份程式跑 **Cloudflare Workers**、**rucloud**，並且是 **PWA**（可加到手機主畫面）。

## 功能

- 內建角色：小明、小華（在最上面）、蘇格拉底、俠客沈青、貓娘小鈴、Lean 教授、偵探老周；可自訂角色（名字、persona、開場白）。親密關係角色不內建，使用者自行新增
- 語音輸入：瀏覽器 Web Speech API（zh-TW，Chrome 效果最好）。按麥克風說的話先累積在輸入框，不會自動送出，檢查修改後按 ➤ 才送出
- 連續對話模式：按 📞 像打電話一樣聊，停頓 3 秒自動送出（也可按 ➤ 提早送出），AI 講完自動繼續聽；AI 說話期間忽略喇叭回音，避免自問自答
- 語音輸出：AI 回覆串流顯示、一句一句唸；說話或送出新訊息會打斷朗讀。預設用免費雲端 Edge TTS：女生曉臻（台灣女聲）、男生雲哲（台灣男聲，微軟端斷線時自動退回雲希）；也可改用瀏覽器內建聲音
- 每個角色記住自己的聲音：雲端聲音、音調（0.5–1.8）、速度（0.6–1.6）滑桿可調、可試聽，換角色自動換聲音
- 對話記憶：每個角色分開存在瀏覽器 localStorage，不用登入；另有長期記憶摘要，把舊對話濃縮成「她記得的事」（名字、工作、喜好），聊久了像老朋友
- 角色頭像與表情、情境招呼：選角色會主動打招呼、接上次話題
- 手機版面：鍵盤跳出時標題列留在最上面、輸入列貼在鍵盤上方（visualViewport + `interactive-widget=resizes-content`，Android Chrome 驗證）
- 法律提醒：首次進入跳 18+ 使用提醒（角色均為成年虛構人物、AI 不是真人、附 1925 安心專線），有「未成年或不同意，離開」按鈕；系統提示設禁線（不扮演未成年、不與家人關係角色進行浪漫或性內容、不產生露骨內容），但模型由使用者自備，本站不保證模型一定拒絕，違規責任由使用者承擔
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

- 瀏覽器語音辨識在 iPhone Safari 支援差，建議 Chrome。
- 雲端 Edge TTS 是微軟 Edge 瀏覽器朗讀服務的非官方介面，免費不用 key，但微軟未公開授權第三方使用，隨時可能被擋；被擋時自動退回瀏覽器內建聲音。正式公開推廣時建議改用使用者自填 Google / Azure key 的官方免費額度。
- 沒有帳號系統，對話、長期記憶、自訂角色與聲音設定只存在該瀏覽器；清掉瀏覽器資料就沒了，也不會同步到其他裝置。
- 若站方放了共用 key 又沒設 `ACCESS_CODE`，任何人都能用那把 key 的額度；純 BYOK 部署不用放任何 secret。
