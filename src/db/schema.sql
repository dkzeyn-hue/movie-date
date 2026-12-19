-- MOVIE DATE Database Schema Reference (compatible with SQLite & PostgreSQL)
-- Tables are created automatically on startup by src/db/sqlite.js or src/db/postgres.js.

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  password_hash TEXT,
  host_session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE', -- ACTIVE | DELETING
  media_type TEXT,                        -- NULL | youtube | upload
  media_id TEXT,
  media_title TEXT,
  media_position DOUBLE PRECISION NOT NULL DEFAULT 0,
  media_is_playing INTEGER NOT NULL DEFAULT 0,
  media_playback_rate DOUBLE PRECISION NOT NULL DEFAULT 1,
  media_updated_at BIGINT NOT NULL,
  state_version INTEGER NOT NULL DEFAULT 1,
  host_disconnected_at BIGINT,
  created_at BIGINT NOT NULL,
  last_activity_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rooms_code ON rooms(code);
CREATE INDEX IF NOT EXISTS idx_rooms_status_expires ON rooms(status, expires_at);

CREATE TABLE IF NOT EXISTS room_members (
  room_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  role TEXT NOT NULL DEFAULT 'guest', -- host | guest
  is_online INTEGER NOT NULL DEFAULT 0,
  joined_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  PRIMARY KEY (room_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_room_members_room ON room_members(room_id);

CREATE TABLE IF NOT EXISTS media_uploads (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  object_key TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL,
  uploaded_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'READY', -- READY | DELETING
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_uploads_room ON media_uploads(room_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  session_id TEXT,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  type TEXT NOT NULL DEFAULT 'user', -- user | system
  content TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_room_time ON chat_messages(room_id, created_at);

CREATE TABLE IF NOT EXISTS deletion_jobs (
  id TEXT PRIMARY KEY,
  room_id TEXT UNIQUE NOT NULL,
  object_keys_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | RETRYING | FAILED
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at BIGINT NOT NULL,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deletion_jobs_due ON deletion_jobs(status, next_retry_at);

CREATE TABLE IF NOT EXISTS video_queue (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  media_type TEXT NOT NULL, -- youtube | upload
  media_id TEXT NOT NULL,
  title TEXT NOT NULL,
  added_by TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_video_queue_room ON video_queue(room_id, created_at);
