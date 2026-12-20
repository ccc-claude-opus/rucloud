# 原生 sidecar（`[[native]]`）

rucloud 擴充，Cloudflare Workers 沒有：站長自己的原生程式（rubook、leanbook、rusearch 原生版、ffmpeg 服務…）由 rucloud 啟動、監督、健康檢查、掛了重啟，並以子網域反向代理進去。Worker 做不了的事（spawn kernel 行程、編譯、原生函式庫）交給原生程式，TLS、Host 分派、憑證和 Worker 應用共用同一套。

```toml
# rucloud.toml
[domain]
base = "example.com"

[[native]]
name = "rubook"                       # → rubook.example.com
command = ["rubook", "--port", "8766", "--file", "/srv/notebooks"]
cwd = "/srv/notebooks"                # 可省略；相對路徑以 rucloud.toml 為準
port = 8766                           # 程式自己聽的本機埠（127.0.0.1）
hosts = ["book.example.com"]          # 可省略；額外的網域
env = { RUBOOK_HOME = "/srv/rubook" } # 可省略；PORT 會自動設成 port 的值
health_path = "/"                     # 可省略；GET 回 2xx/3xx 算活著
restart = true                        # 可省略；結束後退避重啟（1 秒起、上限 30 秒）
isolate = false                       # 可省略；true = bubblewrap 籠子（Linux）
memory_mb = 256                       # 可省略；cgroup v2 記憶體上限（Linux，best-effort）
cpu = 0.5                             # 可省略；cgroup v2 CPU 上限（顆數）
health_failures = 3                   # 可省略；連續健康檢查失敗幾次殺掉重啟（0 = 不重啟；啟動 60 秒寬限）
```

## 行為

- `command` 是 argv 陣列，不經 shell；只有 rucloud.toml 裡寫死的指令會被執行。
- 程式應聽 `127.0.0.1:<port>`（或讀 `PORT` 環境變數）；對外只經 rucloud 閘道，請求帶 `X-Forwarded-For`、`X-Forwarded-Proto`、`X-Forwarded-Host`。
- 每 5 秒健康檢查一次；程序結束且 `restart = true` 時自動重啟。rucloud 收到 SIGTERM 時殺掉子程序。
- 網域不能和 Worker 應用重複；名稱也不能重複。自動憑證（ACME）涵蓋 native 的網域。
- 本機開發沒有 `[domain]` 時，用 `<名稱>.localhost:<edge port>` 進來。

## 安全邊界

- 只有站長在 rucloud.toml 宣告的程式會跑；`[install]`、`[dynamic]` 的不可信應用不能宣告 native，也碰不到它。
- 預設以 rucloud 的使用者身分執行、沒有籠子——等同站長自己部署的服務。`isolate = true`（Linux）進 bubblewrap 籠子：系統目錄唯讀、只有 `cwd` 可寫、`/tmp` 是 tmpfs、看不到家目錄與其他應用資料；網路共用（要聽 127.0.0.1:<port>，也代表能連外）。macOS 不支援 isolate（啟動時報錯）。半可信程式用 isolate，不可信程式碼仍不要跑。
- 程式自己聽的埠若綁 `0.0.0.0` 會繞過閘道直接對外；請綁 `127.0.0.1`。

## 原型限制

- WebSocket upgrade 已轉接（原始 TCP 對接，rucloud 不解讀訊框；rubook/leanbook 的 live canvas 可用）。一般 HTTP、串流回應、SSE 也可以。
- 管理 API 已涵蓋 native：`/apps` 列出（`kind: "native"`，含 healthy/pid/restarts）、`/health` 與 `/stats` 的 `natives` 段（dashboard 顯示卡片）、`/metrics` 的 `rucloud_native_healthy` 與 `rucloud_native_restarts_total`。子程序 stdout/stderr 收進 log，`/apps/<name>/logs` 與 `/apps/<name>/tail`（SSE）跟 Worker 應用同一介面。
- 沒有 `env.EXEC` 之類的 Worker 綁定；Worker 要用原生功能，先經 HTTP 呼叫 native 應用的子網域或 `127.0.0.1:<port>`（同機時）。
