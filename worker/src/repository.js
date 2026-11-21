const ACTIVE_STATUSES = ['waiting-for-publication', 'reconciling', 'retrying'];

export function publicJob(job = {}) {
  return {
    commentJobId: job.comment_job_id,
    queueItemId: job.queue_item_id,
    pageId: job.page_id,
    status: job.status,
    scheduledPostId: job.scheduled_post_id || '',
    scheduledObjectId: job.scheduled_object_id || '',
    publishedPostId: job.published_post_id || '',
    publishedCommentId: job.published_comment_id || '',
    attemptCount: Number(job.attempt_count) || 0,
    nextAttemptAt: job.next_attempt_at || '',
    lastError: job.last_error || '',
    createdAt: job.created_at || '',
    registeredAt: job.created_at || '',
    updatedAt: job.updated_at || ''
  };
}

export class D1Repository {
  constructor(database, now = () => new Date().toISOString()) {
    this.database = database;
    this.now = now;
  }

  async connectionAuthorized(connectionId, secretHash) {
    return this.database.prepare(
      'SELECT id FROM connections WHERE id = ?1 AND device_secret_hash = ?2 AND revoked_at IS NULL'
    ).bind(connectionId, secretHash).first();
  }

  async createConnection({ id, secretHash }) {
    const now = this.now();
    await this.database.prepare(
      `INSERT INTO connections (id, device_secret_hash, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?3)
       ON CONFLICT(id) DO UPDATE SET device_secret_hash = excluded.device_secret_hash, revoked_at = NULL, updated_at = excluded.updated_at`
    ).bind(id, secretHash, now).run();
  }

  async upsertPage({ connectionId, pageId, pageName, ciphertext, iv }) {
    const now = this.now();
    await this.database.prepare(
      `INSERT INTO page_connections (connection_id, page_id, page_name, token_ciphertext, token_iv, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
       ON CONFLICT(connection_id, page_id) DO UPDATE SET page_name = excluded.page_name,
         token_ciphertext = excluded.token_ciphertext, token_iv = excluded.token_iv, updated_at = excluded.updated_at`
    ).bind(connectionId, pageId, pageName, ciphertext, iv, now).run();
  }

  getPageToken(connectionId, pageId) {
    return this.database.prepare(
      'SELECT token_ciphertext, token_iv FROM page_connections WHERE connection_id = ?1 AND page_id = ?2'
    ).bind(connectionId, pageId).first();
  }

  async pageBelongsToConnection(connectionId, pageId) {
    return this.database.prepare(
      'SELECT page_id FROM page_connections WHERE connection_id = ?1 AND page_id = ?2'
    ).bind(connectionId, pageId).first();
  }

  async retainPages(connectionId, pageIds = []) {
    const ids = [...new Set(pageIds.map((value) => String(value || '').trim()).filter(Boolean))];
    if (!ids.length) throw new Error('At least one hosted Page must remain selected.');
    const placeholders = ids.map((_value, index) => `?${index + 2}`).join(', ');
    const now = this.now();
    await this.database.batch([
      this.database.prepare(
        `UPDATE comment_jobs SET status = 'cancelled', comment_text = '', post_message = '', updated_at = ?1
         WHERE connection_id = ?2 AND page_id NOT IN (${ids.map((_value, index) => `?${index + 3}`).join(', ')})
         AND status != 'completed'`
      ).bind(now, connectionId, ...ids),
      this.database.prepare(
        `DELETE FROM page_connections WHERE connection_id = ?1 AND page_id NOT IN (${placeholders})`
      ).bind(connectionId, ...ids)
    ]);
  }

