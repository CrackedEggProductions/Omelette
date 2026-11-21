const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const workerRoot = path.resolve(__dirname, '../worker');

test('Worker health reports readiness without exposing secret values', async () => {
  const worker = (await import('../worker/src/index.js')).default;
  const env = {
    OMELETTE_DB: { prepare: () => ({ all: async () => ({ results: [] }) }) }, OMELETTE_AUTH_HANDOFF: {}, OMELETTE_MEDIA_BUCKET: {}, OMELETTE_POST_WORKFLOW: {},
    META_APP_ID: 'public-app-id', META_REDIRECT_URI: 'https://worker.example/omelette/auth/callback',
    META_APP_SECRET: 'do-not-return-app-secret', META_WEBHOOK_VERIFY_TOKEN: 'do-not-return-webhook-token',
    OMELETTE_TOKEN_ENCRYPTION_KEY: 'do-not-return-token-key',
    OMELETTE_CONTENT_ENCRYPTION_KEY: 'do-not-return-content-key'
  };

  const response = await worker.fetch(new Request('https://worker.example/omelette/auth/health'), env, {});
  const payload = await response.json();
  const serialized = JSON.stringify(payload);

  assert.equal(payload.ok, true);
  assert.equal(payload.ready, true);
  assert.deepEqual(payload.bindings, { d1: true, kv: true, r2: true, workflow: true });
  assert.equal(payload.configuration.metaAppId, true);
  assert.equal(serialized.includes('do-not-return'), false);
});

const { SqliteD1Database } = require('./helpers/sqlite-d1');

test('worker validates Meta signatures and rejects altered payloads', async () => {
  const { hmacSha256Hex, verifyWebhookSignature } = await import('../worker/src/security.js');
  const body = new TextEncoder().encode('{"object":"page"}');
  const signature = await hmacSha256Hex('app-secret', body);

  assert.equal(await verifyWebhookSignature(body, `sha256=${signature}`, 'app-secret'), true);
  assert.equal(await verifyWebhookSignature(body, `sha256=${signature.slice(0, -1)}0`, 'app-secret'), false);
  assert.equal(await verifyWebhookSignature(body, '', 'app-secret'), false);
});

test('worker extracts Page feed publications and ignores unrelated changes', async () => {
  const { extractFeedPublications } = await import('../worker/src/reconciler.js');
  const publications = extractFeedPublications({
    entry: [{
      id: 'page-1',
      changes: [
        { field: 'feed', value: { post_id: 'page-1_post-1' } },
        { field: 'messages', value: { post_id: 'ignored' } }
      ]
    }]
  });

  assert.deepEqual(publications, [{ pageId: 'page-1', postId: 'page-1_post-1' }]);
});

test('worker selects only canonical published posts and exact Page comments', async () => {
  const { matchesPageComment, selectPublishedPost } = await import('../worker/src/reconciler.js');
  const job = {
    page_id: 'page-1',
    scheduled_object_id: 'photo-1',
    post_message: 'Scheduled post',
    comment_text: 'Promo comment'
  };
  const post = selectPublishedPost([
    { id: 'scheduled', is_published: false, message: 'Scheduled post' },
    { id: 'page-1_post-1', is_published: true, attachments: { data: [{ target: { id: 'photo-1' } }] } }
  ], job);

  assert.equal(post.id, 'page-1_post-1');
  assert.equal(matchesPageComment({ id: 'c1', message: 'Promo comment', from: { id: 'page-1' } }, job), true);
  assert.equal(matchesPageComment({ id: 'c2', message: 'Promo comment', from: { id: 'other-page' } }, job), false);
});

test('worker failure classification separates reconnect, retry, and terminal states', async () => {
  const { classifyFailure, retryWindowExpired } = await import('../worker/src/reconciler.js');

  assert.equal(classifyFailure({ graphCode: 190 }), 'reconnect-required');
  assert.equal(classifyFailure({ statusCode: 503 }), 'retrying');
  assert.equal(classifyFailure({ statusCode: 400, message: 'Invalid post ID' }), 'failed-needs-attention');
  assert.equal(retryWindowExpired({ created_at: '2026-08-27T00:00:00.000Z' }, Date.parse('2026-08-28T00:00:00.000Z')), true);
});

