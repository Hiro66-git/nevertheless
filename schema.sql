-- nevertheless schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  identity TEXT NOT NULL,
  identity_type TEXT NOT NULL, -- 'email' | 'phone'
  ecdh_pub TEXT,               -- base64 raw P-256 public key
  ecdh_priv_wrapped TEXT,      -- base64 JSON {i,c}: private key encrypted with recovery-key KEK
  agreed_rules INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS otp_codes (
  identity TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_registrations (
  token TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  identity_type TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  member_a TEXT NOT NULL,      -- user id, always the lexicographically smaller one
  member_b TEXT NOT NULL,
  master_wrapped TEXT,         -- DEK wrapped to the admin master public key (base64 JSON)
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_keys (
  conv_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  wrapped TEXT NOT NULL,       -- DEK wrapped to that user's ECDH public key (base64 JSON)
  PRIMARY KEY (conv_id, user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,       -- 'community' or a conversation id
  sender_id TEXT NOT NULL,
  body TEXT,                   -- community: plaintext | dm: encrypted payload
  media_id TEXT,
  caption TEXT,                -- community: plaintext | dm: encrypted payload
  created_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_id ON messages (channel, id);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  reporter_id TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  handled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  kind TEXT NOT NULL,          -- 'image' | 'video' | 'gif' | 'file'
  encrypted INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
