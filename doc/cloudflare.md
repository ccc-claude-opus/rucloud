# Cloudflare 相容對照

同一個 wrangler 專案，`wrangler deploy` 到 Cloudflare、`rucloud deploy` 到自己的主機。
這一頁列每種綁定在兩邊的支援狀況與差異；細節見 [bindings.md](bindings.md)。
部署前用 `rucloud check --cloudflare [rucloud.toml | 應用資料夾]` 檢查：
用了 rucloud 獨有功能（`[dynamic]`、`[install]`、`[[native]]`、`[replicate]`、`[ai_gateway]`、`[isolation]`）、
wrangler 設定裡的 rucloud 擴充欄位（R2 `event_notifications`、Queues `retry_delay`、Vectorize `metric`），
以及原始碼裡 Cloudflare 不支援的 Node API（`node:child_process`、`node:worker_threads`、`node:dgram`、
`node:sqlite`、可寫的 `node:fs`、`process.exit`、`__dirname` 等），都會列成警告。

| 綁定 / 功能 | Cloudflare | rucloud | 差異 |
|---|---|---|---|
| Workers 執行環境 | ✓ | ✓ | rucloud 是真的 Node.js（等同永遠開著 `nodejs_compat`），不打包、`node_modules` 直接載入；`request.cf` 是假值（`colo: "LOCAL"`）；沒有逐請求 CPU 計時，事件迴圈卡住超過 `max_block_ms` 重開程序 |
| Static Assets | ✓ | ✓ | `html_handling` 固定為 `/a` 找 `a`、`a.html`、`a/index.html`，不做 307 轉址 |
| D1 | ✓ | ✓ | 單機 SQLite；`withSession` 回傳同一個資料庫（沒有讀取複本）；匯出/匯入見下 |
| KV | ✓ | ✓ | rucloud 強一致（Cloudflare 最終一致、最長 60 秒）；`expirationTtl` 沒有 60 秒下限 |
| R2 | ✓ | ✓ | 條件式 put（`onlyIf`）✓；不支援 `include` 選項、`ssecKey`；S3 相容 API 不支援建/刪 bucket、versioning、ACL、lifecycle |
| Queues | ✓ | ✓ | rucloud 另有 HTTP pull consumer 與 R2 事件通知的 wrangler 擴充欄位；`retry_delay` 是 rucloud 擴充 |
| Cron Triggers | ✓ | ✓ | 5 欄位語法、UTC |
| Durable Objects | ✓ | ✓ | WebSocket hibernation 的物件不會真的休眠；point-in-time recovery 為本機快照（見 bindings.md）；同物件事件完全依序處理 |
| Vectorize | ✓ | ✓ | rucloud 是精確搜尋（不是近似索引），`metric` 是 rucloud 擴充欄位 |
| Images | ✓ | ✓ | 不能輸出 AVIF；沒有 trim/sharpen/gamma 等參數 |
| send_email | ✓ | ✓ | rucloud 走自己設定的 SMTP；只能寄給驗證過的收件地址（規則同 Cloudflare） |
| Email Routing（收信） | ✓ | ✗ | 依賴 Cloudflare 網路，不打算做 |
| Rate Limiting | ✓ | ✓ | 固定窗口 |
| Workflows | ✓ | ✓ | 重播式執行；重試等待在 Worker 程序裡進行 |
| Hyperdrive | ✓ | 部分 | 只有 `connectionString`，不做連線池與查詢快取 |
| Analytics Engine | ✓ | ✓ | SQLite 的 SQL（不是 ClickHouse 方言）；不取樣；保留 92 天 |
| Service bindings | ✓ | ✓ | RPC 不支援傳函式或 stub |
| Workers AI | ✓ | ✓ | 轉給 OpenAI 相容後端；文字、embedding、圖片生成、語音轉文字/合成（後端需支援對應 endpoint） |
| AI Gateway | ✓ | ✓ | HTTP 代理；沒有儀表板 |
| WebSocket | ✓ | ✓ | `permessage-deflate` 壓縮 ✓；單則訊息上限 32 MB |
| HTMLRewriter | ✓ | ✓ | 選擇器子集，含 `:nth-child` 等虛擬類別（見 bindings.md） |
| `connect()`（cloudflare:sockets） | ✓ | ✓ | 沒有 Cloudflare 對 25 埠等的限制 |
| Containers | ✓ | ✗ | 不做（站長自己的原生程式用 `[[native]]`） |
| Browser Rendering | ✓ | ✗ | 不做 |
| Tail Workers | ✓ | ✗ | 用 `rucloud tail` 或管理埠 `/tail` |
| Workers for Platforms（dispatch_namespaces） | ✓ | ✗ | 執行中新增應用用 rucloud 獨有的 `[dynamic]` / `[install]` |
| mTLS 憑證綁定 | ✓ | ✗ | |
| Secrets Store | ✓ | ✗ | 用 `.dev.vars` / `env_file` / `rucloud secret` |
| Pipelines | ✓ | ✗ | |
| VPC services | ✓ | ✗ | |
| unsafe 綁定 | ✓ | ✗ | |
| Smart Placement | ✓ | ✗ | 單機，沒有意義 |
| 全球複製 / Anycast / DDoS / WAF | ✓ | ✗ | 依賴 Cloudflare 網路，不打算做 |

## rucloud 獨有（Cloudflare 沒有）

`[[native]]` 原生 sidecar、`[dynamic]` / `[install]` 執行中新增與安裝應用、`[replicate]` 持續複寫、
`[ai_gateway]` 本機代理、`[isolation]` 作業系統層級隔離、`sandbox = false` 的完整 Node 存取、
R2 事件通知寫在 wrangler 設定裡、Queues `retry_delay`、Vectorize `metric`。
用了這些就不能原封不動搬到 Cloudflare，`rucloud check --cloudflare` 會逐項列出。

## 資料搬家

```bash
# D1：SQL 檔，格式和 wrangler d1 export 相同，兩邊互通
rucloud d1 export <應用> <資料庫> -o backup.sql
rucloud d1 import <應用> <資料庫> --file backup.sql
wrangler d1 execute <資料庫> --remote --file backup.sql   # 搬到 Cloudflare

# KV：JSON（值 base64，含 metadata 與 expiration）
rucloud kv export <應用> --binding KV -o kv.json
rucloud kv import <應用> --binding KV --file kv.json

# R2：tar 檔（manifest.json + 物件內容，含 http/custom metadata）
rucloud r2 export <應用> <bucket> -o bucket.tar
rucloud r2 import <應用> <bucket> --file bucket.tar
```

R2 也可以用 S3 相容 API 配合 rclone 搬（見 bindings.md 的 S3 一節）：
`rclone sync` 兩邊都當 S3 remote 即可，Cloudflare 那邊用 R2 的 S3 token。