test('worker reconciler completes from an existing comment without creating another', async () => {
  const { CommentReconciler } = await import('../worker/src/reconciler.js');
  const calls = [];
  const repository = {
    getJob: async () => null,
    claimCommentWrite: async () => true,
    recordCommentReceipt: async () => {},
    rejectCommentWrite: async () => {},
    getPageToken: async () => ({ token_ciphertext: 'cipher', token_iv: 'iv' }),
    markPublished: async (_job, postId) => calls.push(['published', postId]),
    complete: async (_job, postId, commentId) => calls.push(['complete', postId, commentId]),
    retry: async () => calls.push(['retry']),
    fail: async () => calls.push(['fail'])
  };
  const fetchImpl = async (url, options = {}) => {
    assert.notEqual(options.method, 'POST');
    if (url.includes('/page-1_post-1?')) {
      return new Response(JSON.stringify({ id: 'page-1_post-1', is_published: true }), { status: 200 });
    }
    if (url.includes('/page-1_post-1/comments?')) {
      return new Response(JSON.stringify({
        data: [{ id: 'comment-1', message: 'Promo comment', from: { id: 'page-1' } }]
      }), { status: 200 });
    }
    throw new Error(`Unexpected Meta URL: ${url}`);
  };
  const reconciler = new CommentReconciler({ repository, decryptPageToken: async () => 'page-token', fetchImpl });

  await reconciler.run({
    comment_job_id: 'job-1',
    connection_id: 'connection-1',
    page_id: 'page-1',
    scheduled_post_id: 'page-1_post-1',
    comment_text: 'Promo comment',
    attempt_count: 0
  });

  assert.deepEqual(calls, [
    ['published', 'page-1_post-1'],
    ['complete', 'page-1_post-1', 'comment-1']
  ]);
});

test('worker reconciles after delayed comment readback instead of posting twice', async () => {
  const { CommentReconciler } = await import('../worker/src/reconciler.js');
  const calls = [];
  let postCount = 0;
  const repository = {
    getJob: async () => null,
    claimCommentWrite: async () => true,
    recordCommentReceipt: async () => {},
    rejectCommentWrite: async () => {},
    getPageToken: async () => ({ token_ciphertext: 'cipher', token_iv: 'iv' }),
    markPublished: async (_job, postId) => calls.push(['published', postId]),
    complete: async () => calls.push(['complete']),
    retry: async (_job, message) => calls.push(['retry', message]),
    fail: async () => calls.push(['fail'])
  };
  const fetchImpl = async (url, options = {}) => {
    if (url.includes('/page-1_post-1?')) return new Response(JSON.stringify({ id: 'page-1_post-1', is_published: true }), { status: 200 });
    if (url.includes('/page-1_post-1/comments?')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    if (url.includes('/page-1_post-1/comments') && options.method === 'POST') {
      postCount += 1;
      return new Response(JSON.stringify({ id: 'comment-new' }), { status: 200 });
    }
    if (url.includes('/comment-new?')) return new Response(JSON.stringify({ error: { message: 'Not ready', code: 100 } }), { status: 404 });
    throw new Error(`Unexpected Meta URL: ${url}`);
  };
  const reconciler = new CommentReconciler({ repository, decryptPageToken: async () => 'page-token', fetchImpl });

  await reconciler.run({
    comment_job_id: 'job-1', connection_id: 'connection-1', page_id: 'page-1',
    scheduled_post_id: 'page-1_post-1', comment_text: 'Promo comment', attempt_count: 0,
    created_at: new Date().toISOString()
  });

  assert.equal(postCount, 1);
  assert.equal(calls.some(([name]) => name === 'complete'), false);
  assert.equal(calls.some(([name]) => name === 'retry'), true);
  assert.equal(calls.some(([name]) => name === 'fail'), false);
});

test('worker job views omit stored comment text and credentials', async () => {
  const { publicJob } = await import('../worker/src/repository.js');
  const view = publicJob({
    comment_job_id: 'job-1',
    page_id: 'page-1',
    status: 'waiting-for-publication',
    comment_text: 'Do not return this',
    token_ciphertext: 'Do not return this either'
  });

  assert.equal(view.commentJobId, 'job-1');
  assert.equal(Object.hasOwn(view, 'comment_text'), false);
  assert.equal(Object.hasOwn(view, 'token_ciphertext'), false);
});

test('D1 migration is idempotent and creates the required constraints', () => {
  const migration = fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');

  database.exec(migration);
  database.exec(migration);
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);

  assert.deepEqual(tables, ['comment_jobs', 'connections', 'page_connections', 'webhook_receipts']);
  database.close();
});

