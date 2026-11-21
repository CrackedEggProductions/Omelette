const test = require('node:test');
const assert = require('node:assert/strict');
const BackendService = require('../src/backend/service');
const stateStore = require('../src/backend/state-store');
const oauthClient = require('../modules/onboarding/oauth-client');

function serviceForTest() {
  return Object.assign(Object.create(BackendService.prototype), {
    publisherTaskChain: Promise.resolve(), ready: Promise.resolve(), publisherTimer: null,
    shuttingDown: false, shutdownPromise: null, lastNotifiedStateRevision: -1,
    onStateChanged: null, rendererState: {}, durableRendererState: {}, pageTokens: new Map([['page', 'synthetic-token']])
  });
}

test('shutdown stops timer, rejects new work and drains accepted work exactly once', async () => {
  const service = serviceForTest();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  service.startPublisherLoop();
  assert.ok(service.publisherTimer);
  const first = service._runPublisherTask(async () => { calls.push('begin'); await gate; calls.push('saved'); });
  await Promise.resolve();
  await Promise.resolve();
  const accepted = service._runPublisherTask(async () => { calls.push('accepted'); });
  const stop = service.shutdown();
  assert.equal(stop, service.shutdown());
  assert.equal(service.publisherTimer, null);
  service.startPublisherLoop();
  assert.equal(service.publisherTimer, null);
  await assert.rejects(service._runPublisherTask(() => calls.push('new')), /closing/);
  assert.deepEqual(calls, ['begin']);
  release();
  await Promise.all([first, accepted, stop]);
  assert.deepEqual(calls, ['begin', 'saved', 'accepted']);
});

test('only durable revision changes notify renderer including saved receipts before an error', async t => {
  const service = serviceForTest();
  const original = stateStore.saveRendererState;
  t.after(() => { stateStore.saveRendererState = original; });
  let revision = 7;
  stateStore.saveRendererState = async () => ({ stateRevision: revision, queueItems: ['private'] });
  const updates = [];
  service.onStateChanged = update => updates.push(update);
  await service._runPublisherTask(() => service._saveRendererState(service.rendererState));
  await service._runPublisherTask(() => service._saveRendererState(service.rendererState));
  await assert.rejects(service._runPublisherTask(async () => { revision = 8; await service._saveRendererState(service.rendererState); throw new Error('Later read failed'); }), /Later read/);
  assert.deepEqual(updates, [{ stateRevision: 7 }, { stateRevision: 8 }]);
  await service.shutdown();
  await service._notifyStateChanged();
  assert.equal(updates.length, 2);
});

test('renderer callback failure does not fail a saved backend operation', async t => {
  const service = serviceForTest();
  const original = stateStore.saveRendererState;
  t.after(() => { stateStore.saveRendererState = original; });
  stateStore.saveRendererState = async () => ({ stateRevision: 4 });
  service.onStateChanged = () => { throw new Error('Renderer destroyed'); };
  assert.equal((await service._runPublisherTask(() => service._saveRendererState(service.rendererState))).stateRevision, 4);
});

