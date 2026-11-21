// Local workerd/D1/Workflow contract check. All outgoing Meta requests are mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Miniflare, convertV4MiniflareOptions } = require(process.env.OMELETTE_MINIFLARE_PATH || 'miniflare');

async function main() {
  const root = path.resolve(__dirname, '..');
  const secret = Buffer.alloc(32, 5).toString('base64url');
  let postWrites = 0;
  let commentWrites = 0;
  const options = {
    name: 'omelette-local',
    modulesRoot: path.join(root, 'worker/src'),
    modules: ['entry.js', ...fs.readdirSync(path.join(root, 'worker/src'))
      .filter((name) => name.endsWith('.js') && name !== 'entry.js')]
      .map((name) => ({ type: 'ESModule', path: path.join(root, 'worker/src', name) })),
    compatibilityDate: '2026-08-28',
    d1Databases: ['OMELETTE_DB'], kvNamespaces: ['OMELETTE_AUTH_HANDOFF'], r2Buckets: ['OMELETTE_MEDIA_BUCKET'],
    workflows: { OMELETTE_POST_WORKFLOW: { name: 'local-verification', className: 'PostWorkflow' } },
    bindings: { OMELETTE_TOKEN_ENCRYPTION_KEY: secret, OMELETTE_CONTENT_ENCRYPTION_KEY: secret },
    outboundService: async (request) => {
      const url = new URL(request.url);
      assert.equal(url.hostname, 'graph.facebook.com', 'Unmocked outbound request is prohibited');
      if (request.method === 'POST' && url.pathname.endsWith('/feed')) {
        postWrites += 1;
        return Response.json({ id: 'page-1_post-1' });
      }
      if (request.method === 'POST' && url.pathname.endsWith('/comments')) {
        commentWrites += 1;
        return Response.json({ id: 'comment-1' });
      }
      if (request.method === 'GET' && url.pathname.endsWith('/comment-1')) {
        return Response.json({ id: 'comment-1', message: 'First comment', from: { id: 'page-1' } });
      }
      if (request.method === 'GET' && /\/(published_posts|comments)$/.test(url.pathname)) return Response.json({ data: [] });
      throw new Error(`Unmocked Meta operation: ${request.method} ${url.pathname}`);
    }
  };
  // The installed Miniflare 5 prerelease exposes the documented v4 option converter.
  const runtime = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
  try {
    const db = await runtime.getD1Database('OMELETTE_DB');
    await db.prepare('CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)').run();
    const migrationRoot = path.join(root, 'worker/migrations');
    const applyPending = async () => {
      for (const name of fs.readdirSync(migrationRoot).filter((name) => name.endsWith('.sql')).sort()) {
        if (await db.prepare('SELECT name FROM d1_migrations WHERE name = ?1').bind(name).first()) continue;
        const statements = fs.readFileSync(path.join(migrationRoot, name), 'utf8').replace(/^\s*--.*$/gm, '')
          .split(';').map((sql) => sql.trim()).filter(Boolean);
        await db.batch([...statements.map((sql) => db.prepare(sql)), db.prepare('INSERT INTO d1_migrations VALUES (?1)').bind(name)]);
      }
    };
    await applyPending();
    await applyPending();
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM d1_migrations').first()).n, 3);
    const health = await (await runtime.dispatchFetch('http://local/omelette/auth/health')).json();
    assert.equal(health.release, '0.7.5-receipts-2');
    assert.equal(health.schema.ready, true);
    const { encryptToken, sha256Hex } = await import('../worker/src/security.js');
    const { D1Repository } = await import('../worker/src/repository.js');
    const repository = new D1Repository(db);
    await repository.createConnection({ id: 'connection-1', secretHash: await sha256Hex('fake-device-secret') });
    const encrypted = await encryptToken('fake-page-token', secret);
    await repository.upsertPage({ connectionId: 'connection-1', pageId: 'page-1', pageName: 'Local test only', ...encrypted });
    const endpoint = 'http://local/omelette/post-jobs/job-1/revisions/1';
    const headers = { authorization: 'Bearer fake-device-secret', 'x-omelette-connection': 'connection-1', 'content-type': 'application/json' };
    const now = new Date().toISOString();
    const body = JSON.stringify({ postJobId: 'job-1', scheduleRevision: 1, queueItemId: 'item-1', slotId: 'slot-1',
      scheduleLaneId: 'lane-1', pageId: 'page-1', contentType: 'text', mediaCount: 0, scheduledAtUtc: now,
      timezone: 'UTC', localDate: now.slice(0, 10), localTime: now.slice(11, 16), recurrenceWeekdays: [1],
      caption: 'Local smoke post', firstComment: 'First comment' });
    for (const response of await Promise.all([1, 2].map(() => runtime.dispatchFetch(endpoint, { method: 'PUT', headers, body })))) {
      assert.equal(response.status, 200, await response.text());
    }
    const armed = await runtime.dispatchFetch(`${endpoint}/arm`, { method: 'POST', headers });
    assert.equal(armed.status, 200, await armed.text());
    let job;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      job = (await (await runtime.dispatchFetch(endpoint, { headers })).json()).job;
      if (job.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.equal(job.metaPostId, 'page-1_post-1');
    assert.equal(job.metaCommentId, 'comment-1');
    assert.equal(job.publishedAt, '', 'A response receipt does not supply a provider publication time');
    assert.equal(postWrites, 1);
    assert.equal(commentWrites, 1);
    assert.equal((await runtime.dispatchFetch(`${endpoint}/cancel`, { method: 'POST', headers })).status, 409);
    console.log('PASS: local workerd, additive migrations, encrypted concurrent PUTs, D1 claims, Workflow publication/comment receipts and live cancellation guard');
  } finally {
    await runtime.dispose();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
