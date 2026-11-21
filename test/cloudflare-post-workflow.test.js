const assert = require('node:assert/strict');
const test = require('node:test');

function baseJob(overrides = {}) {
  return {
    connection_id: 'connection-1',
    post_job_id: 'job-1',
    schedule_revision: 1,
    page_id: 'page-1',
    status: 'armed',
    content_type: 'text',
    scheduled_at_utc: '2026-08-31T02:00:00.000Z',
    caption_ciphertext: 'caption-ciphertext',
    caption_iv: 'caption-iv',
    comment_ciphertext: '',
    comment_iv: '',
    attempt_count: 0,
    ...overrides
  };
}

function createHarness(overrides = {}) {
  const calls = [];
  const clock = { value: Date.parse('2026-08-31T01:55:00.000Z') };
  let job = baseJob(overrides.job);
  const repository = {
    async getRevision() { return { ...job }; },
    async ensureWaiting() {
      calls.push(['waiting']);
      job = { ...job, status: 'waiting' };
      return { ...job };
    },
    async listMedia() { return overrides.media || []; },
    async beginPublishing() {
      calls.push(['publishing']);
      job = { ...job, status: 'publishing' };
      return { ...job };
    },
    async setMediaObjectId(_connectionId, _postJobId, _revision, mediaIndex, objectId) {
      calls.push(['media-object', mediaIndex, objectId]);
    },
    async markLive(_connectionId, _postJobId, _revision, result) {
      calls.push(['live', result]);
      job = { ...job, status: 'live', meta_post_id: result.postId, meta_object_id: result.objectId || '' };
      return { ...job };
    },
    async beginCommenting() {
      calls.push(['commenting']);
      job = { ...job, status: 'commenting' };
      return { ...job };
    },
    async claimCommentWrite() {
      if (job.comment_write_ambiguous || job.meta_comment_id) return false;
      job.comment_write_ambiguous = 1;
      return true;
    },
    async recordCommentReceipt(_connectionId, _postJobId, _revision, commentId) { job.meta_comment_id = commentId; },
    async rejectCommentWrite() { job.comment_write_ambiguous = 0; },
    async recordCommentFailure(_connectionId, _postJobId, _revision, failure) {
      calls.push(['comment-failure', failure]);
      job = {
        ...job,
        status: failure.status,
        attempt_count: Number(job.attempt_count) + 1,
        retry_window_started_at: job.retry_window_started_at || new Date(clock.value).toISOString(),
        comment_write_ambiguous: failure.ambiguous || job.comment_write_ambiguous ? 1 : 0
      };
      return { ...job };
    },
    async cascadeRetryExhaustion() {
      calls.push(['cascade']);
      job = {
        ...job,
        status: 'waiting',
        attempt_count: 0,
        retry_window_started_at: null,
        scheduled_at_utc: new Date(Date.parse(job.scheduled_at_utc) + 24 * 60 * 60_000).toISOString()
      };
      return { ...job };
    },
    async markMediaDeleted(_connectionId, _postJobId, _revision, mediaIndex) {
      calls.push(['media-deleted', mediaIndex]);
    },
    async completePost(_connectionId, _postJobId, _revision, result) {
      calls.push(['completed', result]);
      job = { ...job, status: 'completed', meta_comment_id: result.commentId || '' };
      return { ...job };
    },
    async recordPublishFailure(_connectionId, _postJobId, _revision, failure) {
      calls.push(['failure', failure]);
      job = {
        ...job,
        status: failure.status,
        attempt_count: Number(job.attempt_count) + 1,
        retry_window_started_at: job.retry_window_started_at || new Date(clock.value).toISOString()
      };
      return { ...job };
    },
    async failPublish(_connectionId, _postJobId, _revision, failure) {
      calls.push(['failed', failure]);
      job = { ...job, status: failure.status };
      return { ...job };
    },
    ...(overrides.repository || {})
  };
  const meta = {
    async lookupPost() { return null; },
    async publishedPosts() { return { data: [] }; },
    async publishTextPost(pageId, message) {
      calls.push(['publish-text', pageId, message]);
      return { id: 'page-1_post-1' };
    },
    async publishPhoto(pageId, input) {
      calls.push(['publish-photo', pageId, input]);
      return { id: 'photo-1', post_id: 'page-1_post-1' };
    },
    async uploadPhotoAttachment(pageId, input) {
      const id = `photo-${calls.filter(([name]) => name === 'upload-photo').length + 1}`;
      calls.push(['upload-photo', pageId, input, id]);
      return { id };
    },
    async publishMultiPhotoFeed(pageId, input) {
      calls.push(['publish-multi', pageId, input]);
      return { id: 'page-1_post-1' };
    },
    async comments() { return { data: [] }; },
    async createComment(_postId, message) {
      calls.push(['create-comment', message]);
      return { id: 'comment-1' };
    },
    async lookupComment() {
      return { id: 'comment-1', message: 'First comment', from: { id: 'page-1' } };
    },
    ...(overrides.meta || {})
  };
  const step = {
    async do(name, options, callback) {
      if (typeof options === 'function') callback = options;
      calls.push(['step', name]);
      return callback();
    },
    async sleepUntil(name, date) {
      calls.push(['sleep-until', name, date.toISOString()]);
      clock.value = Math.max(clock.value, date.getTime());
    },
    async sleep(name, duration) {
      calls.push(['sleep', name, duration]);
      clock.value += 5 * 60_000;
    }
  };
  return {
    calls,
    clock,
    meta,
    repository,
    step,
    options: {
      repository,
      mediaStore: {
        async read(media) {
          calls.push(['read-media', media.media_index]);
          return { bytes: new Uint8Array([media.media_index + 1]), mimeType: media.mime_type, filename: `image-${media.media_index}.png` };
        },
        async delete(media) {
          calls.push(['delete-media', media.media_index]);
        }
      },
      decryptContent: async (ciphertext) => ciphertext === 'comment-ciphertext' ? 'First comment' : 'Caption',
      decryptPageToken: async () => 'page-token',
      metaClientFactory: () => meta,
      now: () => clock.value
    }
  };
}

