import { canTransitionPostJob, isPostJobSafeToClose } from './post-job.js';
import { nextRecurrence } from './post-recurrence.js';

export async function requireReceiptSchema(database) {
  try {
    await database.prepare('SELECT publish_write_ambiguous, published_at, content_fingerprint FROM post_jobs LIMIT 0').all();
    await database.prepare('SELECT comment_write_ambiguous FROM comment_jobs LIMIT 0').all();
  } catch {
    throw Object.assign(new Error('Apply hosted migration 0003_publish_receipts.sql before running this Worker.'),
      { code: 'OMELETTE_SCHEMA_REQUIRED', statusCode: 503 });
  }
}

function requiredText(value, name) {
  const normalized = String(value || '').trim();
  if (!normalized) throw new Error(`${name} is required.`);
  return normalized;
}

function positiveRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) throw new Error('scheduleRevision must be a positive integer.');
  return revision;
}

function conflict(message) {
  const error = new Error(message);
  error.code = 'OMELETTE_POST_JOB_CONFLICT';
  error.statusCode = 409;
  return error;
}

function normalizeRevision(input = {}) {
  return {
    postJobId: requiredText(input.postJobId, 'postJobId'),
    scheduleRevision: positiveRevision(input.scheduleRevision),
    queueItemId: String(input.queueItemId || '').trim(),
    slotId: requiredText(input.slotId, 'slotId'),
    scheduleLaneId: requiredText(input.scheduleLaneId, 'scheduleLaneId'),
    pageId: requiredText(input.pageId, 'pageId'),
    categoryId: String(input.categoryId || '').trim(),
    contentType: requiredText(input.contentType, 'contentType'),
    mediaCount: Math.max(0, Number(input.mediaCount) || 0),
    scheduledAtUtc: requiredText(input.scheduledAtUtc, 'scheduledAtUtc'),
    timezone: requiredText(input.timezone, 'timezone'),
    localDate: requiredText(input.localDate, 'localDate'),
    localTime: requiredText(input.localTime, 'localTime'),
    recurrenceWeekdays: JSON.stringify(Array.isArray(input.recurrenceWeekdays) ? input.recurrenceWeekdays : []),
    captionCiphertext: String(input.captionCiphertext || ''),
    captionIv: String(input.captionIv || ''),
    commentCiphertext: String(input.commentCiphertext || ''),
    commentIv: String(input.commentIv || ''),
    contentFingerprint: String(input.contentFingerprint || '')
  };
}

const IMMUTABLE_COLUMNS = [
  ['queue_item_id', 'queueItemId'],
  ['slot_id', 'slotId'],
  ['schedule_lane_id', 'scheduleLaneId'],
  ['page_id', 'pageId'],
  ['category_id', 'categoryId'],
  ['content_type', 'contentType'],
  ['media_count', 'mediaCount'],
  ['scheduled_at_utc', 'scheduledAtUtc'],
  ['timezone', 'timezone'],
  ['local_date', 'localDate'],
  ['local_time', 'localTime'],
  ['recurrence_weekdays', 'recurrenceWeekdays'],
  ['caption_ciphertext', 'captionCiphertext'],
  ['caption_iv', 'captionIv'],
  ['comment_ciphertext', 'commentCiphertext'],
  ['comment_iv', 'commentIv']
];

export function revisionIdentity(input, caption = '', firstComment = '') {
  const revision = normalizeRevision(input);
  const fields = IMMUTABLE_COLUMNS.filter(([column]) => !/ciphertext|_iv$/.test(column));
  return JSON.stringify(['omelette-post-revision-v1', revision.postJobId, revision.scheduleRevision,
    ...fields.map(([, key]) => revision[key]), String(caption || ''), String(firstComment || '')]);
}

export function storedRevisionInput(job) {
  return { postJobId: job.post_job_id, scheduleRevision: job.schedule_revision,
    ...Object.fromEntries(IMMUTABLE_COLUMNS.map(([column, key]) =>
      [key, key === 'recurrenceWeekdays' ? JSON.parse(job[column]) : job[column]])) };
}

