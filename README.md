# rucloud

**A self-hostable Cloudflare-Workers-like platform.** The Rust core handles the edge gateway (HTTP/HTTPS, WebSocket), static assets and every data binding — D1, KV, R2 (with an S3-compatible API), Queues, Cron, Durable Objects (incl. SQLite storage), Workflows, Vectorize, Images, Email sending (SMTP), Analytics Engine, Rate Limiting, Workers AI and AI Gateway. Worker JavaScript/TypeScript runs unmodified on Node.js. Point it at a folder with a `wrangler.jsonc` or `wrangler.toml` and it runs.

自架的 Cloudflare Workers 平台：**Rust 寫基礎建設、Node.js 跑 Worker 程式碼**。拿現成的 wrangler 專案（`wrangler.jsonc` 或 `wrangler.toml`、JS 或 TypeScript、`public/`），不改一行就能在自己的機器或 Docker 上跑。

```bash
cargo install rucloud
rucloud init my-app -t d1                      # 從範本開始（rucloud init --list）
rucloud dev my-app --d1-migrate                # 像 wrangler dev：http://localhost:8787
rucloud check rucloud.toml                     # 啟動前檢查設定
rucloud serve rucloud.toml                     # 一個程序跑多個應用（正式部署）
rucloud deploy ./my-worker -m "新版本"          # 不停機部署到執行中的 rucloud（沒有這個應用就新增）
```

需要 Node.js 22.15 以上（建議 24）。1.0 起遵守語意化版本，承諾範圍見 [doc/stability.md](doc/stability.md)。

在新的 Linux 主機上架成像 Cloudflare 一樣（自己的網域、自動子網域與 HTTPS、`rucloud deploy`）：

```bash
curl -fsSL https://raw.githubusercontent.com/ccc-claude-opus/rucloud/main/install.sh | sudo bash -s -- --domain example.com --email me@example.com
```

詳見 [doc/deploy.md](doc/deploy.md) 的「新主機」。

## 架構

```mermaid
flowchart LR
  C[使用者] --> G["Rust 閘道<br/>(axum)"]
  G -- 比對到檔案 --> A[Static Assets<br/>記憶體快取 + ETag]
  G -- /api/* 等 --> P["Worker 程序池<br/>(Node.js × N)"]
  P -- env.DB / env.KV … --> BAPI["Rust 綁定 API<br/>(127.0.0.1 + token)"]
  BAPI --> D1[(D1<br/>SQLite)]
  BAPI --> KV[(KV<br/>SQLite)]
  BAPI --> R2[(R2<br/>檔案 + SQLite)]
  BAPI --> DO[(Durable Objects<br/>storage + alarm)]
  BAPI --> VEC[(Vectorize)]
  BAPI --> Q[(Queues)]
  Q -- 分批 --> P
  CRON[Cron] --> P
  P -- fetch --> AIG[AI Gateway<br/>log/快取/限流/重試] --> LLM[OpenAI / NVIDIA / …]
```

* 靜態檔案完全不經過 JS：Rust 直接回應（約 9.6 萬 req/s）。
* Worker 程式碼用 Node 跑，`fetch`、`Request`、`Response`、`ReadableStream`、`crypto.subtle` 都是原生的；串流（SSE）一路穿透。
* 所有狀態都在 Rust 這邊（SQLite），所以 Worker 程序可以開很多個、掛了自動重開，資料一致。
* Worker 程序跑在 Node 權限模型的沙箱裡（只能讀自己的資料夾、不能開子程序），每個應用有自己的綁定 token；卡住或記憶體爆掉會自動重開。
* Durable Object 依 id 固定交給同一個程序，保證單一實例；同一物件的事件依序處理。

詳細設計見 [doc/architecture.md](doc/architecture.md)。

## 支援的 Cloudflare 產品