test('post Workflow waits until due and publishes a text post once', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness();
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'completed');
  assert.equal(harness.calls.filter(([name]) => name === 'publish-text').length, 1);
  assert.deepEqual(harness.calls.find(([name]) => name === 'publish-text').slice(1), ['page-1', 'Caption']);
  assert.equal(harness.calls.some(([name]) => name === 'sleep-until'), true);
});

test('post Workflow accepts a canonical preflight match without another Meta write', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: { status: 'waiting' },
    meta: {
      async publishedPosts() {
        return { data: [{ id: 'page-1_existing', message: 'Caption', created_time: '2026-08-31T02:01:00.000Z', is_published: true, is_hidden: false }] };
      },
      async publishTextPost() { assert.fail('Preflight match must prevent a second write.'); }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.meta_post_id, 'page-1_existing');
  assert.equal(result.status, 'completed');
  assert.equal(harness.calls.some(([name]) => name === 'publishing'), false);
});

test('post Workflow publishes single-image bytes from private storage', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: { content_type: 'image', media_count: 1 },
    media: [{ media_index: 0, mime_type: 'image/png', r2_key: 'private/image-0' }]
  });
  const runner = new PostWorkflowRunner(harness.options);

  await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  const publish = harness.calls.find(([name]) => name === 'publish-photo');
  assert.deepEqual([...publish[2].bytes], [1]);
  assert.equal(publish[2].caption, 'Caption');
  assert.equal(harness.calls.some(([name]) => name === 'delete-media'), true);
});

