const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const media = require('../src/media-preview');
const source = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');

function loadFunctions(names, values) {
  const context = vm.createContext({ console, crypto: require('node:crypto'), backendStateRevision: -1, scheduleRefreshStopped: false, ...values });
  for (const name of names) {
    const start = source.search(new RegExp(`(?:async )?function ${name}\\(`));
    if (start < 0) continue;
    const tail = source.slice(start);
    const next = tail.slice(1).search(/\n(?:async )?function \w+\(/);
    vm.runInContext(next < 0 ? tail : tail.slice(0, next + 1), context);
  }
  return context;
}

test('calendar deletion goes through backend cancellation and keeps local state on failure', async () => {
  const item = { id: 'post', status: 'queued', hostedPostStatus: 'armed' };
  const state = { data: { queueItems: [item], scheduleSlots: [{ id: 'slot', assignedQueueItemId: 'post' }] } };
  let calls = 0;
  const context = loadFunctions(['mutateScheduledContent', 'deleteQueueItem'], {
    state, normalizeState: value => value, render() {}, setStatusMessage() {},
    markRendererDeletions() {}, persist: async () => {},
    window: { schedulerApi: { mutateScheduledContent: async request => {
      calls++;
      assert.equal(request.action, 'delete-item');
      throw new Error('Cancellation remains uncertain');
    } } }
  });
  await context.deleteQueueItem('post');
  assert.equal(calls, 1);
  assert.equal(state.data.queueItems.length, 1);
  assert.equal(state.data.scheduleSlots.length, 1);
});

test('concurrent direct composer submissions use one stable request identity', async () => {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const requests = [];
  const state = { data: { settings: {} }, draftMediaPath: '', draftMediaPaths: [] };
  const context = loadFunctions(['setComposerBusy', 'publishDirectPostFromComposer'], {
    state, elements: {
      queuePageSelect: { value: 'page' }, queueText: { value: 'Caption' }, queueType: { value: 'text' },
      queueFirstComment: { value: '' }, queueSubmitButton: { disabled: false },
      queueForm: { querySelectorAll: () => [] }
    },
    buildDraftArchiveContext: () => ({}), archiveDraftMediaForSubmit: async () => { await ready; return []; },
    normalizeQueueItemMedia: media.normalizeQueueItemMedia, normalizeState: value => value,
    setStatusMessage() {}, resetQueueForm() {}, closeComposerModal() {}, render() {},
    window: { schedulerApi: {
      publishDirectPost: async payload => { requests.push(payload); }, loadState: async () => state.data
    } }
  });
  const first = context.publishDirectPostFromComposer();
  const second = context.publishDirectPostFromComposer();
  release();
  await Promise.all([first, second]);
  assert.equal(requests.length, 1);
  assert.ok(requests[0].submissionId);
});

test('adding images appends without replacing the draft and cancellation preserves it', async () => {
  let cancelled = false;
  const state = { draftMediaPaths: ['one.png'], draftMediaPath: 'one.png' };
  const context = loadFunctions(['setSelectedMedia', 'pickMediaFor', 'onPickMedia'], {
    state, ...media, elements: { queueType: { value: 'image' } },
    setStatusMessage() {}, renderMediaPreview() {}, renderEditorMediaPreview() {},
    window: { schedulerApi: { pickMedia: async () => cancelled ? { canceled: true } : { paths: ['two.png'] } } }
  });
  await context.onPickMedia();
  assert.deepEqual(Array.from(state.draftMediaPaths), ['one.png', 'two.png']);
  cancelled = true;
  await context.onPickMedia();
  assert.deepEqual(Array.from(state.draftMediaPaths), ['one.png', 'two.png']);
});

test('delivery refresh is not blocked by an open editor or day detail', () => {
  const modal = { classList: { contains: () => false } };
  const context = loadFunctions(['isElementVisible', 'isScheduleAutoRefreshBlocked'], {
    state: {}, document: { hidden: false }, elements: { postEditorModal: modal, dayDetailModal: modal }
  });
  assert.equal(context.isScheduleAutoRefreshBlocked(), false);
});

test('editor archives replacement files before a narrow mutation and keeps drafts on failure', async () => {
  const original = { id: 'post', pageId: 'page', text: 'Before', mediaPaths: ['old.png'] };
  const state = { data: { queueItems: [original], stateRevision: 7 }, editingPostId: 'post', editorMediaPaths: ['new.png'] };
  const calls = [];
  const context = loadFunctions(['setEditorBusy', 'onPostEditorSubmit', 'finalizeArchiveForSavedItem'], {
    state, elements: {
      postEditorForm: { querySelectorAll: () => [] }, postEditorType: { value: 'image' },
      postEditorText: { value: 'After' }, postEditorFirstComment: { value: '' }, postEditorPosition: { value: 'keep' }
    },
    normalizeQueueItemMedia: media.normalizeQueueItemMedia,
    archiveMediaForSubmit: async (paths, context, options) => {
      calls.push('archive'); assert.equal(paths[0], 'new.png');
      assert.equal(options.preserveSource, true); return ['archive/new.png'];
    },
    buildDraftArchiveContext: () => ({}), refreshPostEditorDelivery() {}, setStatusMessage() {},
    normalizeState: value => value, closePostEditor() { throw new Error('Must retain failed draft'); }, render() {},
    queuedItemsSorted: () => [original], persist: async () => {},
    window: { schedulerApi: { finalizeArchiveMove: async () => { calls.push('finalize'); }, mutateScheduledContent: async request => {
      calls.push('mutate'); assert.equal(request.expectedRevision, 7);
      assert.equal(request.updates.mediaPaths[0], 'archive/new.png');
      throw new Error('Cancellation uncertain');
    } } }
  });
  await context.onPostEditorSubmit({ preventDefault() {} });
  assert.deepEqual(calls, ['archive', 'mutate']);
  assert.equal(original.text, 'Before');
  assert.equal(state.editingPostId, 'post');
  assert.equal(state.editorSubmitting, false);
});

test('delivery refresh updates calendar and editor status without replacing draft controls', async () => {
  const state = { data: { stateRevision: 1 }, editorMediaPaths: ['draft.png'] };
  const elements = { postEditorText: { value: 'Unsaved caption' } };
  const rendered = [];
  const context = loadFunctions(['refreshScheduleScreenState'], {
    state, elements, pendingScheduleAutoRefresh: false,
    isScheduleAutoRefreshBlocked: () => false, captureScheduleViewSnapshot: () => ({}),
    restoreScheduleViewSnapshot() {}, normalizeState: value => value, resolveTheme: value => value,
    renderSchedulerHealth() {}, renderPageStatusBanner() {}, renderQueueList() {},
    renderScheduler: () => rendered.push('calendar'), refreshPostEditorDelivery: () => rendered.push('delivery'),
    render() { throw new Error('Full render would clobber editor/settings drafts'); },
    window: { schedulerApi: { loadState: async () => ({ stateRevision: 2, settings: {}, queueItems: [{ status: 'published' }] }) } }
  });
  await context.refreshScheduleScreenState();
  assert.deepEqual(rendered, ['calendar', 'delivery']);
  assert.equal(elements.postEditorText.value, 'Unsaved caption');
  assert.deepEqual(state.editorMediaPaths, ['draft.png']);
  assert.equal(state.data.queueItems[0].status, 'published');
});

test('a late refresh cannot roll back a newer mutation response', async () => {
  let finish;
  const state = { data: { stateRevision: 3, settings: {}, queueItems: ['current'] } };
  const context = loadFunctions(['refreshScheduleScreenState'], {
    state, pendingScheduleAutoRefresh: false, isScheduleAutoRefreshBlocked: () => false,
    captureScheduleViewSnapshot: () => ({}), normalizeState: value => value,
    window: { schedulerApi: { loadState: () => new Promise(resolve => { finish = resolve; }) } }
  });
  const refresh = context.refreshScheduleScreenState();
  state.data.stateRevision = 4;
  finish({ stateRevision: 3, settings: {}, queueItems: ['stale'] });
  await refresh;
  assert.deepEqual(state.data.queueItems, ['current']);
  assert.equal(state.scheduleRefreshInFlight, false);
});


test('backend notifications coalesce, ignore old revisions, and unsubscribe on teardown', async () => {
  let notify;
  let removed = 0;
  const timers = [];
  const listeners = new Map();
  const state = { data: { stateRevision: 4 } };
  const context = loadFunctions(['scheduleBackendStateRefresh', 'startBackendStateRefresh', 'stopScheduleRefresh'], {
    state, backendRefreshTimer: null, unsubscribeBackendState: null,
    pendingScheduleAutoRefresh: false, scheduleAutoRefreshTimer: null, pageStatusRefreshTimer: null,
    isScheduleAutoRefreshBlocked: () => false, flushPendingScheduleAutoRefresh() {},
    document: { addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) },
    window: {
      schedulerApi: { onStateChanged: fn => { notify = fn; return () => { removed++; }; } },
      setTimeout: fn => { timers.push(fn); return timers.length; },
      clearTimeout() {}, clearInterval() {}, addEventListener() {}
    }
  });
  context.startBackendStateRefresh();
  assert.equal(timers.length, 1);
  notify({ stateRevision: 5 }); notify({ stateRevision: 6 }); notify({ stateRevision: 5 });
  assert.equal(timers.length, 1);
  assert.equal(context.backendStateRevision, 6);
  assert.equal(context.pendingScheduleAutoRefresh, true);
  context.stopScheduleRefresh();
  notify({ stateRevision: 7 });
  assert.equal(context.backendStateRevision, 6);
  assert.equal(removed, 1);
  assert.equal(listeners.size, 0);
});

