const test = require('node:test');
const assert = require('node:assert/strict');

const {
  HostedCommentClient,
  createHostedCommentClient,
  resolveHostedWorkerBaseUrl
} = require('../src/backend/hosted-comment-client');

test('hosted worker URL resolves from the OAuth redirect origin', () => {
  assert.equal(resolveHostedWorkerBaseUrl({
    redirectUri: 'https://omelette.example.workers.dev/omelette/auth/callback'
  }), 'https://omelette.example.workers.dev');
  assert.equal(resolveHostedWorkerBaseUrl({ redirectUri: 'http://localhost:45120/callback' }), '');
  assert.equal(resolveHostedWorkerBaseUrl({ hostedWorkerUrl: 'http://worker.example.test' }), '');
});

test('hosted client upserts jobs with device authentication and no secret in the URL', async () => {
  let request = null;
  const client = new HostedCommentClient({
    baseUrl: 'https://omelette.example.workers.dev',
    connectionId: 'connection-1',
    connectionSecret: 'device-secret',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({ ok: true, job: { status: 'waiting-for-publication' } });
    }
  });

  const result = await client.upsertJob({ commentJobId: 'comment-item-1', pageId: 'page-1' });

  assert.equal(result.job.status, 'waiting-for-publication');
  assert.equal(request.url, 'https://omelette.example.workers.dev/omelette/comment-jobs/comment-item-1');
  assert.equal(request.options.method, 'PUT');
  assert.equal(request.options.headers.Authorization, 'Bearer device-secret');
  assert.equal(request.options.headers['X-Omelette-Connection'], 'connection-1');
  assert.doesNotMatch(request.url, /device-secret/);
});

test('hosted client exposes retryable service errors without credentials', async () => {
  const client = createHostedCommentClient({
    redirectUri: 'https://omelette.example.workers.dev/omelette/auth/callback',
    connectionId: 'connection-1',
    connectionSecret: 'device-secret'
  }, {
    fetchImpl: async () => Response.json(
      { ok: false, code: 'worker-unavailable', message: 'Try again later.' }, { status: 503 }
    )
  });

  await assert.rejects(client.getJob('comment-item-1'), (error) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, 'worker-unavailable');
    assert.equal(error.retryable, true);
    assert.doesNotMatch(error.message, /device-secret/);
    return true;
  });
});

const { HostedPostClient } = require('../src/backend/hosted-post-client');
const { MAX_RESPONSE_BYTES } = require('../src/backend/hosted-response');

