const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const path = require('path');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');

const oauthClient = require('../modules/onboarding/oauth-client');

test('oauth client honors a process-local hosted redirect override', () => {
  const modulePath = path.resolve(__dirname, '../modules/onboarding/oauth-client.js');
  const output = execFileSync(process.execPath, [
    '-e',
    'process.stdout.write(require(process.argv[1]).DEFAULT_REDIRECT_URI)',
    modulePath
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      OMELETTE_HOSTED_REDIRECT_URI: 'https://staging.example/omelette/auth/callback'
    }
  });

  assert.equal(output, 'https://staging.example/omelette/auth/callback');
});

function installFakeHttpsRequest(factory) {
  const originalRequest = https.request;
  https.request = factory;
  return () => {
    https.request = originalRequest;
  };
}

function createFakeRequest() {
  const request = new EventEmitter();
  request.writeCalls = [];
  request.write = (payload) => {
    request.writeCalls.push(payload);
  };
  request.end = () => {
    request.ended = true;
  };
  request.destroy = () => {
    request.destroyed = true;
  };
  request.setTimeout = (timeoutMs, handler) => {
    request.timeoutMs = timeoutMs;
    request.timeoutHandler = handler;
  };
  return request;
}

test('oauth client rejects stalled requests with a timeout error', async () => {
  let request;
  const restore = installFakeHttpsRequest(() => {
    request = createFakeRequest();
    return request;
  });

  try {
    const pending = oauthClient._internal.sendJsonRequest('https://graph.facebook.com/v16.0/me', {
      timeoutMs: 10
    });
    request.timeoutHandler();

    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'OMELETTE_HTTP_TIMEOUT');
      assert.match(error.message, /timed out/);
      return true;
    });
    assert.equal(request.destroyed, true);
  } finally {
    restore();
  }
});

test('oauth client follows paginated Page results', async () => {
  const paths = [];
  const restore = installFakeHttpsRequest((options, callback) => {
    paths.push(options.path);
    const request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      callback(response);
      const payload = paths.length === 1
        ? { data: [{ id: 'page-1', name: 'Page 1', access_token: 'token-1' }], paging: { next: 'https://graph.facebook.com/v26.0/me/accounts?after=next-page' } }
        : { data: [{ id: 'page-2', name: 'Page 2', access_token: 'token-2' }] };
      response.emit('data', Buffer.from(JSON.stringify(payload)));
      response.emit('end');
    });
    return request;
  });

  try {
    const pages = await oauthClient.fetchPageList({ userAccessToken: 'user-token' });

    assert.deepEqual(pages.map((page) => page.id), ['page-1', 'page-2']);
    const fields = new URL(paths[0], 'https://graph.facebook.com').searchParams.get('fields').split(',');
    assert.equal(fields.includes('perms'), false, 'Graph v26 rejects the removed perms field');
    assert.equal(fields.includes('tasks'), true);
    assert.match(paths[0], /limit=25/);
    assert.match(paths[1], /after=next-page/);
  } finally {
    restore();
  }
});

test('oauth client rejects oversized JSON responses before buffering everything', async () => {
  let request;
  const restore = installFakeHttpsRequest((_options, callback) => {
    request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', Buffer.from('{"too":"large"}'));
      response.emit('end');
    });
    return request;
  });

  try {
    await assert.rejects(
      oauthClient._internal.sendJsonRequest('https://graph.facebook.com/v16.0/me', {
        maxResponseBytes: 5
      }),
      (error) => {
        assert.equal(error.code, 'OMELETTE_HTTP_RESPONSE_TOO_LARGE');
        assert.match(error.message, /exceeded/);
        return true;
      }
    );
    assert.equal(request.destroyed, true);
  } finally {
    restore();
  }
});

