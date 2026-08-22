const assert = require('node:assert/strict');
const test = require('node:test');

const { createCommentGeneratorController } = require('../src/comment-generator-controller');

function createElement() {
  const listeners = new Map();
  const listenerCounts = new Map();
  return {
    classList: {
      values: new Set(['hidden']),
      add(value) {
        this.values.add(value);
      },
      remove(value) {
        this.values.delete(value);
      }
    },
    dataset: {},
    innerHTML: '',
    textContent: '',
    addEventListener(type, listener) {
      listeners.set(type, listener);
      listenerCounts.set(type, (listenerCounts.get(type) || 0) + 1);
    },
    getListener(type) {
      return listeners.get(type);
    },
    getListenerCount(type) {
      return listenerCounts.get(type) || 0;
    },
    querySelector() {
      return null;
    }
  };
}

function createHarness(overrides = {}) {
  const calls = [];
  const elements = {
    addBucketButton: createElement(),
    closeButton: createElement(),
    list: createElement(),
    modal: createElement(),
    openSettingsButton: createElement(),
    status: createElement(),
    toolbarButton: createElement()
  };
  const state = { commentFields: [] };
  const api = {
    async addEntry(...args) {
      calls.push(['addEntry', ...args]);
      return { id: 22 };
    },
    async addField(...args) {
      calls.push(['addField', ...args]);
      return { id: 11 };
    },
    async getFields() {
      calls.push(['getFields']);
      return state.commentFields;
    },
    async moveField(...args) {
      calls.push(['moveField', ...args]);
    },
    async removeEntry(...args) {
      calls.push(['removeEntry', ...args]);
    },
    async removeField(...args) {
      calls.push(['removeField', ...args]);
    },
    async updateEntry(...args) {
      calls.push(['updateEntry', ...args]);
    },
    async updateField(...args) {
      calls.push(['updateField', ...args]);
    }
  };
  let closeSettingsCount = 0;
  let closedCount = 0;
  const controller = createCommentGeneratorController({
    api,
    elements,
    escapeHtml(value) {
      return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    },
    onClose() {
      closedCount += 1;
    },
    onOpen() {
      closeSettingsCount += 1;
    },
    requestFrame(callback) {
      callback();
    },
    state,
    ...overrides
  });

  return {
    api,
    calls,
    controller,
    elements,
    get closedCount() {
      return closedCount;
    },
    get closeSettingsCount() {
      return closeSettingsCount;
    },
    state
  };
}

function createActionTarget(action, bucketId, entryId) {
  return {
    dataset: {
      bucketId: String(bucketId || ''),
      commentAction: action,
      entryId: String(entryId || '')
    }
  };
}

test('comment generator renders escaped buckets and entries', () => {
  const { controller, elements, state } = createHarness();
  state.commentFields = [{
    id: 4,
    name: '<Promo & links>',
    alwaysInclude: true,
    includeProbability: 120,
    entries: [{ id: 9, label: 'Main <link>', text: 'A & B' }]
  }];

  controller.render();

  assert.match(elements.list.innerHTML, /&lt;Promo &amp; links&gt;/);
  assert.match(elements.list.innerHTML, /Main &lt;link&gt;/);
  assert.match(elements.list.innerHTML, /A &amp; B/);
  assert.match(elements.list.innerHTML, /value="100"/);
  assert.match(elements.list.innerHTML, /data-comment-action="remove-entry"/);
});

test('comment generator renders an empty state and survives load failure', async () => {
  const { controller, elements, state } = createHarness({
    api: {
      async getFields() {
        throw new Error('offline');
      }
    }
  });
  state.commentFields = [{ id: 1 }];

  await controller.load();

  assert.deepEqual(state.commentFields, []);
  assert.match(elements.list.innerHTML, /No buckets yet/);
});

test('comment generator owns its modal and event bindings', () => {
  const harness = createHarness();
  harness.controller.bindEvents();
  harness.controller.bindEvents();

  assert.equal(typeof harness.elements.toolbarButton.getListener('click'), 'function');
  assert.equal(typeof harness.elements.list.getListener('click'), 'function');
  assert.equal(typeof harness.elements.list.getListener('change'), 'function');
  assert.equal(harness.elements.toolbarButton.getListenerCount('click'), 1);
  assert.equal(harness.elements.list.getListenerCount('click'), 1);

  harness.controller.open();
  assert.equal(harness.closeSettingsCount, 1);
  assert.equal(harness.elements.modal.classList.values.has('hidden'), false);

  harness.controller.close();
  assert.equal(harness.closedCount, 1);
  assert.equal(harness.elements.modal.classList.values.has('hidden'), true);
});

test('comment generator moves and removes buckets and entries through the API', async () => {
  const harness = createHarness();
  const click = (action, bucketId, entryId) => harness.controller.onListClick({
    target: {
      closest() {
        return createActionTarget(action, bucketId, entryId);
      }
    }
  });

  await click('add-entry', 3);
  await click('move-bucket-down', 3);
  await click('remove-entry', 3, 9);
  await click('remove-bucket', 3);

  assert.deepEqual(harness.calls[0], ['addEntry', 3, {}]);
  assert.deepEqual(harness.calls[2], ['moveField', 3, 1]);
  assert.deepEqual(harness.calls[4], ['removeEntry', 3, 9]);
  assert.deepEqual(harness.calls[6], ['removeField', 3]);
  assert.equal(harness.elements.status.textContent, 'Bucket removed.');
});

test('comment generator adds and toggles buckets through the API', async () => {
  const harness = createHarness();
  harness.state.commentFields = [{ id: 3, alwaysInclude: false, entries: [] }];

  await harness.controller.addBucket();
  await harness.controller.onListClick({
    target: {
      closest() {
        return createActionTarget('toggle-always', 3);
      }
    }
  });

  assert.deepEqual(harness.calls[0], ['addField', '', []]);
  assert.deepEqual(harness.calls[2], ['updateField', 3, { alwaysInclude: true, includeProbability: 100 }]);
  assert.equal(harness.elements.status.textContent, 'Bucket set to always on.');
});

test('comment generator saves bucket probability and entry text changes', async () => {
  const harness = createHarness();

  await harness.controller.onListChange({
    target: {
      dataset: { commentBucketProbability: '7' },
      matches(selector) {
        return selector === '[data-comment-bucket-probability]';
      },
      value: '250'
    }
  });
  await harness.controller.onListChange({
    target: {
      dataset: { commentEntryText: '7:8' },
      matches(selector) {
        return selector === '[data-comment-entry-text]';
      },
      value: 'Updated text'
    }
  });

  assert.deepEqual(harness.calls[0], ['updateField', 7, { includeProbability: 100 }]);
  assert.deepEqual(harness.calls[2], ['updateEntry', 7, 8, { text: 'Updated text' }]);
  assert.equal(harness.elements.status.textContent, 'Entry text saved.');
});