  async upsertJob(connectionId, job = {}) {
    const now = this.now();
    const scheduledPublishTime = Number(job.scheduledPublishTime) || 0;
    const scheduledAtMs = scheduledPublishTime * 1000;
    const nextAttemptAt = Number.isFinite(scheduledAtMs) && scheduledAtMs > Date.parse(now)
      ? new Date(scheduledAtMs).toISOString()
      : now;
    await this.database.prepare(
      `INSERT INTO comment_jobs (
        comment_job_id, connection_id, queue_item_id, page_id, status, scheduled_publish_time,
        scheduled_object_id, scheduled_post_id, post_message, comment_text, content_type,
        attempt_count, next_attempt_at, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, 'waiting-for-publication', ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11, ?12, ?12)
      ON CONFLICT(comment_job_id) DO UPDATE SET
        scheduled_publish_time = excluded.scheduled_publish_time,
        scheduled_object_id = excluded.scheduled_object_id,
        scheduled_post_id = excluded.scheduled_post_id,
        post_message = excluded.post_message,
        comment_text = excluded.comment_text,
        content_type = excluded.content_type,
        updated_at = excluded.updated_at
      WHERE comment_jobs.connection_id = excluded.connection_id AND comment_jobs.status != 'completed'
        AND comment_jobs.published_comment_id = '' AND comment_jobs.comment_write_ambiguous = 0`
    ).bind(
      job.commentJobId,
      connectionId,
      job.queueItemId || '',
      job.pageId,
      scheduledPublishTime,
      job.scheduledObjectId || '',
      job.scheduledPostId || job.publishedPostId || '',
      job.postMessage || '',
      job.commentText || job.firstComment || '',
      job.contentType || 'text',
      nextAttemptAt,
      now
    ).run();
    return this.getJob(connectionId, job.commentJobId);
  }

  getJob(connectionId, commentJobId) {
    return this.database.prepare(
      'SELECT * FROM comment_jobs WHERE connection_id = ?1 AND comment_job_id = ?2'
    ).bind(connectionId, commentJobId).first();
  }

  async recordWebhook(fingerprint) {
    const result = await this.database.prepare(
      'INSERT OR IGNORE INTO webhook_receipts (fingerprint, received_at) VALUES (?1, ?2)'
    ).bind(fingerprint, this.now()).run();
    return Number(result.meta?.changes || 0) > 0;
  }

  async markWebhookPublication(pageId, postId) {
    const now = this.now();
    await this.database.prepare(
      `UPDATE comment_jobs SET published_post_id = CASE
         WHEN scheduled_post_id = ?2 THEN ?2 ELSE published_post_id END,
         next_attempt_at = ?3, updated_at = ?3
       WHERE page_id = ?1 AND status IN ('waiting-for-publication', 'reconciling', 'retrying')`
    ).bind(pageId, postId, now).run();
  }

  async leaseDueJobs(limit = 20, leaseSeconds = 90) {
    const now = this.now();
    const rows = await this.database.prepare(
      `SELECT * FROM comment_jobs WHERE status IN ('waiting-for-publication', 'reconciling', 'retrying', 'commenting')
       AND (next_attempt_at IS NULL OR next_attempt_at <= ?1)
       AND (lease_until IS NULL OR lease_until <= ?1)
       ORDER BY scheduled_publish_time ASC LIMIT ?2`
    ).bind(now, limit).all();
    const leased = [];
    const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
    for (const job of rows.results || []) {
      const result = await this.database.prepare(
        `UPDATE comment_jobs SET lease_until = ?1, status = 'reconciling', updated_at = ?2
         WHERE comment_job_id = ?3
         AND status IN ('waiting-for-publication', 'reconciling', 'retrying', 'commenting')
         AND (lease_until IS NULL OR lease_until <= ?2)`
      ).bind(leaseUntil, now, job.comment_job_id).run();
      if (Number(result.meta?.changes || 0) > 0) leased.push({ ...job, status: 'reconciling' });
    }
    return leased;
  }

  async markPublished(job, postId) {
    await this.database.prepare(
      `UPDATE comment_jobs SET published_post_id = ?1, status = 'commenting', updated_at = ?2
       WHERE comment_job_id = ?3 AND status IN ('waiting-for-publication', 'reconciling', 'retrying', 'commenting')`
    ).bind(postId, this.now(), job.comment_job_id).run();
  }

