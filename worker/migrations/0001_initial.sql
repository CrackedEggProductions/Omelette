PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY,
  device_secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS page_connections (
  connection_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  page_name TEXT NOT NULL DEFAULT '',
  token_ciphertext TEXT NOT NULL,
  token_iv TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (connection_id, page_id),
  FOREIGN KEY (connection_id) REFERENCES connections(id)
);

CREATE TABLE IF NOT EXISTS comment_jobs (
  comment_job_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  queue_item_id TEXT NOT NULL DEFAULT '',
  page_id TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_publish_time INTEGER NOT NULL DEFAULT 0,
  scheduled_object_id TEXT NOT NULL DEFAULT '',
  scheduled_post_id TEXT NOT NULL DEFAULT '',
  published_post_id TEXT NOT NULL DEFAULT '',
  published_comment_id TEXT NOT NULL DEFAULT '',
  post_message TEXT NOT NULL DEFAULT '',
  comment_text TEXT NOT NULL DEFAULT '',
  content_type TEXT NOT NULL DEFAULT 'text',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  lease_until TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (connection_id) REFERENCES connections(id)
);

CREATE INDEX IF NOT EXISTS comment_jobs_due
  ON comment_jobs(status, next_attempt_at, lease_until, scheduled_publish_time);
CREATE INDEX IF NOT EXISTS comment_jobs_page
  ON comment_jobs(page_id, scheduled_post_id, scheduled_object_id);

CREATE TABLE IF NOT EXISTS webhook_receipts (
  fingerprint TEXT PRIMARY KEY,
  received_at TEXT NOT NULL
);
