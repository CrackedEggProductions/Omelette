const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('https');
const { EventEmitter } = require('events');

const oauthClient = require('../modules/onboarding/oauth-client');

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
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({
        error: {
          message: 'Invalid OAuth access token.'
        }
      })));
      response.emit('end');
    });
    return request;
  });

  try {
    await assert.rejects(
      oauthClient._internal.sendJsonRequest('https://graph.facebook.com/v16.0/me'),
      (error) => {
        assert.equal(error.message, 'Invalid OAuth access token.');
        assert.equal(error.statusCode, 400);
        assert.equal(error.payload.error.message, 'Invalid OAuth access token.');
        return true;
      }
    );
  } finally {
    restore();
  }
});