  async complete(job, postId, commentId) {
    const now = this.now();
    await this.database.prepare(
      `UPDATE comment_jobs SET status = 'completed', published_post_id = ?1, published_comment_id = ?2,
       comment_text = '', last_error = '', lease_until = NULL, completed_at = ?3, updated_at = ?3
       WHERE comment_job_id = ?4 AND status NOT IN ('completed', 'cancelled')`
    ).bind(postId, commentId, now, job.comment_job_id).run();
    return { status: 'completed', postId, commentId };
  }

  async claimCommentWrite(job) {
    const result = await this.database.prepare(
      `UPDATE comment_jobs SET comment_write_ambiguous = 1, updated_at = ?1
       WHERE comment_job_id = ?2 AND connection_id = ?3 AND status = 'commenting'
         AND comment_write_ambiguous = 0 AND published_comment_id = ''`
    ).bind(this.now(), job.comment_job_id, job.connection_id).run();
    return Number(result.meta?.changes) === 1;
  }

  async recordCommentReceipt(job, commentId) {
    await this.database.prepare(
      `UPDATE comment_jobs SET published_comment_id = ?1, updated_at = ?2
       WHERE comment_job_id = ?3 AND connection_id = ?4
         AND (published_comment_id = '' OR published_comment_id = ?1)`
    ).bind(commentId, this.now(), job.comment_job_id, job.connection_id).run();
  }

  async rejectCommentWrite(job) {
    await this.database.prepare(
      `UPDATE comment_jobs SET comment_write_ambiguous = 0, updated_at = ?1
       WHERE comment_job_id = ?2 AND connection_id = ?3 AND published_comment_id = ''`
    ).bind(this.now(), job.comment_job_id, job.connection_id).run();
  }

  async retry(job, message, retryAt) {
    await this.database.prepare(
      `UPDATE comment_jobs SET status = 'retrying', attempt_count = attempt_count + 1,
       next_attempt_at = ?1, last_error = ?2, lease_until = NULL, updated_at = ?3
       WHERE comment_job_id = ?4 AND status NOT IN ('completed', 'cancelled')`
    ).bind(retryAt, String(message || '').slice(0, 500), this.now(), job.comment_job_id).run();
    return { status: 'retrying', retryAt };
  }

  async fail(job, status, message) {
    await this.database.prepare(
      `UPDATE comment_jobs SET status = ?1, attempt_count = attempt_count + 1,
       last_error = ?2, lease_until = NULL, updated_at = ?3 WHERE comment_job_id = ?4 AND status NOT IN ('completed', 'cancelled')`
    ).bind(status, String(message || '').slice(0, 500), this.now(), job.comment_job_id).run();
    return { status };
  }

  async cleanup() {
    const now = Date.now();
    const receiptCutoff = new Date(now - 7 * 24 * 60 * 60_000).toISOString();
    const jobCutoff = new Date(now - 30 * 24 * 60 * 60_000).toISOString();
    await this.database.batch([
      this.database.prepare('DELETE FROM webhook_receipts WHERE received_at < ?1').bind(receiptCutoff),
      this.database.prepare(
        "UPDATE comment_jobs SET comment_text = '', post_message = '' WHERE status IN ('completed', 'failed-needs-attention', 'reconnect-required', 'cancelled') AND updated_at < ?1 AND (comment_text != '' OR post_message != '') AND (comment_write_ambiguous = 0 OR published_comment_id != '')"
      ).bind(receiptCutoff),
      this.database.prepare(
        "DELETE FROM comment_jobs WHERE status IN ('completed', 'failed-needs-attention', 'reconnect-required', 'cancelled') AND updated_at < ?1 AND published_comment_id = '' AND comment_write_ambiguous = 0"
      ).bind(jobCutoff)
    ]);
  }
}

export { ACTIVE_STATUSES };