test('post Workflow preserves media order for a multi-image Page post', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: { content_type: 'multi-image', media_count: 2 },
    media: [
      { media_index: 0, mime_type: 'image/png', r2_key: 'private/image-0', meta_object_id: '' },
      { media_index: 1, mime_type: 'image/png', r2_key: 'private/image-1', meta_object_id: '' }
    ]
  });
  const runner = new PostWorkflowRunner(harness.options);

  await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  const publish = harness.calls.find(([name]) => name === 'publish-multi');
  assert.deepEqual(publish[2].photoIds, ['photo-1', 'photo-2']);
  assert.deepEqual(harness.calls.filter(([name]) => name === 'media-object').map((call) => call.slice(1)), [[0, 'photo-1'], [1, 'photo-2']]);
  assert.deepEqual(harness.calls.filter(([name]) => name === 'delete-media').map((call) => call[1]), [0, 1]);
});

test('post Workflow reuses an existing exact Page comment before completing', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: {
      status: 'live', meta_post_id: 'page-1_post-1',
      comment_ciphertext: 'comment-ciphertext', comment_iv: 'comment-iv'
    },
    meta: {
      async comments() {
        return { data: [{ id: 'comment-existing', message: 'First comment', from: { id: 'page-1' } }] };
      },
      async createComment() { assert.fail('Existing exact comment must prevent another write.'); }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'completed');
  assert.equal(result.meta_comment_id, 'comment-existing');
});

test('post Workflow reconciles delayed comment readback without posting twice', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  let commentLists = 0;
  const harness = createHarness({
    job: {
      status: 'live', meta_post_id: 'page-1_post-1',
      comment_ciphertext: 'comment-ciphertext', comment_iv: 'comment-iv'
    },
    meta: {
      async comments() {
        commentLists += 1;
        return commentLists === 1
          ? { data: [] }
          : { data: [{ id: 'comment-1', message: 'First comment', from: { id: 'page-1' } }] };
      },
      async lookupComment() { return null; }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'completed');
  assert.equal(harness.calls.filter(([name]) => name === 'create-comment').length, 1);
});

test('post Workflow never repeats an ambiguous comment write', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: {
      status: 'live', meta_post_id: 'page-1_post-1',
      comment_ciphertext: 'comment-ciphertext', comment_iv: 'comment-iv'
    },
    meta: {
      async comments() { return { data: [] }; },
      async lookupComment() { return null; }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'failed-needs-attention');
  assert.equal(harness.calls.filter(([name]) => name === 'create-comment').length, 1);
});

test('post Workflow resumes cleanup after R2 deletion but before D1 confirmation', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  let confirmations = 0;
  const harness = createHarness({
    job: { status: 'live', meta_post_id: 'page-1_post-1', content_type: 'image', media_count: 1 },
    media: [{ media_index: 0, mime_type: 'image/png', r2_key: 'private/image-0', deleted_at: null }],
    repository: {
      async markMediaDeleted(_connectionId, _postJobId, _revision, mediaIndex) {
        confirmations += 1;
        if (confirmations === 1) throw Object.assign(new Error('D1 temporarily unavailable'), { statusCode: 503 });
        harness.calls.push(['media-deleted', mediaIndex]);
      }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'completed');
  assert.equal(harness.calls.filter(([name]) => name === 'delete-media').length, 2);
});

test('ambiguous transport failure reconciles without issuing a second write', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  let publishCalls = 0;
  const harness = createHarness({
    meta: {
      async publishTextPost() {
        publishCalls += 1;
        throw Object.assign(new Error('socket reset'), { code: 'ECONNRESET' });
      }
    }
  });
  const originalSleep = harness.step.sleep;
  harness.step.sleep = async (...args) => {
    await originalSleep(...args);
    harness.clock.value += 56 * 60_000;
  };
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'failed-needs-attention');
  assert.equal(publishCalls, 1);
  assert.equal(harness.calls.some(([name, failure]) => name === 'failure' && failure.status === 'reconciling'), true);
});

