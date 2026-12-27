-- friendbook 的資料庫結構。線上部署時執行：
--   npx wrangler d1 execute friendbook-db --remote --file=schema.sql
-- 本機開發：
--   npx wrangler d1 execute friendbook-db --local --file=schema.sql

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE,             -- @handle，顯示與個人頁網址用
  pass_hash TEXT NOT NULL,               -- PBKDF2-SHA256 的十六進位雜湊
  pass_salt TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,                    -- 短筆記本文（Threads 風格），內含 #標籤
  image TEXT NOT NULL DEFAULT '',        -- R2 圖片網址 /img/{key}，沒圖就是空字串
  deleted INTEGER NOT NULL DEFAULT 0,    -- 軟刪除
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id);

CREATE TABLE IF NOT EXISTS likes (
  post_id INTEGER NOT NULL REFERENCES posts(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id INTEGER NOT NULL REFERENCES posts(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id);

CREATE TABLE IF NOT EXISTS follows (
  follower_id INTEGER NOT NULL REFERENCES users(id),
  followee_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (follower_id, followee_id)
);

-- 戀愛交友（2026-12-27）：profile 欄位、AI 帳號、私訊
-- 線上舊資料庫由 worker 的 ensureSchema 自動補欄位與種子 AI 帳號，這裡是完整結構供新部署用。
-- users 追加欄位：display_name, age, gender, city, job, interests, avatar, is_ai, persona（persona 不公開）
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id INTEGER NOT NULL REFERENCES users(id),
  to_id INTEGER NOT NULL REFERENCES users(id),
  text TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_pair ON messages(from_id, to_id, id);
