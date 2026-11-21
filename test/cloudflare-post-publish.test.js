const assert = require('node:assert/strict');
const test = require('node:test');

test('Worker Meta client publishes a text Page post', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  let body = null;
  const client = new MetaClient({
    accessToken: 'page-token',
    fetchImpl: async (url, options) => {
      assert.match(url, /\/v26\.0\/page-1\/feed$/);
      body = options.body;
      return new Response(JSON.stringify({ id: 'page-1_post-1' }), { status: 200 });
    }
  });

  const result = await client.publishTextPost('page-1', 'Caption');

  assert.equal(body.get('message'), 'Caption');
  assert.equal(body.get('published'), 'true');
  assert.equal(result.id, 'page-1_post-1');
});

test('Worker Meta client publishes a single image as a live Page photo', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  let request = null;
  const client = new MetaClient({
    accessToken: 'page-token',
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(JSON.stringify({ id: 'photo-1', post_id: 'page-1_post-1' }), { status: 200 });
    }
  });

  const result = await client.publishPhoto('page-1', {
    caption: 'Caption', bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'image.png'
  });

  assert.match(request.url, /\/v26\.0\/page-1\/photos$/);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.body.get('access_token'), 'page-token');
  assert.equal(request.options.body.get('caption'), 'Caption');
  assert.equal(request.options.body.get('published'), 'true');
  assert.equal(request.options.body.get('source') instanceof Blob, true);
  assert.equal(result.post_id, 'page-1_post-1');
});

test('Worker Meta client uploads private photo attachments without publishing', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  let form = null;
  const client = new MetaClient({
    accessToken: 'page-token',
    fetchImpl: async (_url, options) => {
      form = options.body;
      return new Response(JSON.stringify({ id: 'photo-attachment-1' }), { status: 200 });
    }
  });

  await client.uploadPhotoAttachment('page-1', {
    bytes: new Uint8Array([1]), mimeType: 'image/jpeg', filename: 'one.jpg'
  });

  assert.equal(form.get('published'), 'false');
  assert.equal(form.get('source') instanceof Blob, true);
});

test('Worker Meta client publishes an ordered multi-photo feed post', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  let body = null;
  const client = new MetaClient({
    accessToken: 'page-token',
    fetchImpl: async (url, options) => {
      assert.match(url, /\/v26\.0\/page-1\/feed$/);
      body = options.body;
      return new Response(JSON.stringify({ id: 'page-1_post-1' }), { status: 200 });
    }
  });

  await client.publishMultiPhotoFeed('page-1', {
    message: 'Album caption', photoIds: ['photo-1', 'photo-2']
  });

  assert.equal(body.get('message'), 'Album caption');
  assert.equal(body.get('published'), 'true');
  assert.deepEqual(body.getAll('attached_media'), [
    JSON.stringify({ media_fbid: 'photo-1' }),
    JSON.stringify({ media_fbid: 'photo-2' })
  ]);
});

test('Worker Meta client binds fetch implementations that require the correct this reference', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  const previousMarker = globalThis.__metaClientFetchMarker;
  globalThis.__metaClientFetchMarker = 'ok';
  const client = new MetaClient({
    accessToken: 'page-token',
    fetchImpl: function (_url, _options) {
      assert.equal(this.__metaClientFetchMarker, 'ok');
      return Promise.resolve(new Response(JSON.stringify({ id: 'photo-1', post_id: 'page-1_post-1' }), { status: 200 }));
    }
  });
  try {
    const result = await client.publishPhoto('page-1', {
      caption: 'Caption', bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'image.png'
    });

    assert.equal(result.post_id, 'page-1_post-1');
  } finally {
    if (previousMarker === undefined) {
      delete globalThis.__metaClientFetchMarker;
    } else {
      globalThis.__metaClientFetchMarker = previousMarker;
    }
  }
});