test('notification arriving during a state load schedules another refresh without losing drafts', async () => {
  let finish;
  let scheduled = 0;
  const state = { data: { stateRevision: 4 }, editorMediaPaths: ['draft.png'] };
  const context = loadFunctions(['refreshScheduleScreenState'], {
    state, backendStateRevision: 5, pendingScheduleAutoRefresh: true,
    isScheduleAutoRefreshBlocked: () => false, captureScheduleViewSnapshot: () => ({}),
    restoreScheduleViewSnapshot() {}, normalizeState: value => value, resolveTheme: value => value,
    renderSchedulerHealth() {}, renderPageStatusBanner() {}, renderQueueList() {}, renderScheduler() {}, refreshPostEditorDelivery() {},
    scheduleBackendStateRefresh: () => { scheduled++; },
    window: { schedulerApi: { loadState: () => new Promise(resolve => { finish = resolve; }) } }
  });
  const refresh = context.refreshScheduleScreenState('backend');
  context.backendStateRevision = 6;
  finish({ stateRevision: 5, settings: {} });
  await refresh;
  assert.equal(context.pendingScheduleAutoRefresh, true);
  assert.equal(scheduled, 1);
  assert.deepEqual(state.editorMediaPaths, ['draft.png']);
});

test('hidden renderer defers notification refresh until visible', () => {
  let notify;
  const listeners = new Map();
  let timers = 0;
  const document = { hidden: true, addEventListener: (name, fn) => listeners.set(name, fn) };
  const state = { data: { stateRevision: 1 } };
  const context = loadFunctions(['isScheduleAutoRefreshBlocked', 'scheduleBackendStateRefresh', 'startBackendStateRefresh', 'flushPendingScheduleAutoRefresh'], {
    state, document, backendRefreshTimer: null, unsubscribeBackendState: null, pendingScheduleAutoRefresh: false,
    stopScheduleRefresh() {}, refreshScheduleScreenState: async () => { timers++; },
    window: { schedulerApi: { onStateChanged: fn => { notify = fn; return () => {}; } },
      setTimeout() { throw new Error('Hidden renderer must not schedule work'); }, addEventListener() {} }
  });
  context.startBackendStateRefresh();
  notify({ stateRevision: 2 });
  assert.equal(context.pendingScheduleAutoRefresh, true);
  document.hidden = false;
  listeners.get('visibilitychange')();
  assert.equal(timers, 1);
});

