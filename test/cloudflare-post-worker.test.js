const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const postJobModule = '../worker/src/post-job.js';
const migrationRoot = path.resolve(__dirname, '../worker/migrations');

const { SqliteD1Database } = require('./helpers/sqlite-d1');

function createPostDatabase() {
  const database = new DatabaseSync(':memory:');
  database.exec(fs.readFileSync(path.join(migrationRoot, '0001_initial.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(migrationRoot, '0002_post_jobs.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(migrationRoot, '0003_publish_receipts.sql'), 'utf8'));
  database.prepare('INSERT INTO connections (id, device_secret_hash, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run('connection-1', 'hash', '2026-08-31T00:00:00.000Z', '2026-08-31T00:00:00.000Z');
  return database;
}

class FakeR2Bucket {
  constructor() {
    this.objects = new Map();
  }

  async put(key, body, options = {}) {
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
    this.objects.set(key, { bytes: new Uint8Array(bytes), ...options });
    return this.head(key);
  }

  async head(key) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      key,
      size: object.bytes.byteLength,
      customMetadata: object.customMetadata || {},
      httpMetadata: object.httpMetadata || {}
    };
  }

  async get(key) {
    const object = this.objects.get(key);
    if (!object) return null;
    return {
      key,
      httpMetadata: object.httpMetadata || {},
      arrayBuffer: async () => object.bytes.buffer.slice(
        object.bytes.byteOffset,
        object.bytes.byteOffset + object.bytes.byteLength
      )
    };
  }

  async delete(key) {
    this.objects.delete(key);
  }
}

test('post-job state machine permits only declared forward transitions', async () => {
  const { canTransitionPostJob } = await import(postJobModule);

  assert.equal(canTransitionPostJob('receiving', 'ready'), true);
  assert.equal(canTransitionPostJob('ready', 'armed'), true);
  assert.equal(canTransitionPostJob('armed', 'waiting'), true);
  assert.equal(canTransitionPostJob('waiting', 'publishing'), true);
  assert.equal(canTransitionPostJob('waiting', 'failed-needs-attention'), true);
  assert.equal(canTransitionPostJob('publishing', 'reconciling'), true);
  assert.equal(canTransitionPostJob('reconciling', 'live'), true);
  assert.equal(canTransitionPostJob('live', 'commenting'), true);
  assert.equal(canTransitionPostJob('commenting', 'completed'), true);
  assert.equal(canTransitionPostJob('receiving', 'publishing'), false);
  assert.equal(canTransitionPostJob('completed', 'publishing'), false);
});

test('post-job idempotency key includes connection, job, and revision', async () => {
  const { buildPostJobIdempotencyKey } = await import(postJobModule);

  assert.equal(buildPostJobIdempotencyKey({
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 2
  }), 'connection-1:job-1:r2');
});

test('post-job workflow instance id is deterministic and identifier-safe', async () => {
  const { buildWorkflowInstanceId } = await import(postJobModule);
  const input = { connectionId: 'connection 1', postJobId: 'job/1', scheduleRevision: 2 };

  assert.equal(buildWorkflowInstanceId(input), 'omelette-connection-1-job-1-r2');
  assert.equal(buildWorkflowInstanceId(input), buildWorkflowInstanceId(input));
});

test('safe-to-close requires an allowed state, verified media, and workflow id', async () => {
  const { isPostJobSafeToClose } = await import(postJobModule);
  const armed = { status: 'armed', mediaVerified: true, workflowInstanceId: 'workflow-1' };

  assert.equal(isPostJobSafeToClose(armed), true);
  assert.equal(isPostJobSafeToClose({ ...armed, mediaVerified: false }), false);
  assert.equal(isPostJobSafeToClose({ ...armed, workflowInstanceId: '' }), false);
  assert.equal(isPostJobSafeToClose({ ...armed, status: 'ready' }), false);
  assert.equal(isPostJobSafeToClose({ ...armed, status: 'completed' }), true);
});

test('post-job terminal and active classifications are explicit', async () => {
  const { isActivePostJobState, isTerminalPostJobState } = await import(postJobModule);

  assert.equal(isActivePostJobState('waiting'), true);
  assert.equal(isActivePostJobState('retrying'), true);
  assert.equal(isActivePostJobState('completed'), false);
  assert.equal(isTerminalPostJobState('completed'), true);
  assert.equal(isTerminalPostJobState('cancelled'), true);
  assert.equal(isTerminalPostJobState('superseded'), true);
  assert.equal(isTerminalPostJobState('failed-needs-attention'), true);
});