test('confirmed non-write exhaustion cascades the lane and retries at the shifted recurrence', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  let publishCalls = 0;
  const harness = createHarness({
    meta: {
      async publishTextPost() {
        publishCalls += 1;
        if (publishCalls <= 12) {
          throw Object.assign(new Error('Meta rate limit rejected the request'), { statusCode: 429, graphCode: 4, hasGraphError: true });
        }
        return { id: 'page-1_post-1' };
      }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);

  assert.equal(result.status, 'completed');
  assert.equal(harness.calls.filter(([name]) => name === 'cascade').length, 1);
  assert.equal(publishCalls, 13);
});

test('preflight transport failure retries because no Meta write has started', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: { status: 'waiting' },
    meta: {
      async publishedPosts() {
        throw Object.assign(new Error('network unavailable'), { code: 'ENETUNREACH' });
      },
      async publishTextPost() { assert.fail('A failed preflight must prevent a write.'); }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.attempt(baseJob({ status: 'waiting' }), {
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1
  });

  assert.equal(result.status, 'retrying');
  assert.equal(harness.calls.some(([name]) => name === 'publishing'), false);
});

test('non-retryable Meta publish failures preserve provider detail', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({
    job: { status: 'waiting' },
    meta: {
      async publishTextPost() {
        throw Object.assign(new Error('Application does not have permission for this action'), {
          statusCode: 400,
          graphCode: 10, hasGraphError: true
        });
      }
    }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.run({ connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 }, harness.step);
  const failureCall = harness.calls.find(([name]) => name === 'failed');

  assert.equal(result.status, 'failed-needs-attention');
  assert.match(failureCall[1].message, /Application does not have permission/i);
});

test('a losing lease contender exits without changing state or writing to Meta', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const leaseError = Object.assign(new Error('Post publish lease was acquired by another Workflow invocation.'), {
    code: 'OMELETTE_POST_JOB_CONFLICT', statusCode: 409
  });
  const harness = createHarness({
    job: { status: 'waiting' },
    repository: {
      async beginPublishing() { throw leaseError; },
      async getRevision() { return baseJob({ status: 'publishing', lease_owner: 'winner' }); }
    },
    meta: { async publishTextPost() { assert.fail('Lease loser must not write to Meta.'); } }
  });
  const runner = new PostWorkflowRunner(harness.options);

  const result = await runner.attempt(baseJob({ status: 'waiting' }), {
    connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1
  });

  assert.equal(result.status, 'publishing');
  assert.equal(harness.calls.some(([name]) => ['failure', 'failed'].includes(name)), false);
});

test('canonical reconciliation refuses duplicate captions and accepts only unique media identity', async () => {
  const { selectCanonicalPost } = await import('../worker/src/post-workflow-core.js');
  const posts = ['a', 'b'].map((id) => ({ id: `page-1_${id}`, message: 'Caption', created_time: '2026-08-31T02:01:00.000Z', is_published: true }));
  const options = { job: baseJob(), caption: 'Caption' };
  assert.throws(() => selectCanonicalPost(posts, options), { code: 'OMELETTE_POST_MATCH_AMBIGUOUS' });
  posts[1].attachments = { data: [{ target: { id: 'known-photo' } }] };
  assert.equal(selectCanonicalPost(posts, { ...options, mediaObjectIds: ['known-photo'] }).id, 'page-1_b');
  assert.equal(selectCanonicalPost(posts, { ...options, mediaObjectIds: ['other-photo'] }), null);
  assert.equal(selectCanonicalPost([posts[0], posts[0]], options).id, 'page-1_a');
});

test('ambiguous matching never marks live or starts a publish write', async () => {
  const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
  const harness = createHarness({ meta: {
    async publishedPosts() {
      return { data: ['a', 'b'].map((id) => ({ id, message: 'Caption', created_time: '2026-08-31T02:01:00.000Z' })) };
    },
    async publishTextPost() { assert.fail('Ambiguous matching must never permit a new write.'); }
  } });
  const runner = new PostWorkflowRunner(harness.options);
  const result = await runner.attempt(baseJob(), { connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 });
  assert.equal(result.status, 'failed-needs-attention');
  assert.equal(harness.calls.some(([name]) => ['live', 'publishing'].includes(name)), false);
  assert.match(harness.calls.find(([name]) => name === 'failed')[1].message, /Multiple Facebook posts/);
});

for (const data of [{ data: [], scanIncomplete: true }, { data: [{ id: 'possible', message: 'Caption', created_time: '2026-08-31T02:01:00.000Z' }], scanIncomplete: true }, {}]) {
  test('an incomplete or malformed post scan never permits a new write or a caption match', async () => {
    const { PostWorkflowRunner } = await import('../worker/src/post-workflow-core.js');
    const harness = createHarness({ meta: {
      async publishedPosts() { return data; },
      async publishTextPost() { assert.fail('Incomplete lookup must never permit a new write.'); }
    } });
    const runner = new PostWorkflowRunner(harness.options);
    const result = await runner.attempt(baseJob(), { connectionId: 'connection-1', postJobId: 'job-1', scheduleRevision: 1 });
    assert.equal(result.status, 'retrying');
    assert.equal(harness.calls.some(([name]) => ['live', 'publishing'].includes(name)), false);
  });
}

test('hosted post pagination keeps tokens on the original endpoint and follows opaque cursors', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  const requests = [];
  const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json(requests.length === 1 ? {
      data: [{ id: 'first' }], paging: { next: 'https://untrusted.invalid/steal', cursors: { after: 'opaque-cursor' } }
    } : { data: [{ id: 'second' }] });
  } });
  const result = await client.publishedPosts('page-1', 1);
  assert.deepEqual(result.data.map((post) => post.id), ['first', 'second']);
  assert.equal(result.scanIncomplete, false);
  assert.ok(requests.every(({ url, options }) => url.host === 'graph.facebook.com' &&
    url.pathname === '/v26.0/page-1/published_posts' && options.method === 'GET' && options.signal && options.redirect === 'manual'));
  assert.equal(requests[1].url.searchParams.get('after'), 'opaque-cursor');
});