function queueComposerFixture(overrides = {}) {
  const state = {
    activeCategoryId: 'category', composerSlotId: 'slot', editingQueueItemId: '',
    composerSubmissionId: '', composerSubmitting: false,
    draftMediaPaths: ['original.png'], draftMediaPath: 'original.png',
    data: {
      stateRevision: 7,
      categories: [{ id: 'category', pageId: 'page', name: 'Test category' }],
      scheduleSlots: [{ id: 'slot', pageId: 'page', categoryId: 'category', scheduledAt: '2027-01-01T02:00:00Z', assignedQueueItemId: '' }],
      queueItems: []
    }
  };
  const requests = [];
  const archiveRequests = [];
  const finalizeRequests = [];
  const statusMessages = [];
  let resetCount = 0;
  const elements = {
    queueText: { value: 'Draft caption' }, queueType: { value: 'image' },
    queueFirstComment: { value: 'Draft first comment' }, queuePosition: { value: 'bottom' },
    queueSubmitButton: { disabled: false }, queueForm: { querySelectorAll: () => [] }
  };
  const context = loadFunctions(['setComposerBusy', 'onQueueSubmit', 'archiveDraftMediaForSubmit', 'archiveMediaForSubmit', 'finalizeArchiveForSavedItem'], {
    state, elements, isDirectComposerMode: () => false,
    normalizeQueueItemMedia: media.normalizeQueueItemMedia,
    normalizeMediaPathList: media.normalizeMediaPathList,
    normalizeState: value => value, nextQueueOrder: () => 1,
    getArchiveSettings: () => ({ enabled: true, mode: 'move' }),
    buildDraftArchiveContext: () => ({ pageName: 'Fictional Page' }),
    console: { error() {}, warn() {} }, setStatusMessage: message => statusMessages.push(message), render() {},
    resetQueueForm() { resetCount++; }, closeComposerModal() {},
    persist() { throw new Error('Stale snapshot save must not be used'); },
    insertQueueItem() { throw new Error('Do not mutate local queue before durable save'); },
    window: { schedulerApi: {
      archiveMedia: async (paths, options) => {
        archiveRequests.push({ paths, options });
        return { paths: ['archive/image.png'] };
      },
      mutateScheduledContent: async request => { requests.push(request); return state.data; },
      finalizeArchiveMove: async id => { finalizeRequests.push(id); return { warnings: [], finalized: 1 }; }
    } },
    ...overrides
  });
  return { state, elements, context, requests, archiveRequests, finalizeRequests, statusMessages, resets: () => resetCount };
}