test('post-job migration is additive and creates cloud publishing tables', () => {
  const initial = fs.readFileSync(path.join(migrationRoot, '0001_initial.sql'), 'utf8');
  const postJobs = fs.readFileSync(path.join(migrationRoot, '0002_post_jobs.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');

  database.exec(initial);
  database.exec(postJobs);
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map((row) => row.name);

  assert.deepEqual(tables, [
    'comment_jobs', 'connections', 'page_connections', 'post_comment_jobs',
    'post_job_events', 'post_jobs', 'post_media', 'webhook_receipts'
  ]);
  database.close();
});

test('post-job schema stores encrypted text and durable schedule ownership', () => {
  const migration = fs.readFileSync(path.join(migrationRoot, '0002_post_jobs.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');
  database.exec(fs.readFileSync(path.join(migrationRoot, '0001_initial.sql'), 'utf8'));
  database.exec(migration);
  const columns = new Set(database.prepare('PRAGMA table_info(post_jobs)').all().map((row) => row.name));

  for (const name of [
    'connection_id', 'post_job_id', 'schedule_revision', 'slot_id', 'schedule_lane_id',
    'scheduled_at_utc', 'timezone', 'local_date', 'local_time', 'recurrence_weekdays',
    'workflow_instance_id', 'media_count', 'caption_ciphertext', 'caption_iv', 'comment_ciphertext', 'comment_iv',
    'meta_post_id', 'meta_comment_id', 'comment_write_ambiguous', 'cascade_count'
  ]) assert.equal(columns.has(name), true, `Missing post_jobs.${name}`);
  assert.equal(columns.has('caption'), false);
  assert.equal(columns.has('comment_text'), false);
  database.close();
});

test('post-media schema records order, integrity, verification, and deletion', () => {
  const database = new DatabaseSync(':memory:');
  database.exec(fs.readFileSync(path.join(migrationRoot, '0001_initial.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(migrationRoot, '0002_post_jobs.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(migrationRoot, '0003_publish_receipts.sql'), 'utf8'));
  const columns = new Set(database.prepare('PRAGMA table_info(post_media)').all().map((row) => row.name));

  for (const name of ['media_index', 'r2_key', 'sha256', 'byte_size', 'mime_type', 'meta_object_id', 'verified_at', 'deleted_at']) {
    assert.equal(columns.has(name), true, `Missing post_media.${name}`);
  }
  database.close();
});

function postRevision(overrides = {}) {
  return {
    postJobId: 'job-1',
    scheduleRevision: 1,
    queueItemId: 'item-1',
    slotId: 'slot-1',
    scheduleLaneId: 'page-1:cat-1:13:00',
    pageId: 'page-1',
    categoryId: 'cat-1',
    contentType: 'image',
    scheduledAtUtc: '2026-09-01T01:00:00.000Z',
    timezone: 'Pacific/Auckland',
    localDate: '2026-09-01',
    localTime: '13:00',
    recurrenceWeekdays: [0, 1, 2, 3, 4, 5, 6],
    mediaCount: 1,
    captionCiphertext: 'caption-cipher',
    captionIv: 'caption-iv',
    commentCiphertext: 'comment-cipher',
    commentIv: 'comment-iv',
    ...overrides
  };
}

test('next recurrence preserves Auckland wall-clock time across DST start', async () => {
  const { nextRecurrence } = await import('../worker/src/post-recurrence.js');

  const next = nextRecurrence({
    afterLocalDate: '2026-09-26',
    localTime: '13:00',
    timezone: 'Pacific/Auckland',
    recurrenceWeekdays: [0, 1, 2, 3, 4, 5, 6]
  });

  assert.deepEqual(next, { localDate: '2026-09-27', scheduledAtUtc: '2026-09-27T00:00:00.000Z' });
});

test('next recurrence preserves Auckland wall-clock time across DST end', async () => {
  const { nextRecurrence } = await import('../worker/src/post-recurrence.js');

  const next = nextRecurrence({
    afterLocalDate: '2027-04-03',
    localTime: '13:00',
    timezone: 'Pacific/Auckland',
    recurrenceWeekdays: [0, 1, 2, 3, 4, 5, 6]
  });

  assert.deepEqual(next, { localDate: '2027-04-04', scheduledAtUtc: '2027-04-04T01:00:00.000Z' });
});

test('post repository creates a revision idempotently', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');

  await repository.createRevision('connection-1', postRevision());
  await repository.createRevision('connection-1', postRevision());
  const stored = await repository.getRevision('connection-1', 'job-1', 1);

  assert.equal(stored.status, 'receiving');
  assert.equal(stored.media_count, 1);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM post_jobs').get().count, 1);
  database.close();
});

test('post repository rejects conflicting revision content', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision());

  await assert.rejects(
    repository.createRevision('connection-1', postRevision({ captionCiphertext: 'different' })),
    /conflict/i
  );
  database.close();
});