| 產品 | wrangler 設定 | 狀態 |
|---|---|---|
| Workers（`export default { fetch }`、`WorkerEntrypoint`、`addEventListener`） | `main` | ✓ |
| WebSocket（`WebSocketPair`、101 回應） | — | ✓ |
| Static Assets（`run_worker_first`、`not_found_handling`、`env.ASSETS.fetch`） | `assets` | ✓ |
| 環境變數 / 密鑰（`.dev.vars`、`.env`、`env_file`） | `vars` | ✓ |
| D1（`prepare/bind/first/all/run/raw`、`batch` 交易、`exec`） | `d1_databases` | ✓ |
| KV（`get/put/delete/list`、metadata、TTL、bulk get） | `kv_namespaces` | ✓ 強一致 |
| R2（`get/put/head/delete/list`、range、metadata、delimiter、multipart） | `r2_buckets` | ✓ |
| R2 的 S3 相容 API（SigV4、presigned URL、multipart） | `rucloud.toml` 的 `[s3]` | ✓ |
| Queues（producer + consumer、批次、retry、delay、DLQ，跨應用） | `queues` | ✓ |
| Cron Triggers | `triggers.crons` | ✓（開發模式可 `GET /__scheduled?cron=...`） |
| Durable Objects（`fetch`、RPC 方法、`ctx.storage`、`blockConcurrencyWhile`、alarm、WebSocket hibernation、`ctx.storage.sql`） | `durable_objects`、`migrations` | ✓ |
| Vectorize（`upsert/insert/query/getByIds/deleteByIds`、metadata 過濾） | `vectorize` | ✓ 精確搜尋（10 萬筆約 13 ms） |
| Rate Limiting binding | `ratelimits` | ✓ |
| Service bindings（`env.OTHER.fetch`、RPC 方法、具名 entrypoint） | `services` | ✓ |
| Workflows（`step.do` / `sleep` / `waitForEvent`，持久化、可重試） | `workflows` | ✓ |
| Hyperdrive（連線字串） | `hyperdrive` | ✓（不做連線池） |
| Analytics Engine（`writeDataPoint` + SQL 查詢） | `analytics_engine_datasets` | ✓ |
| Workers AI（`env.AI.run`） | `ai` | ✓ 轉給 OpenAI 相容後端（`[ai]` 或管理 API 設定；每個應用每天的用量與上限） |
| Images（`env.IMAGES`：`info`、`transform`、`draw`、`output`） | `images` | ✓ JPEG / PNG / WebP / GIF（不能輸出 AVIF） |
| 寄信（`send_email`、`cloudflare:email` 的 `EmailMessage`） | `send_email` | ✓ 透過 SMTP，只能寄給驗證過的地址 |
| AI Gateway（log、快取、限流、重試） | `rucloud.toml` 的 `[ai_gateway]` | ✓ |
| HTTPS（自備憑證、ACME 自動申請）、gzip / brotli、回應快取 | `rucloud.toml` 的 `[tls]`、`cache_mb` | ✓ |
| `import … from 'cloudflare:workers'`、`caches.default` | — | ✓ |
| `HTMLRewriter` | — | ✓ 子集（串流） |
| TCP socket（`connect()`、`cloudflare:sockets`） | — | ✓ |

完整的 API 對照與差異見 [doc/bindings.md](doc/bindings.md)。

## 指令