test('new queue submission saves only its item and keeps fresh background delivery state', async () => {
  const fixture = queueComposerFixture();
  const oldState = fixture.state.data;
  const freshState = { ...oldState, stateRevision: 8, queueItems: [{ id: 'other', status: 'published' }] };
  fixture.context.window.schedulerApi.mutateScheduledContent = async request => {
    fixture.requests.push(request);
    return freshState;
  };
  await fixture.context.onQueueSubmit({ preventDefault() {} });
  assert.equal(fixture.requests.length, 1);
  const request = fixture.requests[0];
  assert.equal(request.action, 'create-item');
  assert.equal(request.id, fixture.state.composerSubmissionId);
  assert.equal(request.updates.assignedSlotId, 'slot');
  assert.equal(request.position, 'bottom');
  assert.equal(Object.hasOwn(request, 'expectedRevision'), false);
  assert.equal(oldState.queueItems.length, 0);
  assert.equal(oldState.scheduleSlots[0].assignedQueueItemId, '');
  assert.equal(fixture.state.data, freshState);
  assert.equal(fixture.state.data.queueItems[0].status, 'published');
  assert.equal(fixture.archiveRequests[0].options.preserveSource, true);
  assert.deepEqual(fixture.finalizeRequests, [request.id]);
  assert.equal(fixture.resets(), 1);
});