test('post repository arms only after every media object is verified', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision());
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'event-ready' });
  await assert.rejects(repository.armRevision('connection-1', 'job-1', 1, 'workflow-1'), /verified media/i);

  await repository.upsertMedia('connection-1', 'job-1', 1, {
    mediaIndex: 0,
    r2Key: 'connection-1/job-1/r1/0',
    sha256: 'a'.repeat(64),
    byteSize: 1234,
    mimeType: 'image/png',
    uploadedAt: '2026-08-31T00:01:00.000Z',
    verifiedAt: '2026-08-31T00:01:01.000Z'
  });
  const armed = await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  const repeated = await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');

  assert.equal(armed.status, 'armed');
  assert.equal(armed.media_verified, 1);
  assert.equal(armed.workflow_instance_id, 'workflow-1');
  assert.equal(repeated.workflow_instance_id, 'workflow-1');
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM post_job_events WHERE to_status = 'armed'").get().count, 1);
  database.close();
});

test('arming a replacement revision atomically supersedes the older sleeper', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T00:00:00.000Z');
  for (const revision of [1, 2]) {
    await repository.createRevision('connection-1', postRevision({
      scheduleRevision: revision,
      scheduledAtUtc: `2026-09-0${revision}T01:00:00.000Z`,
      localDate: `2026-09-0${revision}`,
      contentType: 'text', mediaCount: 0
    }));
    await repository.transition('connection-1', 'job-1', revision, 'ready', { eventId: `ready-${revision}` });
    if (revision === 1) {
      await repository.armRevision('connection-1', 'job-1', revision, 'workflow-1');
      await repository.ensureWaiting('connection-1', 'job-1', revision);
    }
  }

  await repository.armRevision('connection-1', 'job-1', 2, 'workflow-2');
  const oldRevision = await repository.getRevision('connection-1', 'job-1', 1);
  const replacement = await repository.getRevision('connection-1', 'job-1', 2);

  assert.equal(oldRevision.status, 'superseded');
  assert.equal(replacement.status, 'armed');
  database.close();
});

test('replacement arming refuses to overtake an older active Meta write', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T00:00:00.000Z');
  for (const revision of [1, 2]) {
    await repository.createRevision('connection-1', postRevision({
      scheduleRevision: revision, contentType: 'text', mediaCount: 0,
      scheduledAtUtc: `2026-09-0${revision}T01:00:00.000Z`, localDate: `2026-09-0${revision}`
    }));
    await repository.transition('connection-1', 'job-1', revision, 'ready', { eventId: `ready-${revision}` });
  }
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);
  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-1' });

  await assert.rejects(repository.armRevision('connection-1', 'job-1', 2, 'workflow-2'), /already publishing or live/i);
  assert.equal((await repository.getRevision('connection-1', 'job-1', 1)).status, 'publishing');
  assert.equal((await repository.getRevision('connection-1', 'job-1', 2)).status, 'ready');
  database.close();
});

test('post repository cancellation is idempotent but refuses an active Meta write', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ contentType: 'text', mediaCount: 0 }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);

  const cancelled = await repository.cancelRevision('connection-1', 'job-1', 1);
  const repeated = await repository.cancelRevision('connection-1', 'job-1', 1);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(repeated.status, 'cancelled');

  await repository.createRevision('connection-1', postRevision({ postJobId: 'job-2', contentType: 'text', mediaCount: 0 }));
  await repository.transition('connection-1', 'job-2', 1, 'ready', { eventId: 'job-2-ready' });
  await repository.armRevision('connection-1', 'job-2', 1, 'workflow-job-2');
  await repository.ensureWaiting('connection-1', 'job-2', 1);
  await repository.beginPublishing('connection-1', 'job-2', 1, { leaseOwner: 'workflow-job-2' });
  await assert.rejects(repository.cancelRevision('connection-1', 'job-2', 1), /publishing/i);
  database.close();
});

test('post repository persists Workflow lease, retry, and live publication state', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  let now = '2026-08-31T00:00:00.000Z';
  const repository = new PostRepository(new SqliteD1Database(database), () => now);
  await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');

  await repository.ensureWaiting('connection-1', 'job-1', 1);
  now = '2026-08-31T00:01:00.000Z';
  const publishing = await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-1' });
  assert.equal(publishing.status, 'publishing');
  assert.equal(publishing.lease_owner, 'workflow-1');

  const retrying = await repository.recordPublishFailure('connection-1', 'job-1', 1, {
    status: 'retrying', definitelyRejected: true, errorClass: 'retrying', message: 'Safe summary'
  });
  assert.equal(retrying.status, 'retrying');
  assert.equal(retrying.attempt_count, 1);
  assert.equal(retrying.lease_owner, '');

  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-1' });
  const live = await repository.markLive('connection-1', 'job-1', 1, {
    postId: 'page-1_post-1', objectId: 'photo-1'
  });
  assert.equal(live.status, 'live');
  assert.equal(live.meta_post_id, 'page-1_post-1');
  assert.equal(live.meta_object_id, 'photo-1');
  assert.equal(live.lease_owner, '');
  database.close();
});

