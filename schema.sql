-- Muse 邀请码共享池 D1 建表语句
-- 在 Cloudflare 控制台 D1 数据库的 Console 里整段粘贴执行一次即可。
CREATE TABLE IF NOT EXISTS codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  success_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  claim_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_claimed_at INTEGER,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS claims (
  token_hash TEXT PRIMARY KEY,
  code_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  feedback TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  code_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_available ON codes (disabled, fail_count);
CREATE INDEX IF NOT EXISTS idx_events_type_time ON events (type, created_at DESC);
