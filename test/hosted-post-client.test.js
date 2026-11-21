const assert = require('node:assert/strict');
const test = require('node:test');

const { HostedPostClient, createHostedPostClient } = require('../src/backend/hosted-post-client');

function configuredClient(fetchImpl) {
  return new HostedPostClient({
    baseUrl: 'https://worker.example',
    connectionId: 'connection-1',
    connectionSecret: 'device-secret',
    fetchImpl
  });
}

test('hosted post client sends authenticated revision metadata', async () => {
  let request = null;
  const client = configuredClient(async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ ok: true, job: { status: 'receiving' } }), { status: 200 });
  });

  const result = await client.putRevision('job/1', 2, { pageId: 'page-1' });

  assert.equal(request.url, 'https://worker.example/omelette/post-jobs/job%2F1/revisions/2');
  assert.equal(request.options.method, 'PUT');
  assert.equal(request.options.headers.Authorization, 'Bearer device-secret');
  assert.equal(request.options.headers['X-Omelette-Connection'], 'connection-1');
  assert.deepEqual(JSON.parse(request.options.body), { pageId: 'page-1' });
  assert.equal(result.job.status, 'receiving');
});

test('hosted post client uploads media with integrity headers', async () => {
  let request = null;
  const client = configuredClient(async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
  const bytes = new Uint8Array([1, 2, 3]);

  await client.putMedia('job-1', 1, 0, {
    bytes, mimeType: 'image/png', byteSize: 3, sha256: 'a'.repeat(64)
  });

  assert.equal(request.url.endsWith('/omelette/post-jobs/job-1/revisions/1/media/0'), true);
  assert.equal(request.options.headers['Content-Type'], 'image/png');
  assert.equal(request.options.headers['X-Omelette-Byte-Size'], '3');
  assert.equal(request.options.headers['X-Omelette-Sha256'], 'a'.repeat(64));
  assert.deepEqual([...request.options.body], [1, 2, 3]);
});

test('hosted post client arms and reads the same revision contract', async () => {
  const calls = [];
  const client = configuredClient(async (url, options) => {
    calls.push([url, options.method]);
    return new Response(JSON.stringify({ ok: true, job: { status: 'armed', safeToClose: true } }), { status: 200 });
  });

  const armed = await client.arm('job-1', 3);
  await client.getRevision('job-1', 3);

  assert.equal(armed.job.safeToClose, true);
  assert.deepEqual(calls.map(([, method]) => method), ['POST', 'GET']);
  assert.equal(calls[0][0].endsWith('/revisions/3/arm'), true);
});

test('hosted post client cancels a specific immutable revision', async () => {
  let request = null;
  const client = configuredClient(async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ ok: true, job: { status: 'cancelled' } }), { status: 200 });
  });

  const result = await client.cancel('job-1', 4);

  assert.equal(request.url.endsWith('/revisions/4/cancel'), true);
  assert.equal(request.options.method, 'POST');
  assert.equal(result.job.status, 'cancelled');
});

test('hosted post client resolves config without exposing credentials in URLs', () => {
  const client = createHostedPostClient({
    redirectUri: 'https://worker.example/omelette/auth/callback',
    connectionId: 'connection-1', connectionSecret: 'device-secret'
  }, { fetchImpl: async () => new Response() });

  assert.equal(client.configured, true);
  assert.equal(client.baseUrl, 'https://worker.example');
  assert.equal(client.baseUrl.includes('device-secret'), false);
});

test('every hosted post operation respects cancellation before dispatch', async () => {
  let calls = 0;
  const client = configuredClient(async () => { calls += 1; return Response.json({ ok: true }); });
  const controller = new AbortController();
  controller.abort();
  const options = { signal: controller.signal };
  const media = { bytes: new Uint8Array([1]), mimeType: 'image/png', byteSize: 1, sha256: 'a'.repeat(64) };
  for (const request of [
    () => client.putRevision('job-1', 1, {}, options),
    () => client.putMedia('job-1', 1, 0, media, options),
    () => client.arm('job-1', 1, options),
    () => client.cancel('job-1', 1, options),
    () => client.getRevision('job-1', 1, options)
  ]) await assert.rejects(request(), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(calls, 0);
});

test('hosted post client never retries an uncertain write response', async () => {
  let calls = 0;
  const client = configuredClient(async () => { calls += 1; return new Response('truncated'); });
  await assert.rejects(client.arm('job-1', 1), { code: 'OMELETTE_HOSTED_INVALID_RESPONSE' });
  assert.equal(calls, 1);
});
