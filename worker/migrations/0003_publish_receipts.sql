-- Apply once with the D1 migration runner before deploying the matching Worker.
ALTER TABLE post_jobs ADD COLUMN publish_write_ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (publish_write_ambiguous IN (0, 1));
ALTER TABLE post_jobs ADD COLUMN published_at TEXT;
ALTER TABLE post_jobs ADD COLUMN content_fingerprint TEXT NOT NULL DEFAULT '';
ALTER TABLE comment_jobs ADD COLUMN comment_write_ambiguous INTEGER NOT NULL DEFAULT 0 CHECK (comment_write_ambiguous IN (0, 1));

-- Old workers did not persist enough evidence to prove these attempts were unsent.
UPDATE post_jobs SET publish_write_ambiguous = 1
WHERE meta_post_id = '' AND (status IN ('publishing', 'reconciling') OR attempt_count > 0);
-- Legacy completion/update times include comment and cleanup work, not publication.
-- Leave published_at NULL until a provider publication timestamp is observed.
UPDATE comment_jobs SET comment_write_ambiguous = 1
WHERE published_comment_id = '' AND (status = 'commenting' OR attempt_count > 0);