test('failed queue save keeps draft, staged media and stable identity for one safe retry', async () => {
  const fixture = queueComposerFixture();
  const oldState = fixture.state.data;
  fixture.context.window.schedulerApi.mutateScheduledContent = async request => {
    fixture.requests.push(request);
    if (fixture.requests.length === 1) throw new Error('Response lost after saving');
    return oldState;
  };
  await fixture.context.onQueueSubmit({ preventDefault() {} });
  assert.equal(fixture.state.data, oldState);
  assert.equal(fixture.resets(), 0);
  assert.equal(fixture.elements.queueText.value, 'Draft caption');
  assert.equal(fixture.elements.queueFirstComment.value, 'Draft first comment');
  assert.equal(fixture.state.draftMediaPath, 'archive/image.png');
  assert.equal(fixture.state.composerSubmitting, false);
  assert.equal(fixture.requests.length, 1, 'failure must not trigger an automatic retry');
  assert.deepEqual(fixture.finalizeRequests, [], 'uncertain saves must not remove source files');
  await fixture.context.onQueueSubmit({ preventDefault() {} });
  assert.equal(fixture.requests.length, 2);
  assert.equal(fixture.requests[0].id, fixture.requests[1].id);
  assert.equal(fixture.requests[0].updates.mediaPath, fixture.requests[1].updates.mediaPath);
  assert.ok(fixture.archiveRequests.every(request => request.options.preserveSource === true));
  assert.deepEqual(fixture.finalizeRequests, [fixture.requests[1].id]);
});

test('overlapping queue clicks issue only one create request', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fixture = queueComposerFixture();
  fixture.context.window.schedulerApi.archiveMedia = async () => {
    await gate;
    return { paths: ['archive/image.png'] };
  };
  const first = fixture.context.onQueueSubmit({ preventDefault() {} });
  const second = fixture.context.onQueueSubmit({ preventDefault() {} });
  release();
  await Promise.all([first, second]);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.resets(), 1);
});

test('queue edits retain narrow revision-guarded mutation and source-preserving staging', async () => {
  const fixture = queueComposerFixture();
  fixture.state.editingQueueItemId = 'existing';
  fixture.state.data.queueItems.push({ id: 'existing', status: 'queued', text: 'Old caption', order: 4 });
  await fixture.context.onQueueSubmit({ preventDefault() {} });
  assert.equal(fixture.requests[0].action, 'update-item');
  assert.equal(fixture.requests[0].id, 'existing');
  assert.equal(fixture.requests[0].expectedRevision, 7);
  assert.equal(fixture.archiveRequests[0].options.preserveSource, true);
  assert.deepEqual(fixture.finalizeRequests, ['existing']);
});

test('removed selected slot or edited item cannot silently become a new unscheduled item', async () => {
  for (const missing of ['slot', 'item']) {
    const fixture = queueComposerFixture();
    if (missing === 'slot') fixture.state.data.scheduleSlots = [];
    else fixture.state.editingQueueItemId = 'missing';
    await fixture.context.onQueueSubmit({ preventDefault() {} });
    assert.equal(fixture.requests.length, 0);
    assert.equal(fixture.archiveRequests.length, 0);
    assert.equal(fixture.resets(), 0);
    assert.equal(fixture.state.draftMediaPath, 'original.png');
  }
});

test('ordinary archive callers retain their existing mode unless source preservation is requested', async () => {
  const fixture = queueComposerFixture();
  await fixture.context.archiveMediaForSubmit(['original.png']);
  assert.equal(fixture.archiveRequests[0].options.mode, 'move');
  assert.equal(fixture.archiveRequests[0].options.preserveSource, false);
});

test('multiple staged images are saved before their source move is finalized', async () => {
  const fixture = queueComposerFixture();
  let saved;
  const pendingSave = new Promise(resolve => { saved = resolve; });
  fixture.state.draftMediaPaths = ['first.png', 'second.png'];
  fixture.context.window.schedulerApi.archiveMedia = async (paths, options) => {
    assert.deepEqual(Array.from(paths), ['first.png', 'second.png']);
    assert.equal(options.preserveSource, true);
    return { paths: ['archive/first.png', 'archive/second.png'] };
  };
  fixture.context.window.schedulerApi.mutateScheduledContent = async request => {
    fixture.requests.push(request);
    await pendingSave;
    return fixture.state.data;
  };
  const submission = fixture.context.onQueueSubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.requests.length, 1);
  assert.deepEqual(Array.from(fixture.requests[0].updates.mediaPaths), ['archive/first.png', 'archive/second.png']);
  assert.deepEqual(fixture.finalizeRequests, []);
  assert.equal(fixture.resets(), 0);
  saved();
  await submission;
  assert.deepEqual(fixture.finalizeRequests, [fixture.requests[0].id]);
  assert.equal(fixture.resets(), 1);
});