for (const [kind, Client, timeoutCode] of [
  ['comment', HostedCommentClient, 'OMELETTE_HOSTED_TIMEOUT'],
  ['post', HostedPostClient, 'OMELETTE_HOSTED_POST_TIMEOUT']
]) {
  const clientFor = (fetchImpl, options = {}) => new Client({
    baseUrl: 'https://worker.example', connectionId: 'connection-1',
    connectionSecret: 'device-secret', fetchImpl, ...options
  });
  const read = (client, options = {}) => kind === 'comment'
    ? client.getJob('job-1', options) : client.getRevision('job-1', 1, options);

  test(`${kind} client rejects unsafe worker origins before fetching`, async () => {
    for (const baseUrl of ['http://worker.example', 'https://secret@worker.example', 'https://worker.example/?secret=value', 'invalid']) {
      let calls = 0;
      const client = clientFor(async () => { calls += 1; }, { baseUrl });
      await assert.rejects(read(client), /not configured/);
      assert.equal(calls, 0);
    }
  });

  test(`${kind} client never follows a credential-bearing redirect`, async () => {
    let calls = 0;
    const client = clientFor(async (_url, options) => {
      calls += 1;
      assert.equal(options.redirect, 'manual');
      return new Response(null, { status: 307, headers: { Location: 'https://other.example' } });
    });
    await assert.rejects(read(client), { code: 'OMELETTE_HOSTED_REDIRECT' });
    assert.equal(calls, 1);
  });

  test(`${kind} client also rejects responses unexpectedly marked redirected`, async () => {
    const response = Response.json({ ok: true });
    Object.defineProperty(response, 'redirected', { value: true });
    await assert.rejects(read(clientFor(async () => response)), { code: 'OMELETTE_HOSTED_REDIRECT' });
  });

  test(`${kind} client bounds declared and streamed response sizes`, async () => {
    for (const declared of [true, false]) {
      let cancelled = false;
      const body = new ReadableStream({
        start(controller) { if (!declared) controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 1)); },
        cancel() { cancelled = true; }
      });
      const headers = declared ? { 'content-length': String(MAX_RESPONSE_BYTES + 1) } : {};
      await assert.rejects(read(clientFor(async () => new Response(body, { headers }))), {
        code: 'OMELETTE_HOSTED_RESPONSE_TOO_LARGE'
      });
      assert.equal(cancelled, true);
    }
  });

  test(`${kind} client accepts a bounded chunked JSON object`, async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode('{"ok":true,'));
      controller.enqueue(encoder.encode('"job":{"status":"completed"}}'));
      controller.close();
    } });
    assert.equal((await read(clientFor(async () => new Response(body)))).job.status, 'completed');
  });

  test(`${kind} client does not report malformed success bodies as successful empty records`, async () => {
    for (const body of ['', '{bad', 'null', '[]', 'true']) {
      await assert.rejects(read(clientFor(async () => new Response(body))), {
        code: 'OMELETTE_HOSTED_INVALID_RESPONSE'
      });
    }
  });

  test(`${kind} client preserves HTTP errors when a proxy returns non-JSON`, async () => {
    for (const status of [401, 403, 404, 429, 503]) {
      await assert.rejects(read(clientFor(async () => new Response('Unavailable', { status }))), (error) => {
        assert.equal(error.statusCode, status);
        assert.equal(error.retryable, status === 429 || status >= 500);
        assert.doesNotMatch(error.message, /device-secret/);
        return true;
      });
    }
  });

  test(`${kind} client preserves worker error codes and retryability`, async () => {
    await assert.rejects(read(clientFor(async () => Response.json({
      ok: false, code: 'worker-error', message: 'Unavailable', retryable: true
    }))), { code: 'worker-error', retryable: true, statusCode: 200 });
  });

  test(`${kind} client timeout covers response headers without retrying`, async () => {
    let calls = 0;
    const client = clientFor((_url, { signal }) => new Promise((_resolve, reject) => {
      calls += 1;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }), { timeoutMs: 10 });
    await assert.rejects(read(client), { code: timeoutCode, retryable: true });
    assert.equal(calls, 1);
  });

  test(`${kind} client timeout covers a stalled response body`, async () => {
    let cancelled = false;
    const body = new ReadableStream({ cancel() { cancelled = true; } });
    const client = clientFor(async () => new Response(body), { timeoutMs: 10 });
    await assert.rejects(read(client), { code: timeoutCode, retryable: true });
    assert.equal(cancelled, true);
  });

  test(`${kind} client cancels before dispatch and while reading without calling it a timeout`, async () => {
    let calls = 0;
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error('private reason'));
    await assert.rejects(read(clientFor(async () => { calls += 1; }), { signal: alreadyAborted.signal }), {
      name: 'AbortError', code: 'ABORT_ERR', retryable: false
    });
    assert.equal(calls, 0);
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream({
      pull() { controller.abort(new Error('private reason')); },
      cancel() { cancelled = true; }
    });
    await assert.rejects(read(clientFor(async () => new Response(body)), { signal: controller.signal }), (error) => {
      assert.equal(error.code, 'ABORT_ERR');
      assert.doesNotMatch(error.message, /private reason/);
      return true;
    });
    // An abort before the response is consumed must also release its stream.
    assert.equal(cancelled, true);
  });

  test(`${kind} client removes caller abort listeners after a completed request`, async () => {
    const { getEventListeners } = require('node:events');
    const controller = new AbortController();
    const client = clientFor(async () => Response.json({ ok: true }));
    await read(client, { signal: controller.signal });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
}

test('hosted comment registration respects cancellation before dispatch', async () => {
  let calls = 0;
  const client = new HostedCommentClient({
    baseUrl: 'https://worker.example', connectionId: 'connection-1', connectionSecret: 'device-secret',
    fetchImpl: async () => { calls += 1; return Response.json({ ok: true }); }
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.upsertJob({ commentJobId: 'job-1' }, { signal: controller.signal }), {
    name: 'AbortError', code: 'ABORT_ERR'
  });
  assert.equal(calls, 0);
});