for (const kind of ['page-cap', 'repeated-cursor', 'missing-cursor', 'malformed-data', 'oversized-page']) {
  test(`hosted post pagination handles ${kind} within bounds`, async () => {
    const { MetaClient } = await import('../worker/src/meta-client.js');
    let calls = 0;
    const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => {
      calls += 1;
      const payload = { data: kind === 'oversized-page' ? Array.from({ length: 51 }, (_, id) => ({ id: String(id) })) : [],
        paging: { next: 'https://untrusted.invalid', cursors: { after: kind === 'repeated-cursor' ? 'same' : `cursor-${calls}` } } };
      if (kind === 'missing-cursor') delete payload.paging.cursors;
      if (kind === 'malformed-data') payload.data = null;
      return Response.json(payload);
    } });
    if (kind === 'malformed-data') await assert.rejects(client.publishedPosts('page-1', 1), { code: 'OMELETTE_POST_SCAN_INVALID' });
    else {
      const result = await client.publishedPosts('page-1', 1);
      assert.equal(result.scanIncomplete, true);
      assert.ok(result.data.length <= 200);
    }
    assert.equal(calls, kind === 'page-cap' ? 4 : kind === 'repeated-cursor' ? 2 : 1);
  });
}

for (const declaredLength of [true, false]) {
  test(`Worker GET stops oversized ${declaredLength ? 'declared' : 'streamed'} responses before parsing`, async () => {
    const { MetaClient } = await import('../worker/src/meta-client.js');
    let cancelled = false;
    let reads = 0;
    const stream = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() { cancelled = true; }
    });
    const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => new Response(stream, {
      headers: declaredLength ? { 'content-length': String(3 * 1024 * 1024) } : {}
    }) });
    await assert.rejects(client.publishedPosts('page-1', 1), { code: 'OMELETTE_META_RESPONSE_TOO_LARGE' });
    assert.equal(cancelled, true);
    assert.ok(reads <= (declaredLength ? 1 : 4));
  });
}

