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
```

## 行為

- `command` 是 argv 陣列，不經 shell；只有 rucloud.toml 裡寫死的指令會被執行。
- 程式應聽 `127.0.0.1:<port>`（或讀 `PORT` 環境變數）；對外只經 rucloud 閘道，請求帶 `X-Forwarded-For`、`X-Forwarded-Proto`、`X-Forwarded-Host`。
- 每 5 秒健康檢查一次；程序結束且 `restart = true` 時自動重啟。rucloud 收到 SIGTERM 時殺掉子程序。
- 網域不能和 Worker 應用重複；名稱也不能重複。自動憑證（ACME）涵蓋 native 的網域。
- 本機開發沒有 `[domain]` 時，用 `<名稱>.localhost:<edge port>` 進來。

## 安全邊界

- 只有站長在 rucloud.toml 宣告的程式會跑；`[install]`、`[dynamic]` 的不可信應用不能宣告 native，也碰不到它。
- 原生程式目前以 rucloud 的使用者身分執行、沒有 bubblewrap 籠子——它等同站長自己部署的服務，不要拿來跑不可信的程式碼。之後可評估 `isolate = true` 進籠子。
- 程式自己聽的埠若綁 `0.0.0.0` 會繞過閘道直接對外；請綁 `127.0.0.1`。

## 原型限制

- WebSocket upgrade 尚未轉接（一般 HTTP、串流回應、SSE 可以）。rubook 的 live canvas 需要 WebSocket，是下一步。
- 管理 API（`/apps`、`/health`、metrics、tail）尚未涵蓋 native；目前看 rucloud 的 log。
- 沒有 `env.EXEC` 之類的 Worker 綁定；Worker 要用原生功能，先經 HTTP 呼叫 native 應用的子網域或 `127.0.0.1:<port>`（同機時）。