test('D1 retention clears old text once without rewriting already-cleared jobs', async () => {
  const { D1Repository } = await import('../worker/src/repository.js');
  const database = new DatabaseSync(':memory:');
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0002_post_jobs.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0003_publish_receipts.sql'), 'utf8'));
  const repository = new D1Repository(new SqliteD1Database(database));
  try {
    await repository.createConnection({ id: 'connection-1', secretHash: 'hash' });
    const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
    const insert = database.prepare(`INSERT INTO comment_jobs
      (comment_job_id, connection_id, page_id, status, comment_text, post_message, created_at, updated_at)
      VALUES (?, 'connection-1', 'page-1', ?, ?, ?, ?, ?)`);
    const terminal = ['completed', 'failed-needs-attention', 'reconnect-required', 'cancelled'];
    for (const status of terminal) {
      insert.run(status, status, 'comment', 'post', daysAgo(8), daysAgo(8));
    }
    insert.run('already-cleared', 'completed', '', '', daysAgo(8), daysAgo(8));
    insert.run('post-only', 'completed', '', 'post', daysAgo(8), daysAgo(8));
    insert.run('comment-only', 'completed', 'comment', '', daysAgo(8), daysAgo(8));
    insert.run('active', 'retrying', 'comment', 'post', daysAgo(8), daysAgo(8));
    insert.run('recent', 'completed', 'comment', 'post', daysAgo(1), daysAgo(1));
    insert.run('expired', 'completed', '', '', daysAgo(31), daysAgo(31));
    database.prepare('INSERT INTO webhook_receipts VALUES (?, ?)').run('old', daysAgo(8));
    database.prepare('INSERT INTO webhook_receipts VALUES (?, ?)').run('recent', daysAgo(1));
    const changes = () => database.prepare('SELECT total_changes() AS count').get().count;
    const before = changes();

    await repository.cleanup();

    assert.equal(changes() - before, 8, 'six text clearances and two expired record deletions');
    for (const id of [...terminal, 'already-cleared', 'post-only', 'comment-only']) {
      const job = await repository.getJob('connection-1', id);
      assert.equal(job.comment_text, '');
      assert.equal(job.post_message, '');
    }
    for (const id of ['active', 'recent']) {
      const job = await repository.getJob('connection-1', id);
      assert.equal(job.comment_text, 'comment');
      assert.equal(job.post_message, 'post');
    }
    assert.equal(await repository.getJob('connection-1', 'expired'), null);
    assert.deepEqual(database.prepare('SELECT fingerprint FROM webhook_receipts').all().map((row) => row.fingerprint), ['recent']);
    const after = changes();
    await repository.cleanup();
    assert.equal(changes(), after, 'repeated retention must make zero row changes');
  } finally {
    database.close();
  }
});