test('retry exhaustion shifts every later job in the same schedule lane transactionally', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T02:00:00.000Z');
  const schedules = [
    ['job-1', '2026-09-01', '2026-09-01T01:00:00.000Z'],
    ['job-2', '2026-09-02', '2026-09-02T01:00:00.000Z'],
    ['job-3', '2026-09-03', '2026-09-03T01:00:00.000Z']
  ];
  for (const [postJobId, localDate, scheduledAtUtc] of schedules) {
    await repository.createRevision('connection-1', postRevision({
      postJobId, queueItemId: `item-${postJobId}`, slotId: `slot-${postJobId}`,
      contentType: 'text', mediaCount: 0, localDate, scheduledAtUtc
    }));
    await repository.transition('connection-1', postJobId, 1, 'ready', { eventId: `${postJobId}:ready` });
    await repository.armRevision('connection-1', postJobId, 1, `workflow-${postJobId}`);
    await repository.ensureWaiting('connection-1', postJobId, 1);
  }
  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-job-1' });
  await repository.recordPublishFailure('connection-1', 'job-1', 1, {
    status: 'retrying', definitelyRejected: true, errorClass: 'retrying', message: 'Confirmed non-write'
  });

  const shifted = await repository.cascadeRetryExhaustion('connection-1', 'job-1', 1);
  const replayed = await repository.cascadeRetryExhaustion('connection-1', 'job-1', 1);
  const rows = database.prepare('SELECT post_job_id, status, scheduled_at_utc, local_date FROM post_jobs ORDER BY post_job_id').all();

  assert.equal(shifted.status, 'waiting');
  assert.equal(replayed.scheduled_at_utc, shifted.scheduled_at_utc);
  assert.deepEqual(rows.map((row) => [row.post_job_id, row.scheduled_at_utc, row.local_date]), [
    ['job-1', '2026-09-02T01:00:00.000Z', '2026-09-02'],
    ['job-2', '2026-09-03T01:00:00.000Z', '2026-09-03'],
    ['job-3', '2026-09-04T01:00:00.000Z', '2026-09-04']
  ]);
  database.close();
});

test('post repository completes only after comment and media finalization state is durable', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision());
  await repository.upsertMedia('connection-1', 'job-1', 1, {
    mediaIndex: 0, r2Key: 'private/0', sha256: 'a'.repeat(64), byteSize: 3,
    mimeType: 'image/png', verifiedAt: 'now'
  });
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);
  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-1' });
  await repository.markLive('connection-1', 'job-1', 1, { postId: 'page-1_post-1', objectId: 'photo-1' });
  await repository.beginCommenting('connection-1', 'job-1', 1);
  await repository.markMediaDeleted('connection-1', 'job-1', 1, 0);

  const completed = await repository.completePost('connection-1', 'job-1', 1, { commentId: 'comment-1' });
  const media = database.prepare('SELECT * FROM post_media WHERE post_job_id = ?').get('job-1');

  assert.equal(completed.status, 'completed');
  assert.equal(completed.meta_comment_id, 'comment-1');
  assert.equal(completed.comment_ciphertext, '');
  assert.equal(completed.caption_ciphertext, '');
  assert.equal(media.deleted_at, '2026-09-01T00:00:00.000Z');
  database.close();
});

test('post repository preserves ambiguous comment state until confirmed completion', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-09-01T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ contentType: 'text', mediaCount: 0 }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);
  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'workflow-1' });
  await repository.markLive('connection-1', 'job-1', 1, { postId: 'page-1_post-1' });
  await repository.beginCommenting('connection-1', 'job-1', 1);

  const retrying = await repository.recordCommentFailure('connection-1', 'job-1', 1, {
    status: 'retrying', ambiguous: true, errorClass: 'ambiguous-comment', message: 'Waiting for readback'
  });
  assert.equal(retrying.comment_write_ambiguous, 1);
  await repository.beginCommenting('connection-1', 'job-1', 1);
  const completed = await repository.completePost('connection-1', 'job-1', 1, { commentId: 'comment-1' });

  assert.equal(completed.comment_write_ambiguous, 0);
  database.close();
});

test('only one concurrent publisher can acquire the post lease', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const d1 = new SqliteD1Database(database);
  const repository = new PostRepository(d1, () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);

  const results = await Promise.allSettled([
    repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'publisher-1' }),
    repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'publisher-2' })
  ]);

  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
  assert.match(results.find((result) => result.status === 'rejected').reason.message, /lease/i);
  database.close();
});

test('an expired publish lease becomes reconciliation-only state', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  let now = '2026-08-31T00:00:00.000Z';
  const repository = new PostRepository(new SqliteD1Database(database), () => now);
  await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  await repository.ensureWaiting('connection-1', 'job-1', 1);
  await repository.beginPublishing('connection-1', 'job-1', 1, { leaseOwner: 'publisher-1' });
  now = '2026-08-31T00:02:00.000Z';

  const recovered = await repository.recoverStalePublishing('connection-1', 'job-1', 1);

  assert.equal(recovered.status, 'reconciling');
  assert.equal(recovered.lease_owner, '');
  assert.equal(recovered.attempt_count, 1);
  database.close();
});