export function publicPostJob(job = {}) {
  const mediaVerified = Number(job.media_verified) === 1;
  const workflowInstanceId = String(job.workflow_instance_id || '');
  return {
    postJobId: String(job.post_job_id || ''),
    scheduleRevision: Number(job.schedule_revision) || 0,
    queueItemId: String(job.queue_item_id || ''),
    slotId: String(job.slot_id || ''),
    scheduleLaneId: String(job.schedule_lane_id || ''),
    pageId: String(job.page_id || ''),
    categoryId: String(job.category_id || ''),
    status: String(job.status || ''),
    contentType: String(job.content_type || ''),
    mediaCount: Number(job.media_count) || 0,
    mediaVerified,
    scheduledAtUtc: String(job.scheduled_at_utc || ''),
    timezone: String(job.timezone || ''),
    localDate: String(job.local_date || ''),
    localTime: String(job.local_time || ''),
    workflowInstanceId,
    safeToClose: isPostJobSafeToClose({ status: job.status, mediaVerified, workflowInstanceId }),
    metaPostId: String(job.meta_post_id || ''),
    publishedAt: String(job.published_at || ''),
    publishWriteAmbiguous: Number(job.publish_write_ambiguous) === 1,
    metaCommentId: String(job.meta_comment_id || ''),
    armedAt: String(job.armed_at || ''),
    nextAttemptAt: String(job.next_attempt_at || ''),
    lastError: String(job.last_error || ''),
    updatedAt: String(job.updated_at || '')
  };
}

export class PostRepository {
  constructor(database, now = () => new Date().toISOString()) {
    this.database = database;
    this.now = now;
  }

  async getRevision(connectionId, postJobId, scheduleRevision) {
    return this.database.prepare(
      'SELECT * FROM post_jobs WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3'
    ).bind(connectionId, postJobId, scheduleRevision).first();
  }

  async listArmedWorkflowRepairs(limit = 20) {
    const result = await this.database.prepare(
      `SELECT connection_id, post_job_id, schedule_revision, workflow_instance_id
       FROM post_jobs WHERE status = 'armed' AND workflow_instance_id != ''
       ORDER BY armed_at ASC LIMIT ?1`
    ).bind(Math.max(1, Number(limit) || 20)).all();
    return result.results || [];
  }

  async createRevision(connectionId, input = {}) {
    connectionId = requiredText(connectionId, 'connectionId');
    const revision = normalizeRevision(input);
    const existing = await this.getRevision(connectionId, revision.postJobId, revision.scheduleRevision);
    if (existing) {
      if (revision.contentFingerprint && existing.content_fingerprint
        ? existing.content_fingerprint !== revision.contentFingerprint
        : IMMUTABLE_COLUMNS.some(([column, key]) => String(existing[column]) !== String(revision[key]))) {
        throw conflict('Post-job revision conflicts with the already stored revision.');
      }
      return existing;
    }
    const now = this.now();
    await this.database.prepare(
      `INSERT INTO post_jobs (
        connection_id, post_job_id, schedule_revision, queue_item_id, slot_id, schedule_lane_id,
        page_id, category_id, status, content_type, media_count, scheduled_at_utc, timezone,
        local_date, local_time, recurrence_weekdays, caption_ciphertext, caption_iv,
        comment_ciphertext, comment_iv, created_at, updated_at, content_fingerprint
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'receiving', ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?20, ?21)
      ON CONFLICT(connection_id, post_job_id, schedule_revision) DO NOTHING`
    ).bind(
      connectionId, revision.postJobId, revision.scheduleRevision, revision.queueItemId, revision.slotId,
      revision.scheduleLaneId, revision.pageId, revision.categoryId, revision.contentType,
      revision.mediaCount, revision.scheduledAtUtc, revision.timezone, revision.localDate,
      revision.localTime, revision.recurrenceWeekdays, revision.captionCiphertext, revision.captionIv,
      revision.commentCiphertext, revision.commentIv, now, revision.contentFingerprint
    ).run();
    // Re-read and compare the winning insert, including concurrent requests.
    return this.createRevision(connectionId, input);
  }

  async backfillFingerprint(connectionId, job, fingerprint) {
    await this.database.prepare(
      `UPDATE post_jobs SET content_fingerprint = ?1
       WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4
         AND content_fingerprint = '' AND caption_ciphertext = ?5 AND comment_ciphertext = ?6`
    ).bind(fingerprint, connectionId, job.post_job_id, job.schedule_revision,
      job.caption_ciphertext, job.comment_ciphertext).run();
  }