for (const content of ['not JSON', 'null', '[]']) {
  test('Worker GET rejects invalid JSON or result shape instead of returning an empty successful lookup', async () => {
    const { MetaClient } = await import('../worker/src/meta-client.js');
    const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => new Response(content) });
    await assert.rejects(client.publishedPosts('page-1', 1), { code: 'OMELETTE_META_RESPONSE_INVALID' });
  });
}

test('Worker GET deadline cancels a stalled body and rejects its read', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  const originalTimeout = AbortSignal.timeout;
  const abort = new AbortController();
  let cancelled = false;
  AbortSignal.timeout = (duration) => {
    assert.equal(duration, 15_000);
    return abort.signal;
  };
  try {
    const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => new Response(new ReadableStream({
      pull() { queueMicrotask(() => abort.abort(new DOMException('Timed out', 'TimeoutError'))); },
      cancel() { cancelled = true; }
    })) });
    await assert.rejects(client.publishedPosts('page-1', 1), { name: 'TimeoutError' });
    assert.equal(cancelled, true);
  } finally { AbortSignal.timeout = originalTimeout; }
});

test('Worker bounded GET retains structured Meta error categories', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => Response.json({
    error: { code: 190, error_subcode: 463, message: 'Synthetic expired token', is_transient: false }
  }, { status: 400 }) });
  await assert.rejects(client.publishedPosts('page-1', 1), (error) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.graphCode, 190);
    assert.equal(error.graphSubcode, 463);
    assert.equal(error.hasGraphError, true);
    return true;
  });
});

for (const status of [301, 302, 303, 304, 307, 308]) {
  test(`Worker GET rejects HTTP ${status} without following its target`, async () => {
    const { MetaClient } = await import('../worker/src/meta-client.js');
    let calls = 0;
    let cancelled = false;
    const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async (url, options) => {
      calls += 1;
      assert.equal(new URL(url).host, 'graph.facebook.com');
      assert.equal(options.redirect, 'manual');
      return new Response(status === 304 ? null : new ReadableStream({ cancel() { cancelled = true; } }), {
        status, headers: { location: 'https://untrusted.invalid/private-target' }
      });
    } });
    await assert.rejects(client.publishedPosts('page-1', 1), (error) => {
      assert.equal(error.code, 'OMELETTE_META_REDIRECT');
      assert.equal(error.statusCode, status);
      assert.doesNotMatch(error.message, /private-target|synthetic/);
      return true;
    });
    assert.equal(calls, 1);
    if (status !== 304) assert.equal(cancelled, true);
  });
}

for (const [status, expected] of [[403, 'reconnect-required'], [429, 'retrying'], [500, 'retrying']]) {
  for (const body of ['', '<html>private intermediary error</html>', 'null']) {
    test(`Worker GET preserves HTTP ${status} category when its error body is not a JSON object`, async () => {
      const { MetaClient } = await import('../worker/src/meta-client.js');
      const { classifyPublishFailure } = await import('../worker/src/post-workflow-core.js');
      const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => new Response(body, { status }) });
      await assert.rejects(client.publishedPosts('page-1', 1), (error) => {
        assert.equal(error.statusCode, status);
        assert.equal(error.graphCode, 0);
        assert.equal(error.hasGraphError, false);
        assert.equal(classifyPublishFailure(error), expected);
        assert.doesNotMatch(error.message, /private intermediary/);
        return true;
      });
    });
  }
}

test('Worker GET HTTP error status never bypasses the response size limit', async () => {
  const { MetaClient } = await import('../worker/src/meta-client.js');
  const client = new MetaClient({ accessToken: 'synthetic', fetchImpl: async () => new Response('denied', {
    status: 403, headers: { 'content-length': String(3 * 1024 * 1024) }
  }) });
  await assert.rejects(client.publishedPosts('page-1', 1), { code: 'OMELETTE_META_RESPONSE_TOO_LARGE' });
});
