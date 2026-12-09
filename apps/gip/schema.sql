-- gip 的 D1 結構：Lean 與 C/C++ 的套件索引（Rust / npm / pip 直接查官方 registry，不存）
-- 資料來自 public/data/{lean,cpp}.json，由 Worker 在第一次請求時灌入（版本不同就重灌）
CREATE TABLE IF NOT EXISTS packages (
  eco         TEXT NOT NULL,              -- lean | cpp
  name        TEXT NOT NULL,              -- gip 用的名稱（lean：lake 套件名；cpp：conan recipe 或 repo 名）
  repo        TEXT NOT NULL,              -- GitHub owner/repo
  description TEXT NOT NULL DEFAULT '',
  stars       INTEGER NOT NULL DEFAULT 0,
  topics      TEXT NOT NULL DEFAULT '',   -- 空白分隔，搜尋用
  data        TEXT NOT NULL,              -- 完整記錄（JSON）
  PRIMARY KEY (eco, name)
);
CREATE INDEX IF NOT EXISTS packages_stars ON packages (eco, stars DESC);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