test('uncertain storage blocks queued tasks, direct mutation dispatch and successful shutdown', async t => {
  const service = serviceForTest();
  const original = stateStore.assertStorageHealthy;
  const originalPublish = oauthClient.publishFeed;
  t.after(() => { stateStore.assertStorageHealthy = original; oauthClient.publishFeed = originalPublish; });
  const uncertain = Object.assign(new Error('Saved state durability is uncertain'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
  stateStore.assertStorageHealthy = () => { throw uncertain; };
  let dispatched = 0;
  oauthClient.publishFeed = async () => { dispatched++; };
  await assert.rejects(service._runPublisherTask(async () => { dispatched++; }), error => error === uncertain);
  await assert.rejects(service._publishQueueItemLive({ pageId: 'page', type: 'text' }), error => error === uncertain);
  await assert.rejects(service.shutdown(), error => error === uncertain);
  assert.equal(dispatched, 0);
});

test('storage uncertainty between media upload and feed dispatch cannot publish or fall back', async t => {
  const service = serviceForTest();
  const original = stateStore.assertStorageHealthy;
  const upload = oauthClient.uploadPhotoAttachment;
  const publish = oauthClient.publishMultiPhotoFeed;
  t.after(() => { stateStore.assertStorageHealthy = original; oauthClient.uploadPhotoAttachment = upload; oauthClient.publishMultiPhotoFeed = publish; });
  let uncertain = false;
  let published = 0;
  stateStore.assertStorageHealthy = () => {
    if (uncertain) throw Object.assign(new Error('Storage uncertain'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
  };
  oauthClient.uploadPhotoAttachment = async () => { uncertain = true; return { id: 'photo' }; };
  oauthClient.publishMultiPhotoFeed = async () => { published++; };
  await assert.rejects(service._publishQueueItemLive({ pageId: 'page', type: 'image', mediaPaths: ['one.png', 'two.png'] }), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
  assert.equal(published, 0);
});


for (const method of ['publishPhoto', 'schedulePhoto', 'uploadPhotoAttachment', 'publishRegularVideo', 'uploadReelVideo']) {
  test(`${method} checks storage after asynchronous media preparation before HTTP dispatch`, async t => {
    const fs = require('node:fs');
    const https = require('node:https');
    const originalRead = fs.promises.readFile;
    const originalRequest = https.request;
    t.after(() => { fs.promises.readFile = originalRead; https.request = originalRequest; });
    let release;
    fs.promises.readFile = () => new Promise(resolve => { release = resolve; });
    let requests = 0;
    https.request = () => { requests++; throw new Error('Must not reach HTTP'); };
    const uncertain = Object.assign(new Error('Storage uncertainty after file read began'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
    let healthy = true;
    const operation = oauthClient[method]({
      pageId: 'page', accessToken: 'synthetic', filePath: 'synthetic.png', uploadUrl: 'https://example.invalid/upload',
      beforeDispatch: () => { if (!healthy) throw uncertain; }
    });
    healthy = false;
    release(Buffer.from('synthetic media'));
    await assert.rejects(operation, error => error === uncertain);
    assert.equal(requests, 0);
  });
}

for (const method of ['publishFeed', 'scheduleFeed', 'scheduleMultiPhotoFeed', 'publishMultiPhotoFeed', 'startReelUpload', 'finishReelUpload', 'createComment']) {
  test(`${method} propagates the dispatch guard without sending or retrying`, async t => {
    const https = require('node:https');
    const original = https.request;
    t.after(() => { https.request = original; });
    let requests = 0;
    https.request = () => { requests++; throw new Error('Must not reach HTTP'); };
    const uncertain = Object.assign(new Error('Storage uncertainty'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
    await assert.rejects(oauthClient[method]({
      pageId: 'page', objectId: 'comment', accessToken: 'synthetic',
      beforeDispatch: () => { throw uncertain; }
    }), error => error === uncertain);
    assert.equal(requests, 0);
  });
}

async function withRealService(run) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const temp = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'omelette-lifecycle-'));
  const envKeys = ['OMELETTE_CONFIG_DIR', 'OMELETTE_STATE_FILE', 'OMELETTE_BACKUP_DIR'];
  const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  process.env.OMELETTE_CONFIG_DIR = path.join(temp, 'config');
  delete process.env.OMELETTE_STATE_FILE;
  delete process.env.OMELETTE_BACKUP_DIR;
  const modules = ['../src/backend/service', '../src/backend/state-store', '../modules/onboarding/oauth-client'];
  const cached = modules.map(name => [require.resolve(name), require.cache[require.resolve(name)]]);
  cached.forEach(([name]) => { delete require.cache[name]; });
  let service;
  try {
    service = new (require('../src/backend/service'))({ startPublisherLoop: false });
    await service.ensureReady();
    await run(service);
  } finally {
    await service?.shutdown();
    for (const key of envKeys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    cached.forEach(([name, module]) => { if (module) require.cache[name] = module; else delete require.cache[name]; });
    await fs.rm(temp, { recursive: true, force: true });
  }
}

test('actual hosted receipts advance revisions and notify before a later slow lookup finishes', async () => {
  await withRealService(async service => {
    const scheduledAt = id => `2030-01-0${id}T00:00:00.000Z`;
    await service.saveState({
      settings: {}, categories: [{ id: 'category', pageId: 'page' }],
      queueItems: [1, 2].map(id => ({
        id: `item-${id}`, postJobId: `job-${id}`, scheduleRevision: 1, hostedPostStatus: 'waiting',
        hostedPostWorkflowInstanceId: `workflow-${id}`, hostedArmAttemptedAt: '2020-01-01T00:00:00.000Z',
        pageId: 'page', categoryId: 'category', assignedSlotId: `slot-${id}`, assignedScheduledAt: scheduledAt(id),
        type: 'text', text: 'Synthetic', status: 'queued'
      })),
      scheduleSlots: [1, 2].map(id => ({ id: `slot-${id}`, pageId: 'page', categoryId: 'category',
        scheduledAt: scheduledAt(id), publishAt: scheduledAt(id), status: 'scheduled', assignedQueueItemId: `item-${id}` }))
    });
    const initial = service.rendererState.stateRevision;
    let releaseSecond;
    const gate = new Promise(resolve => { releaseSecond = resolve; });
    let firstSaved;
    const observed = new Promise(resolve => { firstSaved = resolve; });
    const revisions = [];
    service.onStateChanged = update => { revisions.push(update.stateRevision); firstSaved(); };
    service._getHostedPostClient = async () => ({
      configured: true, getRevision: async id => {
        if (id === 'job-2') await gate;
        return { job: { status: 'completed', metaPostId: `page_${id}` } };
      }
    });
    let finished = false;
    const sync = service._runPublisherTask(() => service._syncHostedPostJobs()).then(() => { finished = true; });
    try {
      await observed;
      assert.equal(finished, false, 'first saved receipt should not wait for remaining network work');
      assert.ok(revisions[0] > initial);
      const first = await service.loadState();
      assert.equal(first.queueItems[0].status, 'published');
      assert.equal(first.queueItems[1].status, 'queued');
      service.rendererState.queueItems[1].text = 'In-progress, not persisted';
      assert.equal((await service.loadState()).queueItems[1].text, 'Synthetic');
      service.rendererState.queueItems[1].text = 'Synthetic';
      first.queueItems[0].text = 'Caller mutation';
      assert.equal((await service.loadState()).queueItems[0].text, 'Synthetic');
    } finally { releaseSecond(); }
    await sync;
    assert.equal(revisions.length, 2);
    assert.ok(revisions[1] > revisions[0]);
    const final = await service.loadState();
    assert.equal(final.queueItems[1].status, 'published');
    await assert.rejects(service.saveState({ ...final, stateRevision: initial }), /schedule changed/);
    const count = revisions.length;
    await service._saveRendererState(service.rendererState);
    assert.equal(revisions.length, count, 'unchanged saves must not emit repeated notifications');
  });
});


test('cancellation rechecks storage after its read-only eligibility lookup before DELETE', async t => {
  const https = require('node:https');
  const { EventEmitter } = require('node:events');
  const original = https.request;
  t.after(() => { https.request = original; });
  const methods = [];
  let healthy = true;
  const uncertain = Object.assign(new Error('Storage uncertainty during eligibility lookup'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
  https.request = (options, callback) => {
    methods.push(options.method);
    const request = new EventEmitter();
    request.setTimeout = () => {};
    request.write = () => {};
    request.end = () => {
      healthy = false;
      const response = new EventEmitter();
      response.statusCode = 200;
      callback(response);
      response.emit('data', Buffer.from(JSON.stringify({ id: 'post', is_published: false,
        scheduled_publish_time: Math.floor(Date.now() / 1000) + 3600 })));
      response.emit('end');
    };
    return request;
  };
  await assert.rejects(oauthClient.cancelScheduledPost({
    objectId: 'post', accessToken: 'synthetic', beforeDispatch: () => { if (!healthy) throw uncertain; }
  }), error => error === uncertain);
  assert.deepEqual(methods, ['GET']);
});


test('importing an older backup advances the renderer revision and future notifications', async () => {
  await withRealService(async service => {
    await service.saveState({ settings: {}, categories: [], queueItems: [{ id: 'draft', type: 'text', text: 'Earlier draft', status: 'queued' }], scheduleSlots: [] });
    const backup = await service.exportBackup();
    await service.saveState({ ...service.rendererState,
      queueItems: [{ ...service.rendererState.queueItems[0], text: 'Newer draft' }] });
    const beforeImport = service.rendererState.stateRevision;
    const revisions = [];
    service.onStateChanged = update => revisions.push(update.stateRevision);
    // Import/reload checks use no external services in this disposable fixture.
    service._refreshPageTokens = async () => [];
    service._syncHostedCommentJobs = async () => 0;
    service._syncHostedPostJobs = async () => 0;
    await service.importBackup(backup.path);
    const restored = await service.loadState();
    assert.equal(restored.queueItems[0].text, 'Earlier draft');
    assert.ok(restored.stateRevision > beforeImport);
    assert.ok(revisions.some(revision => revision > beforeImport));
    // Restored delivery records retain their recovery fence; a new local category is safe to edit.
    await service.saveState({ ...restored, categories: [{ id: 'fresh-category', name: 'New local category' }] });
    assert.ok(revisions.at(-1) > restored.stateRevision);
    assert.equal(service.rendererState.queueItems[0].text, 'Earlier draft');
    assert.equal(service.rendererState.queueItems[0].recoveryRequired, true);
  });
});
