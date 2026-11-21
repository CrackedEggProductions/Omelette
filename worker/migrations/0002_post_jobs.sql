PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS post_jobs (
  connection_id TEXT NOT NULL,
  post_job_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL CHECK (schedule_revision > 0),
  queue_item_id TEXT NOT NULL DEFAULT '',
  slot_id TEXT NOT NULL,
  schedule_lane_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  category_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'receiving',
  content_type TEXT NOT NULL CHECK (content_type IN ('text', 'image', 'multi-image')),
  media_count INTEGER NOT NULL DEFAULT 0 CHECK (media_count >= 0),
  scheduled_at_utc TEXT NOT NULL,
  timezone TEXT NOT NULL,
  local_date TEXT NOT NULL,
  local_time TEXT NOT NULL,
  recurrence_weekdays TEXT NOT NULL DEFAULT '[]',
  workflow_instance_id TEXT NOT NULL DEFAULT '',
  media_verified INTEGER NOT NULL DEFAULT 0 CHECK (media_verified IN (0, 1)),
  caption_ciphertext TEXT NOT NULL DEFAULT '',
  caption_iv TEXT NOT NULL DEFAULT '',
  comment_ciphertext TEXT NOT NULL DEFAULT '',
  comment_iv TEXT NOT NULL DEFAULT '',
  meta_object_id TEXT NOT NULL DEFAULT '',
  meta_post_id TEXT NOT NULL DEFAULT '',
  meta_comment_id TEXT NOT NULL DEFAULT '',
  comment_write_ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (comment_write_ambiguous IN (0, 1)),
  cascade_count INTEGER NOT NULL DEFAULT 0 CHECK (cascade_count >= 0),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  retry_window_started_at TEXT,
  lease_owner TEXT NOT NULL DEFAULT '',
  lease_until TEXT,
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  armed_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  PRIMARY KEY (connection_id, post_job_id, schedule_revision),
  FOREIGN KEY (connection_id) REFERENCES connections(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS post_jobs_workflow_instance
  ON post_jobs(workflow_instance_id)
  WHERE workflow_instance_id != '';
CREATE INDEX IF NOT EXISTS post_jobs_due
  ON post_jobs(status, next_attempt_at, lease_until, scheduled_at_utc);
CREATE INDEX IF NOT EXISTS post_jobs_lane
  ON post_jobs(connection_id, page_id, schedule_lane_id, scheduled_at_utc);

CREATE TABLE IF NOT EXISTS post_media (
  connection_id TEXT NOT NULL,
  post_job_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  media_index INTEGER NOT NULL CHECK (media_index >= 0),
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  mime_type TEXT NOT NULL,
  meta_object_id TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT,
  verified_at TEXT,
  deleted_at TEXT,
  PRIMARY KEY (connection_id, post_job_id, schedule_revision, media_index),
  UNIQUE (r2_key),
  FOREIGN KEY (connection_id, post_job_id, schedule_revision)
    REFERENCES post_jobs(connection_id, post_job_id, schedule_revision)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS post_job_events (
  event_id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  post_job_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL,
  correlation_id TEXT NOT NULL DEFAULT '',
  error_class TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (connection_id, post_job_id, schedule_revision)
    REFERENCES post_jobs(connection_id, post_job_id, schedule_revision)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS post_job_events_job
  ON post_job_events(connection_id, post_job_id, schedule_revision, created_at);

CREATE TABLE IF NOT EXISTS post_comment_jobs (
  connection_id TEXT NOT NULL,
  post_job_id TEXT NOT NULL,
  schedule_revision INTEGER NOT NULL,
  comment_job_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (connection_id, post_job_id, schedule_revision),
  FOREIGN KEY (connection_id, post_job_id, schedule_revision)
    REFERENCES post_jobs(connection_id, post_job_id, schedule_revision)
    ON DELETE CASCADE,
  FOREIGN KEY (comment_job_id) REFERENCES comment_jobs(comment_job_id)
    ON DELETE CASCADE
);