test('oauth client normalizes Graph API JSON error responses', async () => {
  const restore = installFakeHttpsRequest((_options, callback) => {
    const request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 400;
      response.headers = {
        'x-app-usage': '{"call_count":100}',
        'x-page-usage': '{"call_count":40}'
      };
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({
        error: {
          message: 'Invalid OAuth access token.',
          code: 190,
          error_subcode: 463,
          is_transient: false,
          fbtrace_id: 'trace-123'
        }
      })));
      response.emit('end');
    });
    return request;
  });

  try {
    await assert.rejects(
      oauthClient._internal.sendJsonRequest('https://graph.facebook.com/v16.0/me?access_token=secret-token'),
      (error) => {
        assert.equal(error.message, 'Invalid OAuth access token.');
        assert.equal(error.statusCode, 400);
        assert.equal(error.graphCode, 190);
        assert.equal(error.graphSubcode, 463);
        assert.equal(error.isTransient, false);
        assert.equal(error.fbTraceId, 'trace-123');
        assert.deepEqual(error.rateLimitHeaders, {
          'x-app-usage': '{"call_count":100}',
          'x-page-usage': '{"call_count":40}'
        });
        assert.equal(error.request.method, 'GET');
        assert.match(error.request.url, /access_token=%3Credacted%3E/);
        assert.equal(error.payload.error.message, 'Invalid OAuth access token.');
        return true;
      }
    );
  } finally {
    restore();
  }
});

test('oauth client routes comments through the central Graph version by default', async () => {
  let capturedOptions = null;
  const restore = installFakeHttpsRequest((options, callback) => {
    capturedOptions = options;
    const request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({ id: 'comment-1' })));
      response.emit('end');
    });
    return request;
  });

  try {
    const result = await oauthClient.createComment({
      objectId: 'post-1',
      accessToken: 'page-token',
      message: 'Hello from Omelette'
    });

    assert.equal(result.id, 'comment-1');
    assert.match(capturedOptions.path, /\/v26\.0\/post-1\/comments$/);
  } finally {
    restore();
  }
});

test('oauth client exposes scheduled and published post helpers on the requested Graph version', async () => {
  const paths = [];
  const restore = installFakeHttpsRequest((options, callback) => {
    paths.push(options.path);
    const request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({ data: [] })));
      response.emit('end');
    });
    return request;
  });

  try {
    await oauthClient.fetchScheduledPosts({
      pageId: 'page-1',
      accessToken: 'page-token',
      graphVersion: 'v99.0'
    });
    await oauthClient.fetchPublishedPosts({
      pageId: 'page-1',
      accessToken: 'page-token',
      graphVersion: 'v99.0'
    });
    await oauthClient.fetchComments({
      objectId: 'post-1',
      accessToken: 'page-token',
      graphVersion: 'v99.0'
    });
    await oauthClient.lookupComment({
      commentId: 'comment-1',
      accessToken: 'page-token',
      graphVersion: 'v99.0'
    });

    assert.match(paths[0], /\/v99\.0\/page-1\/scheduled_posts\?/);
    assert.match(paths[1], /\/v99\.0\/page-1\/published_posts\?/);
    assert.match(paths[2], /\/v99\.0\/post-1\/comments\?/);
    assert.match(paths[3], /\/v99\.0\/comment-1\?/);
  } finally {
    restore();
  }
});

test('oauth client syncs selected hosted Pages over authenticated HTTPS', async () => {
  let capturedOptions = null;
  let request = null;
  const restore = installFakeHttpsRequest((options, callback) => {
    capturedOptions = options;
    request = createFakeRequest();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = {};
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({ ok: true })));
      response.emit('end');
    });
    return request;
  });

  try {
    await oauthClient.syncHostedPageSelection({
      redirectUri: 'https://omelette.example.workers.dev/omelette/auth/callback',
      connectionId: 'connection-1',
      connectionSecret: 'device-secret',
      pageIds: ['page-2', 'page-2']
    });

    assert.equal(capturedOptions.hostname, 'omelette.example.workers.dev');
    assert.equal(capturedOptions.method, 'PUT');
    assert.equal(capturedOptions.path, '/omelette/connections/connection-1/pages');
    assert.equal(capturedOptions.headers.Authorization, 'Bearer device-secret');
    assert.deepEqual(JSON.parse(Buffer.concat(request.writeCalls).toString('utf8')), { pageIds: ['page-2'] });
  } finally {
    restore();
  }
});


