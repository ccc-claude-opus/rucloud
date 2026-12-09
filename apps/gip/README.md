# gip — 多語言套件管理器與搜尋網站

gip 替兩種**沒有好用中央套件管理**的語言整理套件，並對已經有完整套件管理器的語言直接轉接：

| 語言 | 索引來源 | `gip install` 做什麼 |
|---|---|---|
| Lean | gip 索引：Reservoir + GitHub（Reservoir 沒收錄的也收）前 100 名 | 在 `lakefile.toml`（或 `lakefile.lean`）加 `require`，再跑 `lake update` |
| C/C++ | gip 索引：GitHub 星數前 100 的函式庫，對照 ConanCenter | ConanCenter 有：寫進 `conanfile.txt` 再跑 `conan install`；沒有：寫進 `cmake/gip-deps.cmake`（CMake FetchContent） |
| Rust | crates.io API | `cargo add` |
| npm | registry.npmjs.org API | `npm install` |
| Python | PyPI JSON API | `pip install`（有 `requirements.txt` 會一併寫入） |

網站：<https://gip.rucloud.cc/>（標準 wrangler 專案，同一份程式碼可以 `wrangler deploy` 到 Cloudflare，也可以 `rucloud deploy` 到自己的主機）。

```mermaid
flowchart LR
  CLI[gip CLI] -->|lean / cpp| Site[gip 網站 Worker]
  Web[瀏覽器] --> Site
  Site --> D1[(D1：Lean、C/C++ 索引)]
  Site -->|rust / npm / pip| Reg[crates.io / npm / PyPI]
  CLI -->|rust / npm / pip| Reg
  CLI -->|install| Tools[lake / conan / cargo / npm / pip]
  Script[scripts/build_index.py] -->|public/data/*.json| D1
```

## 目錄

```
src/worker.js            Worker：/api/search、/api/top、/api/pkg、/api/ecosystems
schema.sql               D1 結構（Worker 也會自己 CREATE TABLE IF NOT EXISTS）
public/                  網頁（index.html、app.js、style.css）
public/data/lean.json    Lean 索引（scripts/build_index.py 產生，commit 進 repo）
public/data/cpp.json     C/C++ 索引
data/extra.json          一定要收的 GitHub 套件（不管星數、Reservoir 有沒有收錄）
scripts/build_index.py   產生索引
cli/                     gip CLI（Rust）
test/api.test.mjs        網站 API 測試
```

## gip CLI

```bash
cargo install --git https://github.com/ccc-claude-opus/rucloud gip
# 或在 repo 裡：cargo install --path apps/gip/cli
```

```bash
gip search json                 # 搜全部語言
gip search math -e lean         # 只搜 Lean
gip info lean:mathlib           # 詳細資料與手動安裝的寫法
gip install mathlib             # 在 Lean 專案裡（看得到 lakefile）不用寫 lean:
gip install github:ccc-lean/leanai   # 不在索引裡的 GitHub 套件
gip install cpp:fmt cpp:stb     # fmt 走 conan，stb 走 FetchContent
gip install rust:serde npm:react pip:requests
gip remove leanai
gip list                        # 列出目前專案各 manifest 的依賴
```

- `<套件>` 可以寫 `語言:名稱`、只寫名稱（從目前目錄的 lakefile / conanfile / CMakeLists.txt / Cargo.toml / package.json / requirements.txt 判斷語言）、`github:owner/repo`，或 Lean 的 `lean:owner/name`（直接查 Reservoir）。
- `--no-sync`：只改 manifest，不執行 `lake update` / `conan install`。
- `GIP_REGISTRY`：gip 索引網站，預設 `https://gip.rucloud.cc`，本機開發可設成 `http://localhost:8787`。
- `GIP_PYTHON`：pip 用哪個 Python，預設 `python3`。

Lean 的寫法：Reservoir 有收錄的套件用 scope（lake 會自己解析版本），沒收錄的用 git 位址：

```toml
[[require]]
name = "mathlib"
scope = "leanprover-community"

[[require]]
name = "leanai"
git = "https://github.com/ccc-lean/leanai"
rev = "main"
```

C/C++ 用 FetchContent 時，gip 會在 `CMakeLists.txt` 的 `project(...)` 後面自動加上 `include(cmake/gip-deps.cmake)`。

## 網站 API

| 路徑 | 說明 |
|---|---|
| `GET /api/ecosystems` | 支援的語言 |
| `GET /api/search?q=&eco=all\|lean\|cpp\|rust\|npm\|pip&limit=20` | 搜尋，每個語言一組結果；PyPI 沒有搜尋 API，只查完全同名的套件 |
| `GET /api/top?eco=lean\|cpp` | gip 索引的全部套件（依星數） |
| `GET /api/pkg/<eco>/<name>` | 單一套件；回應帶 `gip`（安裝指令）、`manifest`、`snippet`（手動要加的內容） |

## 更新索引

```bash
cd apps/gip
python3 scripts/build_index.py        # 需要 gh 已登入；中間結果快取在 .cache/
```

- Lean：淺層 clone `leanprover/reservoir-index` 讀全部 metadata（含星數、版本），加上 GitHub 搜尋 `language:Lean` 中有 lakefile 但 Reservoir 沒收的，以及 `data/extra.json`，依星數取前 100（extra 一定收）。
- C/C++：GitHub 搜尋 `language:C` / `language:C++` 星數 ≥ 1500 的 repo，只留函式庫（ConanCenter 有同名 recipe，或 topics 標了 library / header-only），依星數取前 100；ConanCenter 的版本取 `recipes/<名稱>/config.yml` 裡最新的。名稱對不上的知名套件寫在腳本的 `ALIAS`。

重新產生後 commit、重新部署即可：JSON 裡的 `generated` 時間變了，Worker 下一次請求就會把 D1 的資料換掉。

## 本機開發與測試

```bash
cd apps/gip
rucloud dev . --d1-init DB=schema.sql     # http://localhost:8787（或 npx wrangler dev）
node --test test/*.test.mjs                       # API 測試（GIP_URL 預設 http://localhost:8787）
cd cli && cargo test                      # CLI 測試（假的索引網站，不連外網）
```

## 部署

```bash
deploy/upload-site.sh apps/gip            # → https://gip.rucloud.cc/
```

部署到 Cloudflare：`npx wrangler d1 create gip-db`，把 database_id 填進 `wrangler.jsonc`，再 `npx wrangler deploy`。