test('post repository lists media in order and persists Meta attachment IDs', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ mediaCount: 2, contentType: 'multi-image' }));
  for (const mediaIndex of [1, 0]) {
    await repository.upsertMedia('connection-1', 'job-1', 1, {
      mediaIndex, r2Key: `private/${mediaIndex}`, sha256: String(mediaIndex).repeat(64),
      byteSize: 3, mimeType: 'image/png', verifiedAt: 'now'
    });
  }

  await repository.setMediaObjectId('connection-1', 'job-1', 1, 1, 'photo-2');
  const media = await repository.listMedia('connection-1', 'job-1', 1);

  assert.deepEqual(media.map((entry) => entry.media_index), [0, 1]);
  assert.equal(media[1].meta_object_id, 'photo-2');
  database.close();
});

test('post repository records legal state transitions as content-free events', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));

  await repository.transition('connection-1', 'job-1', 1, 'ready', {
    eventId: 'event-1', correlationId: 'correlation-1'
  });
  const event = database.prepare('SELECT * FROM post_job_events WHERE event_id = ?').get('event-1');

  assert.equal(event.from_status, 'receiving');
  assert.equal(event.to_status, 'ready');
  assert.equal(event.correlation_id, 'correlation-1');
  assert.equal(Object.hasOwn(event, 'caption_ciphertext'), false);
  database.close();
});

test('public post-job view omits encrypted content and internal ownership fields', async () => {
  const { publicPostJob } = await import('../worker/src/post-repository.js');
  const view = publicPostJob({
    connection_id: 'connection-1', post_job_id: 'job-1', schedule_revision: 1,
    status: 'armed', media_verified: 1, workflow_instance_id: 'workflow-1',
    caption_ciphertext: 'secret', caption_iv: 'iv', comment_ciphertext: 'secret',
    comment_iv: 'iv', lease_owner: 'internal', lease_until: 'later'
  });

  assert.equal(view.postJobId, 'job-1');
  assert.equal(view.safeToClose, true);
  for (const key of ['caption_ciphertext', 'caption_iv', 'comment_ciphertext', 'comment_iv', 'lease_owner', 'lease_until']) {
    assert.equal(Object.hasOwn(view, key), false, `Leaked ${key}`);
  }
});

test('media store builds a private deterministic R2 key', async () => {
  const { buildPrivateMediaKey } = await import('../worker/src/media-store.js');

  assert.equal(buildPrivateMediaKey({
    connectionId: 'connection-1', postJobId: 'job/1', scheduleRevision: 2, mediaIndex: 0
  }), 'connections/connection-1/posts/job-1/revisions/2/media/0');
});

test('media store verifies bytes and metadata before accepting an upload', async () => {
  const { MediaStore } = await import('../worker/src/media-store.js');
  const bucket = new FakeR2Bucket();
  const store = new MediaStore(bucket);
  const bytes = new TextEncoder().encode('image bytes');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  const stored = await store.put({
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1, mediaIndex: 0,
    body: bytes, mimeType: 'image/png', expectedByteSize: bytes.byteLength, expectedSha256: sha256
  });

  assert.equal(stored.r2Key, 'connections/connection-1/posts/job-1/revisions/1/media/0');
  assert.equal(stored.sha256, sha256);
  assert.equal(stored.byteSize, bytes.byteLength);
  assert.equal(stored.mimeType, 'image/png');
  assert.equal((await bucket.head(stored.r2Key)).customMetadata.sha256, sha256);
});

test('media store reads verified private media for the publish Workflow', async () => {
  const { MediaStore } = await import('../worker/src/media-store.js');
  const bucket = new FakeR2Bucket();
  await bucket.put('private/image', new Uint8Array([1, 2, 3]), {
    httpMetadata: { contentType: 'image/png' }
  });

  const media = await new MediaStore(bucket).read({
    r2_key: 'private/image', mime_type: 'image/png', media_index: 2
  });

  assert.deepEqual([...media.bytes], [1, 2, 3]);
  assert.equal(media.mimeType, 'image/png');
  assert.equal(media.filename, 'image-2.png');
});

test('media store re-verifies the private object against its manifest before arm', async () => {
  const { MediaStore } = await import('../worker/src/media-store.js');
  const bucket = new FakeR2Bucket();
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  await bucket.put('private/image', bytes, {
    httpMetadata: { contentType: 'image/png' }, customMetadata: { sha256 }
  });
  const store = new MediaStore(bucket);

  await store.verify({ r2_key: 'private/image', mime_type: 'image/png', byte_size: 3, sha256 });
  await assert.rejects(
    store.verify({ r2_key: 'private/image', mime_type: 'image/png', byte_size: 4, sha256 }),
    /does not match/i
  );
});