test('post-save archive failures warn without resubmitting or retaining a duplicate draft', async () => {
  for (const failure of ['warning', 'throw']) {
    const fixture = queueComposerFixture();
    let finalizations = 0;
    fixture.context.window.schedulerApi.finalizeArchiveMove = async id => {
      finalizations++;
      assert.equal(id, fixture.requests[0].id);
      if (failure === 'throw') throw new Error('File operation response lost');
      return { finalized: 0, warnings: ['Source has changed since staging'] };
    };
    await fixture.context.onQueueSubmit({ preventDefault() {} });
    assert.equal(fixture.requests.length, 1);
    assert.equal(finalizations, 1);
    assert.equal(fixture.resets(), 1);
    assert.equal(fixture.state.composerSubmitting, false);
    assert.match(fixture.statusMessages.at(-1), /^Queue item added to Test category/);
    assert.match(fixture.statusMessages.at(-1), /Archive move incomplete/);
    assert.match(fixture.statusMessages.at(-1), /already saved—do not submit it again/);
  }
});

test('an archive no-op after a successful save does not incorrectly report a failed move', async () => {
  const fixture = queueComposerFixture();
  fixture.context.window.schedulerApi.finalizeArchiveMove = async () => ({ finalized: 0, warnings: [] });
  await fixture.context.onQueueSubmit({ preventDefault() {} });
  assert.equal(fixture.resets(), 1);
  assert.doesNotMatch(fixture.statusMessages.at(-1), /incomplete/);
});

test('post editor finalizes all staged media only after saving and separates archive warnings', async () => {
  for (const outcome of ['complete', 'warning', 'throw']) {
    const original = { id: 'post', pageId: 'page', text: 'Before' };
    const state = { data: { queueItems: [original], stateRevision: 7 }, editingPostId: 'post', editorMediaPaths: ['one.png', 'two.png'] };
    const calls = [];
    const messages = [];
    const context = loadFunctions(['setEditorBusy', 'onPostEditorSubmit', 'finalizeArchiveForSavedItem'], {
      state, elements: {
        postEditorForm: { querySelectorAll: () => [] }, postEditorType: { value: 'image' },
        postEditorText: { value: 'After' }, postEditorFirstComment: { value: '' }, postEditorPosition: { value: 'keep' }
      },
      console: { warn() {} }, normalizeQueueItemMedia: media.normalizeQueueItemMedia,
      archiveMediaForSubmit: async (paths, _context, options) => {
        calls.push('stage'); assert.deepEqual(Array.from(paths), ['one.png', 'two.png']);
        assert.equal(options.preserveSource, true); return ['archive/one.png', 'archive/two.png'];
      },
      buildDraftArchiveContext: () => ({}), refreshPostEditorDelivery() {},
      setStatusMessage: message => messages.push(message), normalizeState: value => value,
      closePostEditor: () => calls.push('close'), render() {}, queuedItemsSorted: () => [original],
      window: { schedulerApi: {
        mutateScheduledContent: async request => {
          calls.push('save'); assert.equal(request.id, 'post');
          assert.deepEqual(Array.from(request.updates.mediaPaths), ['archive/one.png', 'archive/two.png']);
          return { ...state.data, stateRevision: 8 };
        },
        finalizeArchiveMove: async id => {
          calls.push('finalize'); assert.equal(id, 'post'); assert.equal(state.data.stateRevision, 8);
          if (outcome === 'throw') throw new Error('Archive unavailable');
          return { finalized: outcome === 'complete' ? 2 : 1, warnings: outcome === 'complete' ? [] : ['Second source changed'] };
        }
      } }
    });
    await context.onPostEditorSubmit({ preventDefault() {} });
    assert.deepEqual(calls, ['stage', 'save', 'finalize', 'close']);
    assert.equal(state.editorSubmitting, false);
    assert.match(messages.at(-1), /^Post updated\./);
    if (outcome === 'complete') assert.equal(messages.at(-1), 'Post updated.');
    else assert.match(messages.at(-1), /already saved—do not submit it again/);
  }
});
