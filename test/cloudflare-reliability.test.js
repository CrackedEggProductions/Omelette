const test = require('node:test');
const assert = require('node:assert/strict');
const { SqliteD1Database, createDatabase } = require('./helpers/sqlite-d1');

const key = { connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 };
const args = Object.values(key);
const now = '2026-10-01T00:00:00.000Z';
const payload = {
  postJobId: 'job-1', scheduleRevision: 1, queueItemId: 'item-1', slotId: 'slot-1',
  scheduleLaneId: 'lane-1', pageId: 'page-1', categoryId: 'category-1', contentType: 'text', mediaCount: 0,
  scheduledAtUtc: now, timezone: 'Pacific/Auckland', localDate: '2026-10-01', localTime: '13:00',
  recurrenceWeekdays: [1, 3], caption: 'An exact caption', firstComment: ''
};

async function harness(t, overrides = {}) {
  const { PostRepository } = await import('../worker/src/post-repository.js');
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const database = createDatabase();
  t.after(() => database.close());
  const repository = new PostRepository(new SqliteD1Database(database), () => now);
  await repository.createRevision(key.connectionId, payload);
  database.exec("UPDATE post_jobs SET status = 'waiting', workflow_instance_id = 'workflow-1'");
  let writes = 0;
  const meta = {
    publishedPosts: async () => ({ data: [] }),
    publishTextPost: async () => { writes += 1; throw new Error('network reset after acceptance'); },
    ...overrides
  };
  const runner = new PostWorkflowRunner({ repository, mediaStore: {}, decryptContent: async () => '',
    decryptPageToken: async () => 'fake', metaClientFactory: () => meta, now: () => Date.parse(now) });
  return { database, repository, runner, meta, writes: () => writes,
    load: () => repository.getRevision(...args), attempt: async () => runner.attempt(await repository.getRevision(...args), key) };
}

test('O3 uncertainty survives lookup failure, empty results and a restarted runner', async (t) => {
  const h = await harness(t);
  await h.attempt();
  h.meta.publishedPosts = async () => { throw new Error('network lookup timeout'); };
  await h.attempt();
  h.meta.publishedPosts = async () => ({ data: [] });
  await h.attempt();
  assert.equal(h.writes(), 1);
  assert.equal((await h.load()).status, 'reconciling');
  assert.equal((await h.load()).publish_write_ambiguous, 1);
});