| 指令 | 用途 |
|---|---|
| `rucloud dev [應用資料夾] --port 8787 [--bind 0.0.0.0] [--env 名稱] [--instances N] [--d1-migrate] [--d1-init DB=schema.sql] [--state .rucloud]` | 開發模式，程式碼改了自動重載 |
| `rucloud serve [rucloud.toml]` | 依設定檔同時跑多個應用（正式部署） |
| `rucloud init [資料夾] -t hello \| typescript \| d1 \| durable-object` | 從範本建立新專案 |
| `rucloud types [應用資料夾]` | 產生 `Env` 的 TypeScript 型別（worker-configuration.d.ts） |
| `rucloud check [rucloud.toml \| 應用資料夾] [--cloudflare]` | 檢查設定（打錯字、找不到的檔案、重複的埠、不支援的 wrangler 欄位）；`--cloudflare` 檢查搬到 Cloudflare 會不會壞，見 [doc/cloudflare.md](doc/cloudflare.md) |
| `rucloud d1 execute <應用資料夾> <資料庫> --file schema.sql \| --command "SELECT …"` | 對本機 D1 執行 SQL |
| `rucloud d1 export <應用資料夾> <資料庫> -o dump.sql` | 匯出 D1 |
| `rucloud d1 migrations create \| list \| apply <應用資料夾> <資料庫>` | D1 migrations（同 wrangler 的格式） |
| `rucloud kv put \| get \| list \| delete <應用資料夾> … --binding KV` | 本機 KV |
| `rucloud r2 object put \| get \| list \| delete <應用資料夾> <bucket>/<key>` | 本機 R2 |
| 管理埠首頁 <http://127.0.0.1:8799/> | 網頁管理介面：狀態、log、版本、快取、Analytics |
| `rucloud tail <應用> [--admin http://127.0.0.1:8799] [--kind error]` | 即時看 log |
| `rucloud deploy [資料夾] [-m 說明]`、`versions`、`rollback [--to 版本]`、`reload` | 部署（沒有這個應用就新增）、版本管理（不停機） |
| `rucloud secret put \| list \| delete <應用> [名稱]`、`rucloud delete <應用> [--purge]` | 密鑰（對應 `wrangler secret`）、刪除部署時新增的應用 |
| `rucloud purge <應用> [--prefix 主機/路徑]` | 清閘道快取 |
| `rucloud analytics "SELECT …"` | 查 Analytics Engine |
| `rucloud backup -o 檔案`、`rucloud restore 檔案` | 備份與還原所有資料 |
| `rucloud replica status \| restore [--at 時間]` | 持續複寫（`[replicate]`）的狀態與還原 |
| 管理 API `PUT /apps/<名稱>`、`DELETE /apps/<名稱>` | 執行中新增、更新、刪除應用（`[dynamic]`；安裝的應用 `[install]` 與它們的權限，見 [doc/deploy.md](doc/deploy.md)） |
| 管理 API `/email`、`/ai` | 寄信（SMTP）與 Workers AI 後端的設定、AI 的用量 |
| `rucloud ai-gateway --port 8790 [--cache-ttl 60]` | 單獨跑 AI Gateway |

`rucloud.toml` 的寫法與 Docker 部署見 [doc/deploy.md](doc/deploy.md)。不可信的應用（`[install]`、`[dynamic]`）在 Linux 上會放進 bubblewrap 的籠子（`[isolation]`：自己的 namespace、seccomp、cgroup，連外只經過只放行網際網路位址的出口代理）。

## 跑 test-apps

`cloudflare/test-apps`（和本 repo 放在同一層的資料夾）裡的四個應用都能直接跑（已驗證）：

| 應用 | 用到 | 指令 |
|---|---|---|
| mini-lang-expert | Workers、Assets、密鑰、外連 SSE 串流 | `rucloud dev ../cloudflare/test-apps/mini-lang-expert` |
| aichat | Workers、Assets、串流代理 | `rucloud dev ../cloudflare/test-apps/aichat` |
| myshop | D1、HMAC cookie、PBKDF2 | `rucloud dev ../cloudflare/test-apps/myshop --d1-init DB=schema.sql` |
| friendbook | D1 + KV | `rucloud dev ../cloudflare/test-apps/friendbook --d1-init DB=schema.sql` |

或一次全部跑起來：`docker compose up --build`，再開 <http://localhost:8701>～<http://localhost:8704>。

## 範例與應用

`examples/` 是示範 rucloud 功能的小範例；`apps/` 是完整、可以直接拿來用的應用。兩者都是標準的 wrangler 專案，都寫在 `examples/rucloud.toml` 裡，一個指令就能全部跑起來（線上版：<https://rucloud.cc/>）。

| 範例 | 內容 | `rucloud serve examples/rucloud.toml` 後的網址 |
|---|---|---|
| [examples/portal](examples/portal) | 首頁：主打 rupm 套件搜尋與作者頁，範例應用列在下面（只有靜態檔案；線上版 <https://rucloud.cc/>） | <http://portal.localhost:8700> |
| [examples/showcase](examples/showcase) | 所有綁定一次示範（R2、Queues、Cron、DO、Vectorize、限流、service binding） | <http://localhost:8710> |
| [examples/hello](examples/hello) | 最小 Worker，給 showcase 的 service binding 呼叫 | <http://hello.localhost:8700> |
| [examples/chat](examples/chat) | WebSocket 聊天室：每個房間一個 SQLite 型 Durable Object（hibernation API + `ctx.storage.sql`） | <http://localhost:8713> |