test('media store rejects mismatched integrity data without retaining an object', async () => {
  const { MediaStore } = await import('../worker/src/media-store.js');
  const bucket = new FakeR2Bucket();
  const store = new MediaStore(bucket);
  const bytes = new TextEncoder().encode('image bytes');

  await assert.rejects(store.put({
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1, mediaIndex: 0,
    body: bytes, mimeType: 'image/png', expectedByteSize: bytes.byteLength, expectedSha256: '0'.repeat(64)
  }), /sha-256/i);
  assert.equal(bucket.objects.size, 0);
});

test('media store rejects unsupported media and oversized images', async () => {
  const { MediaStore } = await import('../worker/src/media-store.js');
  const store = new MediaStore(new FakeR2Bucket(), { maxBytes: 4 });
  const bytes = new Uint8Array(5);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const base = {
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1, mediaIndex: 0,
    body: bytes, expectedByteSize: bytes.byteLength, expectedSha256: sha256
  };

  await assert.rejects(store.put({ ...base, mimeType: 'video/mp4' }), /unsupported/i);
  await assert.rejects(store.put({ ...base, mimeType: 'image/png' }), /maximum/i);
});

test('post API encrypts user text before storing a revision', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  let stored = null;
  const api = new PostApi({
    pageRepository: { pageBelongsToConnection: async () => true },
    postRepository: {
      createRevision: async (_connectionId, value) => {
        stored = value;
        return { post_job_id: value.postJobId, schedule_revision: value.scheduleRevision, status: 'receiving' };
      }
    },
    encryptContent: async (value) => ({ ciphertext: `encrypted:${value}`, iv: 'iv' })
  });

  await api.putRevision('connection-1', 'job-1', 1, {
    ...postRevision(), caption: 'private caption', firstComment: 'private comment'
  });

  assert.equal(stored.captionCiphertext, 'encrypted:private caption');
  assert.equal(stored.commentCiphertext, 'encrypted:private comment');
  assert.equal(Object.hasOwn(stored, 'caption'), false);
  assert.equal(Object.hasOwn(stored, 'firstComment'), false);
});

test('post API rejects a Page outside the authenticated connection', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const api = new PostApi({
    pageRepository: { pageBelongsToConnection: async () => false },
    postRepository: { createRevision: async () => assert.fail('Revision must not be written') },
    encryptContent: async () => assert.fail('Content must not be encrypted')
  });

  await assert.rejects(api.putRevision('connection-1', 'job-1', 1, postRevision()), /not part of this hosted connection/i);
});

test('post API verifies media before recording the manifest object', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const calls = [];
  const api = new PostApi({
    mediaStore: { put: async (input) => ({ r2Key: 'private-key', sha256: input.expectedSha256, byteSize: 3, mimeType: 'image/png' }) },
    postRepository: {
      reserveMedia: async () => ({ verified_at: null }),
      upsertMedia: async (...args) => {
        calls.push(args);
        return { verified_at: '2026-08-31T00:00:00.000Z' };
      }
    },
    now: () => '2026-08-31T00:00:00.000Z'
  });
  const bytes = new Uint8Array([1, 2, 3]);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  await api.putMedia('connection-1', 'job-1', 1, 0, {
    body: bytes, mimeType: 'image/png', byteSize: 3, sha256
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][3].r2Key, 'private-key');
  assert.equal(calls[0][3].verifiedAt, '2026-08-31T00:00:00.000Z');
});

test('post API persists the deterministic Workflow ID before starting the instance', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const calls = [];
  const api = new PostApi({
    workflow: { createBatch: async ([options]) => calls.push(['workflow', options]) },
    mediaStore: { verify: async (media) => calls.push(['verify', media]) },
    postRepository: {
      getRevision: async () => ({ status: 'receiving', media_count: 0 }),
      listMedia: async () => [],
      transition: async () => {
        calls.push(['ready']);
        return { status: 'ready', media_count: 0 };
      },
      armRevision: async (_connectionId, postJobId, revision, workflowId) => {
        calls.push(['arm', workflowId]);
        return {
          post_job_id: postJobId, schedule_revision: revision, status: 'armed',
          media_verified: 1, workflow_instance_id: workflowId
        };
      }
    }
  });

  const result = await api.arm('connection-1', 'job-1', 2);

  assert.deepEqual(calls.map(([name]) => name), ['ready', 'arm', 'workflow']);
  assert.equal(calls[2][1].id, 'omelette-connection-1-job-1-r2');
  assert.equal(result.safeToClose, true);
});