  async upsertMedia(connectionId, postJobId, scheduleRevision, media = {}) {
    const mediaIndex = Number(media.mediaIndex);
    if (!Number.isInteger(mediaIndex) || mediaIndex < 0) throw new Error('mediaIndex must be a non-negative integer.');
    const existing = await this.database.prepare(
      `SELECT * FROM post_media
       WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3 AND media_index = ?4`
    ).bind(connectionId, postJobId, scheduleRevision, mediaIndex).first();
    const normalized = {
      r2Key: requiredText(media.r2Key, 'r2Key'),
      sha256: requiredText(media.sha256, 'sha256'),
      byteSize: Number(media.byteSize),
      mimeType: requiredText(media.mimeType, 'mimeType'),
      uploadedAt: String(media.uploadedAt || ''),
      verifiedAt: String(media.verifiedAt || '')
    };
    if (!Number.isInteger(normalized.byteSize) || normalized.byteSize < 0) throw new Error('byteSize must be a non-negative integer.');
    if (existing) {
      const same = existing.r2_key === normalized.r2Key &&
        existing.sha256 === normalized.sha256 &&
        Number(existing.byte_size) === normalized.byteSize &&
        existing.mime_type === normalized.mimeType;
      if (!same) throw conflict('Post media conflicts with the already stored media manifest.');
      if (normalized.verifiedAt && !existing.verified_at) {
        await this.database.prepare(
          `UPDATE post_media SET uploaded_at = ?1, verified_at = ?2
           WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5 AND media_index = ?6`
        ).bind(normalized.uploadedAt || normalized.verifiedAt, normalized.verifiedAt,
          connectionId, postJobId, scheduleRevision, mediaIndex).run();
        return { ...existing, uploaded_at: normalized.uploadedAt || normalized.verifiedAt, verified_at: normalized.verifiedAt };
      }
      return existing;
    }
    await this.database.prepare(
      `INSERT INTO post_media (
        connection_id, post_job_id, schedule_revision, media_index, r2_key, sha256,
        byte_size, mime_type, uploaded_at, verified_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(connection_id, post_job_id, schedule_revision, media_index) DO NOTHING`
    ).bind(
      connectionId, postJobId, scheduleRevision, mediaIndex, normalized.r2Key, normalized.sha256,
      normalized.byteSize, normalized.mimeType, normalized.uploadedAt || null, normalized.verifiedAt || null
    ).run();
    return this.upsertMedia(connectionId, postJobId, scheduleRevision, media);
  }