test('D1 comment jobs upsert idempotently and remain dormant until publication time', async () => {
  const { D1Repository } = await import('../worker/src/repository.js');
  const migration = fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');
  database.exec(migration);
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0002_post_jobs.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0003_publish_receipts.sql'), 'utf8'));
  const now = '2026-08-28T00:00:00.000Z';
  const repository = new D1Repository(new SqliteD1Database(database), () => now);
  await repository.createConnection({ id: 'connection-1', secretHash: 'hash' });
  await repository.upsertPage({
    connectionId: 'connection-1', pageId: 'page-1', pageName: 'Page One', ciphertext: 'cipher', iv: 'iv'
  });
  await repository.upsertPage({
    connectionId: 'connection-1', pageId: 'page-2', pageName: 'Page Two', ciphertext: 'cipher-2', iv: 'iv-2'
  });
  const scheduledPublishTime = Math.floor(Date.parse('2026-08-28T01:00:00.000Z') / 1000);
  const job = {
    commentJobId: 'job-1', queueItemId: 'item-1', pageId: 'page-1',
    scheduledPublishTime, scheduledPostId: 'page-1_post-1', commentText: 'Promo comment'
  };

  await repository.upsertJob('connection-1', job);
  await repository.upsertJob('connection-1', job);
  const stored = await repository.getJob('connection-1', 'job-1');

  assert.equal(stored.next_attempt_at, '2026-08-28T01:00:00.000Z');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM comment_jobs').get().count, 1);
  assert.deepEqual(await repository.leaseDueJobs(), []);
  await repository.retainPages('connection-1', ['page-1']);
  assert.deepEqual(
    database.prepare('SELECT page_id FROM page_connections ORDER BY page_id').all().map((row) => row.page_id),
    ['page-1']
  );
  database.close();
});

test('OAuth callback stores available Pages without subscribing before selection', async () => {
  const { handleMetaCallback } = await import('../worker/src/index.js');
  const migration = fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');
  database.exec(migration);
  const handoffs = [];
  const env = {
    META_APP_ID: 'app-id', META_APP_SECRET: 'app-secret',
    META_REDIRECT_URI: 'https://worker.example/omelette/auth/callback',
    META_WEBHOOK_VERIFY_TOKEN: 'verify-token',
    OMELETTE_AUTH_HANDOFF: { put: async (...args) => handoffs.push(args) },
    OMELETTE_DB: new SqliteD1Database(database),
    OMELETTE_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64url')
  };
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const target = new URL(url);
    assert.equal(target.pathname.includes('subscribed_apps'), false, 'OAuth callback subscribed a Page before selection');
    if (target.pathname.endsWith('/oauth/access_token')) {
      return new Response(JSON.stringify({ access_token: 'user-token', expires_in: 3600 }), { status: 200 });
    }
    if (target.pathname.endsWith('/me/accounts')) {
      if (target.searchParams.get('fields').split(',').includes('perms')) {
        return new Response(JSON.stringify({ error: { code: 100, message: 'Tried accessing nonexisting field (perms)' } }), { status: 400 });
      }
      return new Response(JSON.stringify({ data: [
        { id: 'page-1', name: 'Page One', access_token: 'page-token-1' },
        { id: 'page-2', name: 'Page Two', access_token: 'page-token-2' }
      ] }), { status: 200 });
    }
    if (target.pathname.endsWith('/me/businesses')) return new Response(JSON.stringify({ data: [{ id: 'business-1' }] }), { status: 200 });
    if (target.pathname.endsWith('/business-1/owned_pages')) return new Response(JSON.stringify({
      data: [{ id: 'page-1', name: 'Page One', access_token: 'page-token-1' }]
    }), { status: 200 });
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  };
  try {
    const response = await handleMetaCallback(
      new Request('https://worker.example/omelette/auth/callback?code=code-1&state=state-1'),
      env
    );
    assert.equal(response.status, 302);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM page_connections').get().count, 2);
    assert.equal(handoffs.length, 1);
    assert.deepEqual(JSON.parse(handoffs[0][1]).pages.map(page => page.id), ['page-1', 'page-2']);
    assert.deepEqual(JSON.parse(handoffs[0][1]).subscriptionResults, []);
  } finally {
    global.fetch = originalFetch;
    database.close();
  }
});