test('post API reuses a persisted replacement Workflow ID on repeated arm requests', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const database = createPostDatabase();
  try {
    const repository = new PostRepository(new SqliteD1Database(database), () => '2026-08-31T00:00:00.000Z');
    await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));
    await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
    const replacementId = 'omelette-connection-1-job-1-r1-receipts2';
    await repository.armRevision('connection-1', 'job-1', 1, replacementId);
    await repository.ensureWaiting('connection-1', 'job-1', 1);
    const before = await repository.getRevision('connection-1', 'job-1', 1);
    const calls = [];
    const api = new PostApi({ postRepository: repository,
      workflow: { createBatch: async (batch) => calls.push(batch) } });

    const result = await api.arm('connection-1', 'job-1', 1);

    assert.equal(result.safeToClose, true);
    assert.deepEqual(calls, [[{ id: replacementId,
      params: { connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 } }]]);
    assert.deepEqual(await repository.getRevision('connection-1', 'job-1', 1), before);
  } finally {
    database.close();
  }
});

test('post API refuses to arm when private media no longer matches R2', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const api = new PostApi({
    workflow: { createBatch: async () => assert.fail('Workflow must not start') },
    mediaStore: { verify: async () => { throw new Error('R2 object does not match its manifest.'); } },
    postRepository: {
      getRevision: async () => ({ status: 'receiving', media_count: 1 }),
      listMedia: async () => [{ media_index: 0, r2_key: 'private/image' }],
      transition: async () => assert.fail('Invalid media must not become ready'),
      armRevision: async () => assert.fail('Invalid media must not arm')
    }
  });

  await assert.rejects(api.arm('connection-1', 'job-1', 1), /does not match/i);
});

test('post API makes cancellation durable before deleting private media', async () => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const calls = [];
  const api = new PostApi({
    postRepository: {
      cancelRevision: async () => {
        calls.push(['cancel']);
        return { post_job_id: 'job-1', schedule_revision: 1, status: 'cancelled' };
      },
      listMedia: async () => [{ media_index: 0, r2_key: 'private/image', deleted_at: null }],
      markMediaDeleted: async (_connectionId, _jobId, _revision, mediaIndex) => calls.push(['deleted', mediaIndex])
    },
    mediaStore: { delete: async () => calls.push(['r2-delete']) }
  });

  const result = await api.cancel('connection-1', 'job-1', 1);

  assert.deepEqual(calls.map(([name]) => name), ['cancel', 'r2-delete', 'deleted']);
  assert.equal(result.status, 'cancelled');
});

test('Cron repair idempotently starts armed post Workflows after an arm crash window', async () => {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const { repairArmedPostWorkflows } = await import('../worker/src/index.js');
  const database = createPostDatabase();
  const d1 = new SqliteD1Database(database);
  const repository = new PostRepository(d1, () => '2026-08-31T00:00:00.000Z');
  await repository.createRevision('connection-1', postRevision({ mediaCount: 0, contentType: 'text' }));
  await repository.transition('connection-1', 'job-1', 1, 'ready', { eventId: 'ready' });
  await repository.armRevision('connection-1', 'job-1', 1, 'workflow-1');
  const calls = [];

  const count = await repairArmedPostWorkflows({
    OMELETTE_DB: d1,
    OMELETTE_POST_WORKFLOW: { createBatch: async (batch) => calls.push(batch) }
  });

  assert.equal(count, 1);
  assert.deepEqual(calls[0], [{
    id: 'workflow-1',
    params: { connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }
  }]);
  database.close();
});

test('post routes parse revision, media, arm, and cancel endpoints', async () => {
  const { matchPostRoute } = await import('../worker/src/post-routes.js');

  assert.deepEqual(matchPostRoute('/omelette/post-jobs/job-1/revisions/2'), {
    kind: 'revision', postJobId: 'job-1', scheduleRevision: 2
  });
  assert.deepEqual(matchPostRoute('/omelette/post-jobs/job-1/revisions/2/media/3'), {
    kind: 'media', postJobId: 'job-1', scheduleRevision: 2, mediaIndex: 3
  });
  assert.deepEqual(matchPostRoute('/omelette/post-jobs/job-1/revisions/2/arm'), {
    kind: 'arm', postJobId: 'job-1', scheduleRevision: 2
  });
  assert.deepEqual(matchPostRoute('/omelette/post-jobs/job-1/revisions/2/cancel'), {
    kind: 'cancel', postJobId: 'job-1', scheduleRevision: 2
  });
  assert.equal(matchPostRoute('/omelette/post-jobs/job-1/unknown'), null);
});

test('post revision route forwards authenticated JSON without leaking internals', async () => {
  const { handlePostRoute, matchPostRoute } = await import('../worker/src/post-routes.js');
  const calls = [];
  const request = new Request('https://worker.example/omelette/post-jobs/job-1/revisions/1', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pageId: 'page-1' })
  });

  const response = await handlePostRoute(request, 'connection-1', matchPostRoute(new URL(request.url).pathname), {
    putRevision: async (...args) => {
      calls.push(args);
      return { postJobId: 'job-1', status: 'receiving' };
    }
  });

  assert.equal(response.status, 200);
  assert.deepEqual(calls[0], ['connection-1', 'job-1', 1, { pageId: 'page-1' }]);
  assert.deepEqual(await response.json(), { ok: true, job: { postJobId: 'job-1', status: 'receiving' } });
});