  async reserveMedia(connectionId, postJobId, scheduleRevision, media) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current || Number(media.mediaIndex) >= Number(current.media_count)) throw conflict('Media index is outside the revision manifest.');
    if (current.status !== 'receiving') {
      const existing = (await this.listMedia(connectionId, postJobId, scheduleRevision))
        .find((entry) => Number(entry.media_index) === Number(media.mediaIndex));
      if (!existing || !existing.verified_at) throw conflict('This revision no longer accepts media uploads.');
    }
    return this.upsertMedia(connectionId, postJobId, scheduleRevision, media);
  }

  async listMedia(connectionId, postJobId, scheduleRevision) {
    const result = await this.database.prepare(
      `SELECT * FROM post_media
       WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3
       ORDER BY media_index ASC`
    ).bind(connectionId, postJobId, scheduleRevision).all();
    return result.results || [];
  }

  async setMediaObjectId(connectionId, postJobId, scheduleRevision, mediaIndex, objectId) {
    objectId = requiredText(objectId, 'objectId');
    const current = await this.database.prepare(
      `SELECT meta_object_id FROM post_media
       WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3 AND media_index = ?4`
    ).bind(connectionId, postJobId, scheduleRevision, mediaIndex).first();
    if (!current) throw new Error('Post media was not found.');
    if (current.meta_object_id && current.meta_object_id !== objectId) {
      throw conflict('Post media already has a different Meta object ID.');
    }
    await this.database.prepare(
      `UPDATE post_media SET meta_object_id = ?1
       WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4 AND media_index = ?5`
    ).bind(objectId, connectionId, postJobId, scheduleRevision, mediaIndex).run();
    return this.database.prepare(
      `SELECT * FROM post_media
       WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3 AND media_index = ?4`
    ).bind(connectionId, postJobId, scheduleRevision, mediaIndex).first();
  }

  async transition(connectionId, postJobId, scheduleRevision, nextStatus, options = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (!canTransitionPostJob(current.status, nextStatus)) {
      throw conflict(`Illegal post-job transition: ${current.status} -> ${nextStatus}.`);
    }
    const eventId = requiredText(options.eventId, 'eventId');
    const now = this.now();
    const transitioned = await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = ?1, updated_at = ?2
         WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5 AND status = ?6`
      ).bind(nextStatus, now, connectionId, postJobId, scheduleRevision, current.status),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
          correlation_id, error_class, created_at
        ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE changes() = 1`
      ).bind(
        eventId, connectionId, postJobId, scheduleRevision, current.status, nextStatus,
        String(options.correlationId || ''), String(options.errorClass || ''), now
      )
    ]);
    if (Number(transitioned[0].meta?.changes) !== 1) throw conflict('Post-job revision changed during transition.');
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async armRevision(connectionId, postJobId, scheduleRevision, workflowInstanceId) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    workflowInstanceId = requiredText(workflowInstanceId, 'workflowInstanceId');
    if (current.workflow_instance_id) {
      if (current.workflow_instance_id === workflowInstanceId) return current;
      throw conflict('Post-job revision already belongs to a different Workflow instance.');
    }
    if (current.status !== 'ready') throw conflict('Post-job revision must be ready before it can be armed.');
    const counts = await this.database.prepare(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN verified_at IS NOT NULL AND verified_at != '' THEN 1 ELSE 0 END), 0) AS verified
       FROM post_media WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision = ?3`
    ).bind(connectionId, postJobId, scheduleRevision).first();
    if (Number(counts?.total) !== Number(current.media_count) || Number(counts?.verified) !== Number(current.media_count)) {
      throw conflict('Post-job revision does not have every required verified media object.');
    }
    const olderResult = await this.database.prepare(
      `SELECT * FROM post_jobs
       WHERE connection_id = ?1 AND post_job_id = ?2 AND schedule_revision < ?3
         AND status NOT IN ('cancelled', 'superseded')
       ORDER BY schedule_revision ASC`
    ).bind(connectionId, postJobId, scheduleRevision).all();
    const older = olderResult.results || [];
    if (older.some((revision) => revision.meta_post_id || Number(revision.publish_write_ambiguous) === 1 ||
      ['publishing', 'live', 'commenting'].includes(revision.status))) {
      throw conflict('An older revision is already publishing or live and cannot be superseded safely.');
    }
    const now = this.now();
    const statements = [
      this.database.prepare(
        `UPDATE post_jobs SET status = 'armed', media_verified = 1, workflow_instance_id = ?1,
          armed_at = ?2, updated_at = ?2
         WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5 AND status = 'ready'
           AND NOT EXISTS (SELECT 1 FROM post_jobs older WHERE older.connection_id = ?3
             AND older.post_job_id = ?4 AND older.schedule_revision < ?5
             AND (older.meta_post_id != '' OR older.publish_write_ambiguous = 1
               OR older.status IN ('publishing', 'live', 'commenting')))`
      ).bind(workflowInstanceId, now, connectionId, postJobId, scheduleRevision),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
        ) SELECT ?1, ?2, ?3, ?4, 'ready', 'armed', ?5 WHERE changes() = 1`
      ).bind(`${workflowInstanceId}:armed`, connectionId, postJobId, scheduleRevision, now)
    ];
    for (const revision of older) {
      if (!canTransitionPostJob(revision.status, 'superseded')) continue;
      statements.push(
        this.database.prepare(
          `UPDATE post_jobs SET status = 'superseded', next_attempt_at = NULL,
            lease_owner = '', lease_until = NULL, updated_at = ?1
           WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4 AND status = ?5
             AND meta_post_id = '' AND publish_write_ambiguous = 0
             AND EXISTS (SELECT 1 FROM post_jobs newer WHERE newer.connection_id = ?2
               AND newer.post_job_id = ?3 AND newer.schedule_revision = ?6 AND newer.status = 'armed')`
        ).bind(now, connectionId, postJobId, revision.schedule_revision, revision.status, scheduleRevision),
        this.database.prepare(
          `INSERT INTO post_job_events (
            event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
          ) SELECT ?1, ?2, ?3, ?4, ?5, 'superseded', ?6 WHERE changes() = 1`
        ).bind(
          `${workflowInstanceId}:supersede:${revision.schedule_revision}`,
          connectionId, postJobId, revision.schedule_revision, revision.status, now
        )
      );
    }
    const armed = await this.database.batch(statements);
    if (Number(armed[0].meta?.changes) !== 1) throw conflict('An older revision acquired publication ownership before this revision could arm.');
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async ensureWaiting(connectionId, postJobId, scheduleRevision) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (current.status !== 'armed') return current;
    return this.transition(connectionId, postJobId, scheduleRevision, 'waiting', {
      eventId: `${current.workflow_instance_id}:waiting`
    });
  }

  async cancelRevision(connectionId, postJobId, scheduleRevision) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (current.status === 'cancelled') return current;
    if (current.meta_post_id || Number(current.publish_write_ambiguous) === 1 ||
      ['publishing', 'live', 'commenting', 'completed'].includes(current.status)) {
      throw conflict('This revision is already publishing or live and cannot be cancelled safely.');
    }
    if (!canTransitionPostJob(current.status, 'cancelled')) {
      throw conflict(`Post-job revision cannot be cancelled from ${current.status}.`);
    }
    const now = this.now();
    const eventId = `${current.workflow_instance_id || `${postJobId}:r${scheduleRevision}`}:cancelled`;
    const cancelled = await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = 'cancelled', caption_ciphertext = '', caption_iv = '',
          comment_ciphertext = '', comment_iv = '', next_attempt_at = NULL,
          lease_owner = '', lease_until = NULL, cancelled_at = ?1, updated_at = ?1
         WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4 AND status = ?5
           AND meta_post_id = '' AND publish_write_ambiguous = 0`
      ).bind(now, connectionId, postJobId, scheduleRevision, current.status),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
        ) SELECT ?1, ?2, ?3, ?4, ?5, 'cancelled', ?6 WHERE changes() = 1`
      ).bind(eventId, connectionId, postJobId, scheduleRevision, current.status, now)
    ]);
    if (Number(cancelled[0].meta?.changes) !== 1) throw conflict('This revision changed and cannot be cancelled safely.');
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async beginPublishing(connectionId, postJobId, scheduleRevision, options = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (!['waiting', 'retrying'].includes(current.status) || current.meta_post_id || Number(current.publish_write_ambiguous) === 1) {
      throw conflict(`Post-job revision cannot begin publishing from ${current.status}.`);
    }
    const leaseOwner = requiredText(options.leaseOwner, 'leaseOwner');
    const now = this.now();
    const leaseUntil = new Date(Date.parse(now) + 90_000).toISOString();
    const eventId = `${current.workflow_instance_id}:publishing:${Number(current.attempt_count) + 1}`;
    const acquired = await this.database.batch([
      this.database.prepare(
      `UPDATE post_jobs SET status = 'publishing', publish_write_ambiguous = 1,
         lease_owner = ?1, lease_until = ?2, updated_at = ?3
       WHERE connection_id = ?4 AND post_job_id = ?5 AND schedule_revision = ?6 AND status = ?7
         AND meta_post_id = '' AND publish_write_ambiguous = 0`
      ).bind(leaseOwner, leaseUntil, now, connectionId, postJobId, scheduleRevision, current.status),
      this.database.prepare(
      `INSERT INTO post_job_events (
        event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
      ) SELECT ?1, ?2, ?3, ?4, ?5, 'publishing', ?6 WHERE changes() = 1`
      ).bind(eventId, connectionId, postJobId, scheduleRevision, current.status, now)
    ]);
    if (Number(acquired[0].meta?.changes || 0) !== 1) {
      throw conflict('Post publish lease was acquired by another Workflow invocation.');
    }
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async recoverStalePublishing(connectionId, postJobId, scheduleRevision) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current || current.status !== 'publishing') return current;
    const now = this.now();
    if (Date.parse(current.lease_until || '') > Date.parse(now)) return current;
    const retryAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
    const updated = await this.database.prepare(
      `UPDATE post_jobs SET status = 'reconciling', attempt_count = attempt_count + 1,
        next_attempt_at = ?1, retry_window_started_at = COALESCE(retry_window_started_at, ?2),
        lease_owner = '', lease_until = NULL,
        last_error = 'A publish lease expired after a possible Meta write. Reconciling before any retry.', updated_at = ?2
       WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5
         AND status = 'publishing' AND (lease_until IS NULL OR lease_until <= ?2)`
    ).bind(retryAt, now, connectionId, postJobId, scheduleRevision).run();
    if (Number(updated.meta?.changes || 0) !== 1) return this.getRevision(connectionId, postJobId, scheduleRevision);
    await this.database.prepare(
      `INSERT INTO post_job_events (
        event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
        error_class, created_at
      ) VALUES (?1, ?2, ?3, ?4, 'publishing', 'reconciling', 'stale-publish-lease', ?5)`
    ).bind(
      `${current.workflow_instance_id}:stale-lease:${Number(current.attempt_count) + 1}`,
      connectionId, postJobId, scheduleRevision, now
    ).run();
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async recordPublishFailure(connectionId, postJobId, scheduleRevision, failure = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    let status = requiredText(failure.status, 'status');
    if (Number(current.publish_write_ambiguous) === 1 && !failure.definitelyRejected) status = 'reconciling';
    if (!['retrying', 'reconciling'].includes(status) ||
      (current.status !== status && !canTransitionPostJob(current.status, status))) {
      throw conflict(`Illegal post-job transition: ${current.status} -> ${status}.`);
    }
    const now = this.now();
    const retryAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
    const eventId = `${current.workflow_instance_id}:${status}:${Number(current.attempt_count) + 1}`;
    await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = ?1, attempt_count = attempt_count + 1,
          next_attempt_at = ?2, retry_window_started_at = COALESCE(retry_window_started_at, ?3),
          lease_owner = '', lease_until = NULL, last_error = ?4, updated_at = ?3,
          publish_write_ambiguous = CASE WHEN ?9 = 1 THEN 0 ELSE publish_write_ambiguous END
         WHERE connection_id = ?5 AND post_job_id = ?6 AND schedule_revision = ?7 AND status = ?8`
      ).bind(
        status, retryAt, now, String(failure.message || '').slice(0, 500),
        connectionId, postJobId, scheduleRevision, current.status, failure.definitelyRejected ? 1 : 0
      ),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
          error_class, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
      ).bind(
        eventId, connectionId, postJobId, scheduleRevision, current.status, status,
        String(failure.errorClass || ''), now
      )
    ]);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async markLive(connectionId, postJobId, scheduleRevision, result = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    const postId = requiredText(result.postId, 'postId');
    if (current.meta_post_id && current.meta_post_id !== postId) throw conflict('Publication receipt conflicts with the stored Meta post ID.');
    if (['live', 'commenting', 'completed'].includes(current.status) && current.meta_post_id === postId) return current;
    // Only this receipt-bearing recovery operation may skip publishing.
    if (!['waiting', 'retrying'].includes(current.status) && !canTransitionPostJob(current.status, 'live')) {
      throw conflict(`Illegal post-job transition: ${current.status} -> live.`);
    }
    const now = this.now();
    const providerTime = Date.parse(result.publishedAt || '');
    const publishedAt = Number.isFinite(providerTime) ? new Date(providerTime).toISOString() : null;
    await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = 'live', meta_post_id = ?1, meta_object_id = ?2,
          lease_owner = '', lease_until = NULL, next_attempt_at = NULL,
          retry_window_started_at = NULL, last_error = '', updated_at = ?3,
          publish_write_ambiguous = 0, published_at = COALESCE(published_at, ?8)
         WHERE connection_id = ?4 AND post_job_id = ?5 AND schedule_revision = ?6 AND status = ?7`
      ).bind(String(postId), String(result.objectId || ''), now, connectionId, postJobId, scheduleRevision, current.status, publishedAt),
      this.database.prepare(
        `INSERT OR IGNORE INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, 'live', ?6)`
      ).bind(`${current.workflow_instance_id}:live`, connectionId, postJobId, scheduleRevision, current.status, now)
    ]);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async beginCommenting(connectionId, postJobId, scheduleRevision) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (current.status === 'commenting') return current;
    if (!canTransitionPostJob(current.status, 'commenting')) {
      throw conflict(`Post-job revision cannot begin comment confirmation from ${current.status}.`);
    }
    return this.transition(connectionId, postJobId, scheduleRevision, 'commenting', {
      eventId: `${current.workflow_instance_id}:commenting:${Number(current.attempt_count) + 1}`
    });
  }

  async recordCommentFailure(connectionId, postJobId, scheduleRevision, failure = {}) {
    const status = requiredText(failure.status, 'status');
    if (['reconnect-required', 'failed-needs-attention'].includes(status)) {
      return this.failPublish(connectionId, postJobId, scheduleRevision, failure);
    }
    if (status !== 'retrying') throw conflict(`Unsupported comment failure state: ${status}.`);
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (!canTransitionPostJob(current.status, 'retrying')) {
      throw conflict(`Illegal post-job transition: ${current.status} -> retrying.`);
    }
    const now = this.now();
    const retryAt = new Date(Date.parse(now) + 5 * 60_000).toISOString();
    const eventId = `${current.workflow_instance_id}:comment-retry:${Number(current.attempt_count) + 1}`;
    await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = 'retrying', attempt_count = attempt_count + 1,
          next_attempt_at = ?1, retry_window_started_at = COALESCE(retry_window_started_at, ?2),
          comment_write_ambiguous = CASE WHEN ?3 = 1 THEN 1 ELSE comment_write_ambiguous END,
          last_error = ?4, updated_at = ?2
         WHERE connection_id = ?5 AND post_job_id = ?6 AND schedule_revision = ?7 AND status = ?8`
      ).bind(
        retryAt, now, failure.ambiguous ? 1 : 0, String(failure.message || '').slice(0, 500),
        connectionId, postJobId, scheduleRevision, current.status
      ),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
          error_class, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, 'retrying', ?6, ?7)`
      ).bind(
        eventId, connectionId, postJobId, scheduleRevision, current.status,
        String(failure.errorClass || ''), now
      )
    ]);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async claimCommentWrite(connectionId, postJobId, scheduleRevision) {
    const result = await this.database.prepare(
      `UPDATE post_jobs SET comment_write_ambiguous = 1, updated_at = ?1
       WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4
         AND status = 'commenting' AND meta_post_id != '' AND meta_comment_id = ''
         AND comment_write_ambiguous = 0`
    ).bind(this.now(), connectionId, postJobId, scheduleRevision).run();
    return Number(result.meta?.changes) === 1;
  }

  async recordCommentReceipt(connectionId, postJobId, scheduleRevision, commentId) {
    await this.database.prepare(
      `UPDATE post_jobs SET meta_comment_id = ?1, updated_at = ?2
       WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5
         AND (meta_comment_id = '' OR meta_comment_id = ?1)`
    ).bind(requiredText(commentId, 'commentId'), this.now(), connectionId, postJobId, scheduleRevision).run();
  }

  async rejectCommentWrite(connectionId, postJobId, scheduleRevision) {
    await this.database.prepare(
      `UPDATE post_jobs SET comment_write_ambiguous = 0, updated_at = ?1
       WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4 AND meta_comment_id = ''`
    ).bind(this.now(), connectionId, postJobId, scheduleRevision).run();
  }

  async cascadeRetryExhaustion(connectionId, postJobId, scheduleRevision) {
    const source = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!source) throw new Error('Post-job revision was not found.');
    if (source.status === 'waiting' && Number(source.cascade_count) > 0) return source;
    if (source.status !== 'retrying' || source.meta_post_id || Number(source.publish_write_ambiguous) === 1) {
      throw conflict('Only a confirmed non-write publish retry can cascade its schedule lane.');
    }
    const result = await this.database.prepare(
      `SELECT * FROM post_jobs
       WHERE connection_id = ?1 AND page_id = ?2 AND schedule_lane_id = ?3
         AND scheduled_at_utc >= ?4
         AND status NOT IN ('cancelled', 'superseded')
       ORDER BY scheduled_at_utc ASC, post_job_id ASC`
    ).bind(connectionId, source.page_id, source.schedule_lane_id, source.scheduled_at_utc).all();
    const jobs = result.results || [];
    if (jobs.some((job) => job.meta_post_id || Number(job.publish_write_ambiguous) === 1 ||
      !['receiving', 'ready', 'armed', 'waiting', 'retrying', 'reconnect-required'].includes(job.status))) {
      throw conflict('The schedule lane contains published or uncertain work and cannot be shifted safely.');
    }
    if (!jobs.some((job) => job.post_job_id === postJobId && Number(job.schedule_revision) === Number(scheduleRevision))) {
      throw conflict('The exhausted post is no longer active in its schedule lane.');
    }
    const last = jobs[jobs.length - 1];
    const finalTarget = nextRecurrence({
      afterLocalDate: last.local_date,
      localTime: last.local_time,
      timezone: last.timezone,
      recurrenceWeekdays: JSON.parse(last.recurrence_weekdays || '[]')
    });
    const now = this.now();
    const cascadeNumber = Number(source.cascade_count) + 1;
    const statements = [];
    for (let index = 0; index < jobs.length; index += 1) {
      const job = jobs[index];
      const next = jobs[index + 1];
      const target = next
        ? { scheduledAtUtc: next.scheduled_at_utc, localDate: next.local_date }
        : finalTarget;
      const isSource = job.post_job_id === postJobId && Number(job.schedule_revision) === Number(scheduleRevision);
      const nextStatus = isSource ? 'waiting' : job.status;
      statements.push(
        this.database.prepare(
          `UPDATE post_jobs SET scheduled_at_utc = ?1, local_date = ?2, status = ?3,
            attempt_count = CASE WHEN ?4 = 1 THEN 0 ELSE attempt_count END,
            cascade_count = CASE WHEN ?4 = 1 THEN cascade_count + 1 ELSE cascade_count END,
            next_attempt_at = CASE WHEN ?4 = 1 THEN NULL ELSE next_attempt_at END,
            retry_window_started_at = CASE WHEN ?4 = 1 THEN NULL ELSE retry_window_started_at END,
            last_error = CASE WHEN ?4 = 1 THEN '' ELSE last_error END, updated_at = ?5
           WHERE connection_id = ?6 AND post_job_id = ?7 AND schedule_revision = ?8
             AND status = ?9 AND scheduled_at_utc = ?10 AND meta_post_id = '' AND publish_write_ambiguous = 0
             AND (SELECT COUNT(*) FROM post_jobs lane WHERE lane.connection_id = ?6 AND lane.page_id = ?11
               AND lane.schedule_lane_id = ?12 AND lane.scheduled_at_utc >= ?13
               AND lane.status NOT IN ('cancelled', 'superseded')) = ?14`
        ).bind(
          target.scheduledAtUtc, target.localDate, nextStatus, isSource ? 1 : 0, now,
          job.connection_id, job.post_job_id, job.schedule_revision, job.status, job.scheduled_at_utc,
          source.page_id, source.schedule_lane_id, source.scheduled_at_utc, jobs.length
        ),
        this.database.prepare(
          `INSERT INTO post_job_events (
            event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
            error_class, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'lane-cascade', CASE WHEN changes() = 1 THEN ?7 ELSE NULL END)`
        ).bind(
          `${source.workflow_instance_id}:cascade:${cascadeNumber}:${index}`,
          job.connection_id, job.post_job_id, job.schedule_revision, job.status, nextStatus, now
        )
      );
    }
    await this.database.batch(statements);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async markMediaDeleted(connectionId, postJobId, scheduleRevision, mediaIndex) {
    const now = this.now();
    await this.database.prepare(
      `UPDATE post_media SET deleted_at = COALESCE(deleted_at, ?1)
       WHERE connection_id = ?2 AND post_job_id = ?3 AND schedule_revision = ?4 AND media_index = ?5`
    ).bind(now, connectionId, postJobId, scheduleRevision, mediaIndex).run();
  }

  async completePost(connectionId, postJobId, scheduleRevision, result = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    if (current.status === 'completed') return current;
    if (!(current.status === 'retrying' && current.meta_post_id) && !canTransitionPostJob(current.status, 'completed')) {
      throw conflict(`Illegal post-job transition: ${current.status} -> completed.`);
    }
    const now = this.now();
    await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = 'completed', meta_comment_id = ?1,
          caption_ciphertext = '', caption_iv = '', comment_ciphertext = '', comment_iv = '',
          comment_write_ambiguous = 0,
          lease_owner = '', lease_until = NULL, next_attempt_at = NULL,
          retry_window_started_at = NULL, last_error = '', completed_at = ?2, updated_at = ?2
         WHERE connection_id = ?3 AND post_job_id = ?4 AND schedule_revision = ?5 AND status = ?6`
      ).bind(String(result.commentId || ''), now, connectionId, postJobId, scheduleRevision, current.status),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, 'completed', ?6)`
      ).bind(`${current.workflow_instance_id}:completed`, connectionId, postJobId, scheduleRevision, current.status, now)
    ]);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }

  async failPublish(connectionId, postJobId, scheduleRevision, failure = {}) {
    const current = await this.getRevision(connectionId, postJobId, scheduleRevision);
    if (!current) throw new Error('Post-job revision was not found.');
    const status = requiredText(failure.status, 'status');
    if (current.status === status) return current;
    if (!canTransitionPostJob(current.status, status)) {
      throw conflict(`Illegal post-job transition: ${current.status} -> ${status}.`);
    }
    const now = this.now();
    const eventId = `${current.workflow_instance_id}:${status}:${Number(current.attempt_count) + 1}`;
    await this.database.batch([
      this.database.prepare(
        `UPDATE post_jobs SET status = ?1, attempt_count = attempt_count + 1, lease_owner = '',
          lease_until = NULL, next_attempt_at = NULL, last_error = ?2, updated_at = ?3,
          publish_write_ambiguous = CASE WHEN ?8 = 1 THEN 0 ELSE publish_write_ambiguous END
         WHERE connection_id = ?4 AND post_job_id = ?5 AND schedule_revision = ?6 AND status = ?7`
      ).bind(
        status, String(failure.message || '').slice(0, 500), now,
        connectionId, postJobId, scheduleRevision, current.status, failure.definitelyRejected ? 1 : 0
      ),
      this.database.prepare(
        `INSERT INTO post_job_events (
          event_id, connection_id, post_job_id, schedule_revision, from_status, to_status,
          error_class, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
      ).bind(
        eventId, connectionId, postJobId, scheduleRevision, current.status, status,
        String(failure.errorClass || ''), now
      )
    ]);
    return this.getRevision(connectionId, postJobId, scheduleRevision);
  }
}