test('Page selection subscribes only the explicitly selected Page', async () => {
  const { handlePageSelection } = await import('../worker/src/index.js');
  const { encryptToken, sha256Hex } = await import('../worker/src/security.js');
  const { D1Repository } = await import('../worker/src/repository.js');
  const migration = fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8');
  const database = new DatabaseSync(':memory:');
  database.exec(migration);
  const d1 = new SqliteD1Database(database);
  const repository = new D1Repository(d1, () => '2026-09-01T00:00:00.000Z');
  const encryptionKey = Buffer.alloc(32, 9).toString('base64url');
  await repository.createConnection({ id: 'connection-1', secretHash: await sha256Hex('device-secret') });
  for (const pageId of ['page-1', 'page-2']) {
    const encrypted = await encryptToken(`${pageId}-token`, encryptionKey);
    await repository.upsertPage({
      connectionId: 'connection-1', pageId, pageName: pageId,
      ciphertext: encrypted.ciphertext, iv: encrypted.iv
    });
  }
  const subscriptions = [];
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    subscriptions.push(new URL(url).pathname);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };
  try {
    const response = await handlePageSelection(new Request(
      'https://worker.example/omelette/connections/connection-1/pages',
      {
        method: 'PUT',
        headers: { authorization: 'Bearer device-secret', 'x-omelette-connection': 'connection-1', 'content-type': 'application/json' },
        body: JSON.stringify({ pageIds: ['page-2'] })
      }
    ), { OMELETTE_DB: d1, OMELETTE_TOKEN_ENCRYPTION_KEY: encryptionKey }, 'connection-1');
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.deepEqual(subscriptions, ['/v26.0/page-2/subscribed_apps']);
    assert.deepEqual(payload.subscriptionResults, [{ pageId: 'page-2', subscribed: true }]);
  } finally {
    global.fetch = originalFetch;
    database.close();
  }
});

test('Page subscription failures expose permission diagnostics without leaking tokens', async () => {
  const { handlePageSelection } = await import('../worker/src/index.js');
  const { encryptToken, sha256Hex } = await import('../worker/src/security.js');
  const { D1Repository } = await import('../worker/src/repository.js');
  const database = new DatabaseSync(':memory:');
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0001_initial.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0002_post_jobs.sql'), 'utf8'));
  database.exec(fs.readFileSync(path.join(workerRoot, 'migrations/0003_publish_receipts.sql'), 'utf8'));
  const d1 = new SqliteD1Database(database);
  const repository = new D1Repository(d1);
  const encryptionKey = Buffer.alloc(32, 9).toString('base64url');
  const pageToken = 'private-page-token';
  const encrypted = await encryptToken(pageToken, encryptionKey);
  await repository.createConnection({ id: 'connection-1', secretHash: await sha256Hex('device-secret') });
  await repository.upsertPage({ connectionId: 'connection-1', pageId: 'page-1', pageName: 'Page',
    ciphertext: encrypted.ciphertext, iv: encrypted.iv });
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify({ error: { code: 200,
    message: `Requires pages_manage_metadata permission for ${pageToken}` } }), { status: 403 });
  try {
    const response = await handlePageSelection(new Request(
      'https://worker.example/omelette/connections/connection-1/pages', {
        method: 'PUT', headers: { authorization: 'Bearer device-secret',
          'x-omelette-connection': 'connection-1', 'content-type': 'application/json' },
        body: JSON.stringify({ pageIds: ['page-1'] })
      }), { OMELETTE_DB: d1, OMELETTE_TOKEN_ENCRYPTION_KEY: encryptionKey }, 'connection-1');
    const payload = await response.json();
    assert.equal(payload.subscriptionResults[0].subscribed, false);
    assert.equal(payload.subscriptionResults[0].errorCode, 200);
    assert.match(payload.subscriptionResults[0].errorMessage, /pages_manage_metadata/);
    assert.equal(JSON.stringify(payload).includes(pageToken), false);
  } finally {
    global.fetch = originalFetch;
    database.close();
  }
});

test('webhook challenge requires the configured verification token', async () => {
  const { verifyWebhookChallenge } = await import('../worker/src/index.js');
  const valid = new URL('https://worker.example/omelette/meta/webhook?hub.mode=subscribe&hub.verify_token=correct&hub.challenge=abc');
  const invalid = new URL('https://worker.example/omelette/meta/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc');

  assert.equal((await verifyWebhookChallenge(valid, { META_WEBHOOK_VERIFY_TOKEN: 'correct' })).status, 200);
  assert.equal(await (await verifyWebhookChallenge(valid, { META_WEBHOOK_VERIFY_TOKEN: 'correct' })).text(), 'abc');
  assert.equal((await verifyWebhookChallenge(invalid, { META_WEBHOOK_VERIFY_TOKEN: 'correct' })).status, 403);
});