test('native cancellation requires an unpublished future reservation and confirmed DELETE', async () => {
  for (const scenario of [
    { current: { id: 'p', is_published: true }, responses: [], deletes: 0, error: /unpublished/ },
    { current: { id: 'p', is_published: false, scheduled_publish_time: Math.floor(Date.now() / 1000) + 60 }, responses: [], deletes: 0, error: /unpublished/ },
    { current: { id: 'p', is_published: false, scheduled_publish_time: Math.floor(Date.now() / 1000) + 3600 }, responses: [{ success: false }], deletes: 1, error: /not confirmed/ },
    { current: { id: 'p', is_published: false, scheduled_publish_time: Math.floor(Date.now() / 1000) + 3600 }, responses: [{ success: true }], deletes: 1 }
  ]) {
    let deletes = 0;
    const restore = installFakeHttpsRequest((options, callback) => {
      if (options.method === 'DELETE') deletes++;
      const request = createFakeRequest();
      request.end = () => {
        const response = new EventEmitter(); response.statusCode = 200;
        callback(response);
        response.emit('data', Buffer.from(JSON.stringify(options.method === 'GET' ? scenario.current : scenario.responses.shift())));
        response.emit('end');
      };
      return request;
    });
    try {
      const result = oauthClient.cancelScheduledPost({ objectId: 'p', accessToken: 'fake' });
      if (scenario.error) await assert.rejects(result, scenario.error);
      else assert.deepEqual(await result, { cancelled: true });
      assert.equal(deletes, scenario.deletes);
    } finally { restore(); }
  }
});

for (const helper of ['fetchScheduledPosts', 'fetchPublishedPosts', 'fetchPagePosts']) {
  test(`${helper} follows bounded cursors on the original Page endpoint`, async () => {
    const requests = [];
    const restore = installFakeHttpsRequest((options, callback) => {
      requests.push(options);
      const request = createFakeRequest();
      process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        callback(response);
        const payload = requests.length === 1
          ? { data: [{ id: 'first' }], paging: { next: 'https://untrusted.invalid/steal?access_token=wrong', cursors: { after: 'opaque-cursor' } } }
          : { data: [{ id: 'second' }] };
        response.emit('data', Buffer.from(JSON.stringify(payload)));
        response.emit('end');
      });
      return request;
    });
    try {
      const result = await oauthClient[helper]({ pageId: 'page-1', accessToken: 'synthetic', maxPages: 4 });
      assert.deepEqual(result.data.map((post) => post.id), ['first', 'second']);
      assert.equal(result.scanIncomplete, false);
      assert.equal(requests.length, 2);
      assert.ok(requests.every((request) => request.hostname === 'graph.facebook.com'));
      assert.match(requests[1].path, /after=opaque-cursor/);
      assert.doesNotMatch(requests[1].path, /wrong|steal/);
    } finally { restore(); }
  });
}

for (const kind of ['page-cap', 'repeated-cursor', 'missing-cursor', 'malformed-data', 'oversized-page']) {
  test(`post pagination handles ${kind} without unbounded requests or false completeness`, async () => {
    let calls = 0;
    const restore = installFakeHttpsRequest((_options, callback) => {
      calls += 1;
      const request = createFakeRequest();
      process.nextTick(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        callback(response);
        const payload = { data: kind === 'oversized-page' ? Array.from({ length: 51 }, (_, id) => ({ id: String(id) })) : [{ id: String(calls) }],
          paging: { next: 'https://untrusted.invalid', cursors: { after: kind === 'repeated-cursor' ? 'same' : `cursor-${calls}` } } };
        if (kind === 'missing-cursor') delete payload.paging.cursors;
        if (kind === 'malformed-data') payload.data = {};
        response.emit('data', Buffer.from(JSON.stringify(payload)));
        response.emit('end');
      });
      return request;
    });
    try {
      const pending = oauthClient.fetchPublishedPosts({ pageId: 'page-1', accessToken: 'synthetic', maxPages: 1000 });
      if (kind === 'malformed-data') await assert.rejects(pending, { code: 'OMELETTE_POST_SCAN_INVALID' });
      else {
        const result = await pending;
        assert.equal(result.scanIncomplete, true);
        assert.ok(result.data.length <= 200);
      }
      assert.equal(calls, kind === 'page-cap' ? 4 : kind === 'repeated-cursor' ? 2 : 1);
    } finally { restore(); }
  });
}