| 應用 | 內容 | 網址 |
|---|---|---|
| [apps/myshop](apps/myshop) | 個人商店 POS：D1、HMAC cookie、PBKDF2（取自 test-apps） | <http://localhost:8711> |
| [apps/friendbook](apps/friendbook) | 社群網站：D1 + KV 快取與熱門排行（取自 test-apps） | <http://localhost:8712> |
| [apps/markpedia](apps/markpedia) | Markdown 維基百科：D1 + Assets，三層分類樹（9 學門 / 36 次分類 / 111 條目）（取自 test-apps） | <http://localhost:8714> |
| [apps/map](apps/map) | [Leaflet](https://leafletjs.com/) 釘選地圖：點地圖新增釘選，資料存 D1 | <http://localhost:8715> |
| [apps/music](apps/music) | 音樂學習：樂理教室、聽力訓練、跟彈歌曲、Web MIDI 虛擬鋼琴，成績存 D1 | <http://localhost:8716> |
| [apps/app-builder](apps/app-builder) | AI 網站產生器（Lovable 式）：帳號、AI 對話串流，可產出靜態網頁或全端 Worker + D1 專案並打包下載；每個產生的專案在執行中新增成獨立的應用（`[dynamic]`，rucloud 專用） | <http://localhost:8717> |
| [apps/boardgame](apps/boardgame) | 棋藝軒：象棋、西洋棋、五子棋、跳棋、大富翁線上對戰（Durable Object + WebSocket hibernation，React 前端） | <http://localhost:8718> |
| [rupm](https://github.com/ccc-claude-opus/rupm)（另一個 repo） | 多語言套件管理器與搜尋網站：Lean、C/C++、Cloudflare 應用（可從 GitHub 子資料夾安裝並 `rucloud deploy`）；Rust / npm / pip 轉接官方 registry | `deploy/upload-site.sh ../rupm/site rupm` → <https://rupm.rucloud.cc/> |

```bash
rucloud serve examples/rucloud.toml
curl localhost:8710/api/do        # Durable Object 計數器
```

myshop 與 friendbook 示範用的 `AUTH_SECRET` 放在 `.dev.vars.example`，自己部署時請換掉。

## sites/

[sites/](sites) 放 rucloud.cc 上實際營運的網站（每個都是只有靜態檔案的 wrangler 專案）：

| 網站 | 內容 | 線上版 |
|---|---|---|
| [sites/ccc](sites/ccc) | 陳鍾誠的個人介紹頁 | <https://ccc.rucloud.cc/> |
| [sites/webportal](sites/webportal) | 入口網站（網頁導航） | <https://webportal.rucloud.cc/> |

它們沒有寫在 `examples/rucloud.toml` 裡，而是用 `rucloud deploy` 佈署到執行中的伺服器（部署後複製到 state 目錄，改了檔案要重新佈署）：

```bash
rucloud deploy sites/ccc --admin <管理 API> -m "更新"   # 沒有這個應用就自動新增
```

想在本機一起跑，可以在 `examples/rucloud.toml` 加上 `[[app]] path = "../sites/ccc"`，重啟後從 <http://ccc.localhost:8700> 開啟。

## 開發

```bash
cargo test                      # 單元測試 + tests/e2e 整合測試（需要 Node.js 22.15+）
node --test tests/e2e/*.test.mjs  # 只跑整合測試（先 cargo build）
```

整合測試每個檔案會在暫存資料夾起一個真的 rucloud，跑 `examples/` 與 `tests/fixtures/` 裡的應用。CI 設定在 `.github/workflows/ci.yml`。

## 文件

| 文件 | 內容 |
|---|---|
| [doc/deploy.md](doc/deploy.md) | `rucloud.toml` 所有欄位、HTTPS、監控、部署與備份、Docker |
| [doc/bindings.md](doc/bindings.md) | 每個 Cloudflare API 的支援程度與差異 |
| [doc/architecture.md](doc/architecture.md) | 內部設計：閘道、Worker 程序池、綁定 API、隔離、資料存放 |
| [doc/stability.md](doc/stability.md) | 1.x 的相容性承諾 |
| [doc/roadmap.md](doc/roadmap.md) | 版本規劃 |
| [CHANGELOG.md](CHANGELOG.md) | 每版的變更 |

## 授權

MIT