test('post media route forwards binary body and integrity headers', async () => {
  const { handlePostRoute, matchPostRoute } = await import('../worker/src/post-routes.js');
  let received = null;
  const bytes = new Uint8Array([1, 2, 3]);
  const request = new Request('https://worker.example/omelette/post-jobs/job-1/revisions/1/media/0', {
    method: 'PUT',
    headers: { 'content-type': 'image/png', 'x-omelette-byte-size': '3', 'x-omelette-sha256': 'a'.repeat(64) },
    body: bytes
  });

  const response = await handlePostRoute(request, 'connection-1', matchPostRoute(new URL(request.url).pathname), {
    putMedia: async (...args) => {
      received = args;
      return { verified_at: 'now' };
    }
  });

  assert.equal(response.status, 200);
  assert.deepEqual(received.slice(0, 5), ['connection-1', 'job-1', 1, 0, received[4]]);
  assert.deepEqual([...received[4].body], [1, 2, 3]);
  assert.equal(received[4].mimeType, 'image/png');
  assert.equal(received[4].byteSize, 3);
  assert.equal(received[4].sha256, 'a'.repeat(64));
});

test('post arm route requires POST and returns the cloud safety state', async () => {
  const { handlePostRoute, matchPostRoute } = await import('../worker/src/post-routes.js');
  const url = 'https://worker.example/omelette/post-jobs/job-1/revisions/1/arm';
  const api = { arm: async () => ({ postJobId: 'job-1', status: 'armed', safeToClose: true }) };

  const response = await handlePostRoute(new Request(url, { method: 'POST' }), 'connection-1', matchPostRoute(new URL(url).pathname), api);
  const rejected = await handlePostRoute(new Request(url, { method: 'GET' }), 'connection-1', matchPostRoute(new URL(url).pathname), api);

  assert.equal(response.status, 200);
  assert.equal((await response.json()).job.safeToClose, true);
  assert.equal(rejected.status, 405);
});

test('post cancel route requires POST and returns the terminal revision', async () => {
  const { handlePostRoute, matchPostRoute } = await import('../worker/src/post-routes.js');
  const url = 'https://worker.example/omelette/post-jobs/job-1/revisions/1/cancel';
  const api = { cancel: async () => ({ postJobId: 'job-1', status: 'cancelled', safeToClose: false }) };

  const response = await handlePostRoute(new Request(url, { method: 'POST' }), 'connection-1', matchPostRoute(new URL(url).pathname), api);
  const rejected = await handlePostRoute(new Request(url, { method: 'GET' }), 'connection-1', matchPostRoute(new URL(url).pathname), api);

  assert.equal(response.status, 200);
  assert.equal((await response.json()).job.status, 'cancelled');
  assert.equal(rejected.status, 405);
});

test('Worker post routes require device authentication and encrypt stored text', async () => {
  const worker = (await import('../worker/src/index.js')).default;
  const { sha256Hex } = await import('../worker/src/security.js');
  const database = createPostDatabase();
  const connectionSecret = 'device-secret';
  database.prepare('UPDATE connections SET device_secret_hash = ? WHERE id = ?')
    .run(await sha256Hex(connectionSecret), 'connection-1');
  database.prepare(
    `INSERT INTO page_connections (
      connection_id, page_id, page_name, token_ciphertext, token_iv, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('connection-1', 'page-1', 'Page One', 'cipher', 'iv', 'now', 'now');
  const env = {
    OMELETTE_DB: new SqliteD1Database(database),
    OMELETTE_MEDIA_BUCKET: new FakeR2Bucket(),
    OMELETTE_POST_WORKFLOW: { create: async () => ({ id: 'workflow' }) },
    OMELETTE_CONTENT_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url')
  };
  const url = 'https://worker.example/omelette/post-jobs/job-1/revisions/1';
  const request = new Request(url, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${connectionSecret}`,
      'content-type': 'application/json',
      'x-omelette-connection': 'connection-1'
    },
    body: JSON.stringify({ ...postRevision(), caption: 'private caption', firstComment: 'private comment' })
  });

  const response = await worker.fetch(request, env, { waitUntil() {} });
  const unauthorized = await worker.fetch(new Request(url, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(postRevision())
  }), env, { waitUntil() {} });
  const stored = database.prepare('SELECT * FROM post_jobs WHERE post_job_id = ?').get('job-1');

  assert.equal(response.status, 200);
  assert.equal(unauthorized.status, 401);
  assert.notEqual(stored.caption_ciphertext, 'private caption');
  assert.notEqual(stored.comment_ciphertext, 'private comment');
  assert.equal(stored.caption_ciphertext.includes('private caption'), false);
  database.close();
});