test('O3 pre-write claim survives a crash and excludes a competing invocation', async (t) => {
  const h = await harness(t);
  const claims = await Promise.allSettled([
    h.repository.beginPublishing(...args, { leaseOwner: 'same-workflow' }),
    h.repository.beginPublishing(...args, { leaseOwner: 'same-workflow' })
  ]);
  assert.equal(claims.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal((await h.load()).publish_write_ambiguous, 1);
  h.database.exec("UPDATE post_jobs SET lease_until = '2026-09-30T00:00:00.000Z'");
  await h.repository.recoverStalePublishing(...args);
  await h.attempt();
  assert.equal(h.writes(), 0);
});

test('O3 a bare server failure remains uncertain while explicit rejection can retry', async (t) => {
  const h = await harness(t, { publishTextPost: async () => { throw Object.assign(new Error('Server unavailable'), { statusCode: 503 }); } });
  assert.equal((await h.attempt()).status, 'reconciling');
  await assert.rejects(h.repository.beginPublishing(...args, { leaseOwner: 'retry' }), /cannot begin/);
  const rejected = await harness(t, { publishTextPost: async () => { throw Object.assign(new Error('Rate limited'), { statusCode: 429, graphCode: 4, hasGraphError: true }); } });
  assert.equal((await rejected.attempt()).status, 'retrying');
  assert.equal((await rejected.load()).publish_write_ambiguous, 0);
  assert.equal((await rejected.repository.beginPublishing(...args, { leaseOwner: 'retry' })).status, 'publishing');
});

test('O3 acceptance followed by receipt-storage failure never grants another write', async (t) => {
  let writes = 0;
  const h = await harness(t, { publishTextPost: async () => { writes += 1; return { id: 'live-1' }; } });
  const markLive = h.repository.markLive.bind(h.repository);
  h.repository.markLive = async () => { throw new Error('Database disconnected after acceptance'); };
  await assert.rejects(h.attempt(), /Database disconnected/);
  assert.equal((await h.load()).publish_write_ambiguous, 1);
  h.repository.markLive = markLive;
  h.database.exec("UPDATE post_jobs SET lease_until = '2026-09-30T00:00:00.000Z'");
  await h.repository.recoverStalePublishing(...args);
  await h.attempt();
  assert.equal(writes, 1);
});

test('publish claim and event roll back together if the event cannot be persisted', async (t) => {
  const h = await harness(t);
  h.database.exec("CREATE TRIGGER reject_claim BEFORE INSERT ON post_job_events BEGIN SELECT RAISE(ABORT, 'event unavailable'); END");
  await assert.rejects(h.repository.beginPublishing(...args, { leaseOwner: 'workflow' }), /event unavailable/);
  assert.equal((await h.load()).status, 'waiting');
  assert.equal((await h.load()).publish_write_ambiguous, 0);
});

test('O6 cancellation racing publication leaves exactly one owner and matching events', async (t) => {
  const h = await harness(t);
  const outcomes = await Promise.allSettled([
    h.repository.beginPublishing(...args, { leaseOwner: 'workflow' }), h.repository.cancelRevision(...args)
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const job = await h.load();
  assert.equal(h.database.prepare('SELECT COUNT(*) AS n FROM post_job_events').get().n, 1);
  assert.equal(['cancelled', 'publishing'].includes(job.status), true);
});

test('O6 an untouched job can cancel but uncertain older revisions cannot be superseded', async (t) => {
  const safe = await harness(t);
  assert.equal((await safe.repository.cancelRevision(...args)).status, 'cancelled');
  const h = await harness(t);
  await h.attempt();
  await h.repository.createRevision('connection-1', { ...payload, scheduleRevision: 2 });
  await h.repository.transition('connection-1', 'job-1', 2, 'ready', { eventId: 'ready-2' });
  await assert.rejects(h.repository.armRevision('connection-1', 'job-1', 2, 'workflow-2'), /cannot be superseded/);
  assert.equal((await h.load()).status, 'reconciling');
});

test('O5 existing publication recovers from waiting and retrying without broadening generic transitions', async (t) => {
  const h = await harness(t, { publishedPosts: async () => ({ data: [{ id: 'live-1', message: 'An exact caption', created_time: now }] }) });
  h.database.exec("UPDATE post_jobs SET caption_ciphertext = 'fake'");
  h.runner.decryptContent = async () => payload.caption;
  assert.equal((await h.attempt()).status, 'live');
  assert.equal((await h.load()).published_at, now, 'Recovery preserves the provider created_time');
  h.database.exec("UPDATE post_jobs SET status = 'retrying'");
  assert.equal((await h.runner.finish(await h.load(), key)).status, 'completed');
  assert.equal((await h.load()).meta_post_id, 'live-1');
  const { canTransitionPostJob } = await import('../worker/src/post-job.js');
  assert.equal(canTransitionPostJob('receiving', 'live'), false);
  assert.equal(h.writes(), 0);
});

test('O6 cancellation refuses receipts and durable uncertainty but permits an untouched job', async (t) => {
  const h = await harness(t);
  h.database.exec("UPDATE post_jobs SET status = 'retrying', meta_post_id = 'live-1'");
  await assert.rejects(h.repository.cancelRevision(...args), /cannot be cancelled/i);
  h.database.exec("UPDATE post_jobs SET meta_post_id = '', status = 'waiting'");
  await h.attempt();
  h.database.exec("UPDATE post_jobs SET status = 'retrying'");
  await assert.rejects(h.repository.cancelRevision(...args), /cannot be cancelled/i);
});

test('O7 actual randomized encryption remains idempotent for simultaneous equivalent PUTs', async (t) => {
  const h = await harness(t);
  const { PostApi } = await import('../worker/src/post-api.js');
  const { encryptToken, decryptToken, hmacSha256Hex } = await import('../worker/src/security.js');
  const secret = Buffer.alloc(32, 9).toString('base64url');
  const encryptionIvs = [];
  const api = new PostApi({ pageRepository: { pageBelongsToConnection: async () => true }, postRepository: h.repository,
    encryptContent: async (text) => { const encrypted = await encryptToken(text, secret); encryptionIvs.push(encrypted.iv); return encrypted; },
    decryptContent: (text, iv) => decryptToken(text, iv, secret),
    fingerprintContent: (text) => hmacSha256Hex(secret, text) });
  const put = (changes = {}) => api.putRevision('connection-1', 'encrypted-job', 1,
    { ...payload, postJobId: 'encrypted-job', ...changes });
  const responses = await Promise.all([put(), put(), put()]);
  assert.equal(responses.length, 3);
  assert.equal(new Set(encryptionIvs).size, 3, 'Equivalent request encryption must still use fresh random IVs');
  const original = await h.repository.getRevision('connection-1', 'encrypted-job', 1);
  await put();
  assert.equal((await h.repository.getRevision('connection-1', 'encrypted-job', 1)).caption_iv, original.caption_iv);
  for (const changes of [{ caption: 'changed' }, { firstComment: 'changed' }, { slotId: 'slot-2' },
    { pageId: 'page-2' }, { categoryId: 'category-2' }, { scheduleLaneId: 'lane-2' },
    { recurrenceWeekdays: [3, 1] }, { scheduledAtUtc: '2026-10-02T00:00:00.000Z' },
    { queueItemId: 'item-2' }, { contentType: 'image' }, { mediaCount: 1 }, { timezone: 'UTC' },
    { localDate: '2026-10-02' }, { localTime: '14:00' }]) {
    await assert.rejects(put(changes), /conflict/i);
  }
  h.database.exec("UPDATE post_jobs SET content_fingerprint = '' WHERE post_job_id = 'encrypted-job'");
  await put();
  const backfilled = await h.repository.getRevision('connection-1', 'encrypted-job', 1);
  assert.match(backfilled.content_fingerprint, /^v1:/);
  assert.equal(backfilled.caption_ciphertext, original.caption_ciphertext);
  h.database.exec("UPDATE post_jobs SET status = 'completed', meta_post_id = 'live-id', caption_ciphertext = '', caption_iv = '' WHERE post_job_id = 'encrypted-job'");
  assert.equal((await put()).metaPostId, 'live-id');
  h.database.exec("UPDATE post_jobs SET content_fingerprint = '' WHERE post_job_id = 'encrypted-job'");
  await assert.rejects(put(), /erased content cannot be verified/);
  assert.equal((await h.repository.getRevision('connection-1', 'encrypted-job', 1)).meta_post_id, 'live-id');
});

test('O17 standalone comment receipt survives delayed visibility, lookup errors and restart', async (t) => {
  const { D1Repository } = await import('../worker/src/repository.js');
  const { CommentReconciler } = await import('../worker/src/reconciler.js');
  const database = createDatabase();
  t.after(() => database.close());
  const repository = new D1Repository(new SqliteD1Database(database), () => now);
  await repository.upsertPage({ connectionId: 'connection-1', pageId: 'page-1', pageName: 'Test', ciphertext: 'fake', iv: 'fake' });
  await repository.upsertJob('connection-1', { commentJobId: 'comment-job', pageId: 'page-1',
    scheduledPostId: 'live-1', scheduledPublishTime: Date.parse(now) / 1000, commentText: 'First comment' });
  let writes = 0;
  let visible = false;
  let failLookup = false;
  const fetchImpl = async (url, options) => {
    if (options.method === 'POST') { writes += 1; return Response.json({ id: 'comment-1' }); }
    if (url.includes('/live-1?')) return Response.json({ id: 'live-1', is_published: true });
    if (failLookup) throw new Error('network timeout');
    if (url.includes('/comments?')) return Response.json({ data: [] });
    if (url.includes('/comment-1?')) return Response.json(visible
      ? { id: 'comment-1', message: 'First comment', from: { id: 'page-1' } }
      : { error: { message: 'Not visible' } }, { status: visible ? 200 : 404 });
    throw new Error('Unexpected request');
  };
  const run = async () => new CommentReconciler({ repository, decryptPageToken: async () => 'fake', fetchImpl,
    now: () => Date.parse(now) }).run(await repository.getJob('connection-1', 'comment-job'));
  await run();
  failLookup = true;
  await run();
  failLookup = false;
  await run();
  assert.equal(writes, 1);
  assert.equal((await repository.getJob('connection-1', 'comment-job')).published_comment_id, 'comment-1');
  visible = true;
  await run();
  assert.equal((await repository.getJob('connection-1', 'comment-job')).status, 'completed');
});

test('O7 conflicting media identity is rejected before overwriting stored bytes', async (t) => {
  const { PostApi } = await import('../worker/src/post-api.js');
  const h = await harness(t);
  h.database.exec("UPDATE post_jobs SET status = 'receiving', content_type = 'multi-image', media_count = 2");
  let puts = 0;
  const api = new PostApi({ postRepository: h.repository, mediaStore: {
    put: async (input) => { puts += 1; return {
      r2Key: `connections/connection-1/posts/job-1/revisions/1/media/${input.mediaIndex}`,
      sha256: input.expectedSha256, byteSize: input.expectedByteSize, mimeType: input.mimeType
    }; }
  } });
  const media = { body: new Uint8Array([1]), sha256: 'a'.repeat(64), byteSize: 1, mimeType: 'image/png' };
  await api.putMedia(...args, 0, media);
  await api.putMedia(...args, 1, { ...media, sha256: 'b'.repeat(64) });
  await api.putMedia(...args, 0, media);
  assert.equal(puts, 2);
  await assert.rejects(api.putMedia(...args, 0, { ...media, sha256: 'b'.repeat(64) }), /conflict/);
  await assert.rejects(api.putMedia(...args, 2, media), /outside/);
  assert.equal(puts, 2);
  assert.deepEqual((await h.repository.listMedia(...args)).map((entry) => entry.sha256), ['a'.repeat(64), 'b'.repeat(64)]);
});

test('hosted comment receipt and write claim survive cleanup and process loss', async (t) => {
  const h = await harness(t);
  h.database.exec("UPDATE post_jobs SET status = 'live', meta_post_id = 'live-1', comment_ciphertext = 'encrypted'");
  h.runner.decryptContent = async () => 'First comment';
  h.meta.comments = async () => ({ data: [] });
  let comments = 0;
  let visible = false;
  h.meta.createComment = async () => { comments += 1; return { id: 'comment-1' }; };
  h.meta.lookupComment = async () => visible ? { id: 'comment-1', message: 'First comment', from: { id: 'page-1' } } : null;
  await h.runner.finish(await h.load(), key);
  assert.equal((await h.load()).meta_comment_id, 'comment-1');
  await h.runner.finish(await h.load(), key);
  assert.equal(comments, 1);
  visible = true;
  assert.equal((await h.runner.finish(await h.load(), key)).status, 'completed');
  assert.equal(comments, 1);
});

test('additive migration preserves old receipts, ciphertext and events and holds legacy uncertainty', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const read = (name) => fs.readFileSync(path.resolve(__dirname, '../worker/migrations', name), 'utf8');
  database.exec(read('0001_initial.sql'));
  database.exec(read('0002_post_jobs.sql'));
  database.exec("INSERT INTO connections VALUES ('connection-1', 'fake', 'created', 'updated', NULL)");
  database.exec(`INSERT INTO post_jobs (connection_id, post_job_id, schedule_revision, slot_id, schedule_lane_id,
    page_id, content_type, scheduled_at_utc, timezone, local_date, local_time, created_at, updated_at,
    status, attempt_count, caption_ciphertext, caption_iv, meta_post_id)
    VALUES ('connection-1', 'legacy', 1, 'slot', 'lane', 'page', 'text', 'date', 'UTC', 'date', 'time',
      'created', 'updated', 'retrying', 1, 'keep-cipher', 'keep-iv', ''),
      ('connection-1', 'live', 1, 'slot2', 'lane', 'page', 'text', 'date', 'UTC', 'date', 'time',
      'created', 'updated', 'completed', 1, '', '', 'live-id')`);
  database.exec("INSERT INTO post_job_events (event_id, connection_id, post_job_id, schedule_revision, to_status, created_at) VALUES ('event', 'connection-1', 'legacy', 1, 'retrying', 'created')");
  database.exec(read('0003_publish_receipts.sql'));
  const legacy = database.prepare("SELECT * FROM post_jobs WHERE post_job_id = 'legacy'").get();
  assert.equal(legacy.caption_ciphertext, 'keep-cipher');
  assert.equal(legacy.caption_iv, 'keep-iv');
  assert.equal(legacy.publish_write_ambiguous, 1);
  const live = database.prepare("SELECT * FROM post_jobs WHERE post_job_id = 'live'").get();
  assert.equal(live.meta_post_id, 'live-id');
  assert.equal(live.published_at, null, 'Cleanup completion must not invent a publication timestamp');
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM post_job_events').get().n, 1);
});

test('cascade refuses every selected live or uncertain job and rolls back a publication race', async (t) => {
  const h = await harness(t);
  await h.repository.createRevision('connection-1', { ...payload, postJobId: 'later',
    scheduledAtUtc: '2026-10-02T00:00:00.000Z', localDate: '2026-10-02' });
  h.database.exec("UPDATE post_jobs SET status = 'retrying'; UPDATE post_jobs SET meta_post_id = 'live-1' WHERE post_job_id = 'later'");
  await assert.rejects(h.repository.cascadeRetryExhaustion(...args), /cannot be shifted safely/);
  h.database.exec("UPDATE post_jobs SET meta_post_id = '', publish_write_ambiguous = 1 WHERE post_job_id = 'later'");
  await assert.rejects(h.repository.cascadeRetryExhaustion(...args), /cannot be shifted safely/);
  for (const status of ['publishing', 'live', 'completed']) {
    h.database.prepare("UPDATE post_jobs SET status = ?, publish_write_ambiguous = 0 WHERE post_job_id = 'later'").run(status);
    await assert.rejects(h.repository.cascadeRetryExhaustion(...args), /cannot be shifted safely/);
  }
  h.database.exec("UPDATE post_jobs SET status = 'waiting', publish_write_ambiguous = 0 WHERE post_job_id = 'later'");
  const batch = h.repository.database.batch.bind(h.repository.database);
  let race = true;
  h.repository.database.batch = async (statements) => {
    if (race) {
      race = false;
      await h.repository.beginPublishing('connection-1', 'later', 1, { leaseOwner: 'competing-workflow' });
    }
    return batch(statements);
  };
  await assert.rejects(h.repository.cascadeRetryExhaustion(...args), /NOT NULL/);
  assert.equal((await h.load()).status, 'retrying');
  assert.equal((await h.load()).scheduled_at_utc, now);
  assert.equal((await h.repository.getRevision('connection-1', 'later', 1)).status, 'publishing');
  assert.equal(h.database.prepare("SELECT COUNT(*) AS n FROM post_job_events WHERE error_class = 'lane-cascade'").get().n, 0);
  h.database.exec("UPDATE post_jobs SET status = 'waiting', publish_write_ambiguous = 0 WHERE post_job_id = 'later'");
  h.repository.database.batch = async (statements) => {
    await h.repository.createRevision('connection-1', { ...payload, postJobId: 'inserted-during-cascade',
      scheduledAtUtc: '2026-10-03T00:00:00.000Z', localDate: '2026-10-03' });
    return batch(statements);
  };
  await assert.rejects(h.repository.cascadeRetryExhaustion(...args), /NOT NULL/);
  assert.equal((await h.load()).scheduled_at_utc, now);
});

test('standalone comment uncertainty survives process loss and retention keeps receipts', async (t) => {
  const { D1Repository } = await import('../worker/src/repository.js');
  const { CommentReconciler } = await import('../worker/src/reconciler.js');
  const database = createDatabase();
  t.after(() => database.close());
  const repository = new D1Repository(new SqliteD1Database(database), () => now);
  await repository.upsertPage({ connectionId: 'connection-1', pageId: 'page-1', pageName: 'Test', ciphertext: 'fake', iv: 'fake' });
  const input = { commentJobId: 'uncertain', pageId: 'page-1', scheduledPostId: 'live-1',
    scheduledPublishTime: Date.parse(now) / 1000, commentText: 'First comment' };
  await repository.upsertJob('connection-1', input);
  let writes = 0;
  const fetchImpl = async (url, options) => {
    if (options.method === 'POST') { writes += 1; throw new Error('network reset after acceptance'); }
    if (url.includes('/live-1?')) return Response.json({ id: 'live-1', is_published: true });
    return Response.json({ data: [] });
  };
  for (let i = 0; i < 3; i += 1) {
    await new CommentReconciler({ repository, decryptPageToken: async () => 'fake', fetchImpl,
      now: () => Date.parse(now) }).run(await repository.getJob('connection-1', 'uncertain'));
  }
  assert.equal(writes, 1);
  await repository.upsertJob('connection-1', { ...input, commentText: 'Changed during uncertainty' });
  assert.equal((await repository.getJob('connection-1', 'uncertain')).comment_text, 'First comment');
  await repository.upsertJob('connection-1', { ...input, commentJobId: 'completed' });
  await repository.complete({ comment_job_id: 'completed' }, 'live-1', 'comment-1');
  database.exec("UPDATE comment_jobs SET updated_at = '2020-01-01T00:00:00.000Z'; UPDATE comment_jobs SET status = 'failed-needs-attention' WHERE comment_job_id = 'uncertain'");
  await repository.cleanup();
  assert.equal((await repository.getJob('connection-1', 'uncertain')).comment_write_ambiguous, 1);
  assert.equal((await repository.getJob('connection-1', 'completed')).published_comment_id, 'comment-1');
  await repository.retry({ comment_job_id: 'completed' }, 'Stale runner', now);
  assert.equal((await repository.getJob('connection-1', 'completed')).status, 'completed');
});

test('Worker refuses hosted publication against a schema missing durable receipt columns', async (t) => {
  const { requireReceiptSchema } = await import('../worker/src/post-repository.js');
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  await assert.rejects(requireReceiptSchema(new SqliteD1Database(database)), { code: 'OMELETTE_SCHEMA_REQUIRED', statusCode: 503 });
});

test('accepted post and hosted comment followed by 408 or unstructured 4xx never replay', async (t) => {
  for (const statusCode of [408, 400, 429]) {
    let writes = 0;
    const h = await harness(t, { publishTextPost: async () => {
      writes += 1;
      throw Object.assign(new Error('Intermediary response after acceptance'), { statusCode });
    } });
    await h.attempt();
    await h.attempt();
    assert.equal(writes, 1, `post HTTP ${statusCode}`);
    assert.equal((await h.load()).publish_write_ambiguous, 1);
    h.database.exec("UPDATE post_jobs SET status = 'live', meta_post_id = 'live-1', comment_ciphertext = 'fake'");
    h.runner.decryptContent = async () => 'Comment';
    let comments = 0;
    h.meta.comments = async () => ({ data: [] });
    h.meta.createComment = async () => {
      comments += 1;
      throw Object.assign(new Error('Intermediary response after acceptance'), { statusCode });
    };
    await h.runner.finish(await h.load(), key);
    await h.runner.finish(await h.load(), key);
    assert.equal(comments, 1, `hosted comment HTTP ${statusCode}`);
    assert.equal((await h.load()).comment_write_ambiguous, 1);
  }
});

test('standalone comments preserve uncertainty after accepted-write 408 and unstructured 4xx', async (t) => {
  const { D1Repository } = await import('../worker/src/repository.js');
  const { CommentReconciler } = await import('../worker/src/reconciler.js');
  for (const status of [408, 400, 429]) {
    const database = createDatabase();
    t.after(() => database.close());
    const repository = new D1Repository(new SqliteD1Database(database), () => now);
    await repository.upsertPage({ connectionId: 'connection-1', pageId: 'page-1', pageName: 'Test', ciphertext: 'fake', iv: 'fake' });
    await repository.upsertJob('connection-1', { commentJobId: 'uncertain', pageId: 'page-1', scheduledPostId: 'live-1',
      scheduledPublishTime: Date.parse(now) / 1000, commentText: 'Comment' });
    let writes = 0;
    const fetchImpl = async (url, options) => {
      if (options.method === 'POST') {
        writes += 1;
        return Response.json(status === 408 ? { error: { code: 2, message: 'Timeout' } } : {}, { status });
      }
      if (url.includes('/live-1?')) return Response.json({ id: 'live-1', is_published: true });
      return Response.json({ data: [] });
    };
    for (let i = 0; i < 3; i += 1) {
      await new CommentReconciler({ repository, decryptPageToken: async () => 'fake', fetchImpl,
        now: () => Date.parse(now) }).run(await repository.getJob('connection-1', 'uncertain'));
    }
    assert.equal(writes, 1, `standalone comment HTTP ${status}`);
    assert.equal((await repository.getJob('connection-1', 'uncertain')).comment_write_ambiguous, 1);
  }
});
