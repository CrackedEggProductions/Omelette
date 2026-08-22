const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BACKEND_METHODS, invokeBackendMethod } = require('../src/backend/ipc-methods');

test('backend IPC exposes only the documented method allowlist', () => {
  assert.deepEqual(Object.keys(BACKEND_METHODS).sort(), [
    'commentGenerator.addEntry',
    'commentGenerator.addField',
    'commentGenerator.getFields',
    'commentGenerator.moveField',
    'commentGenerator.removeEntry',
    'commentGenerator.removeField',
    'commentGenerator.updateEntry',
    'commentGenerator.updateField',
    'exportBackup',
    'generateComment',
    'importBackup',
    'loadState',
    'onboarding.configure',
    'onboarding.fetchPages',
    'onboarding.getConfig',
    'onboarding.getDiagnostics',
    'onboarding.saveSelection',
    'onboarding.startWizard',
    'publishDirectPost',
    'publishQueueItemNow',
    'runPublisherNow',
    'saveState',
    'testAllConnections',
    'testConnection'
  ]);
});

test('preload backend calls stay synchronized with the main-process allowlist', () => {
  const preloadSource = fs.readFileSync(path.resolve(__dirname, '../preload.js'), 'utf8');
  const exposedMethods = [...preloadSource.matchAll(/invokeBackend\('([^']+)'/g)]
    .map((match) => match[1])
    .sort();

  assert.deepEqual(exposedMethods, Object.keys(BACKEND_METHODS).sort());
});

test('backend IPC forwards positional arguments to the intended service method', async () => {
  const calls = [];
  const backend = {
    publishDirectPost: async (payload) => {
      calls.push(['publishDirectPost', payload]);
      return { ok: true };
    },
    updateCommentEntry: async (fieldId, entryId, updates) => {
      calls.push(['updateCommentEntry', fieldId, entryId, updates]);
      return { ok: true };
    }
  };

  await invokeBackendMethod(backend, 'publishDirectPost', [{ text: 'Post' }]);
  await invokeBackendMethod(backend, 'commentGenerator.updateEntry', ['field-1', 'entry-1', { text: 'Updated' }]);

  assert.deepEqual(calls, [
    ['publishDirectPost', { text: 'Post' }],
    ['updateCommentEntry', 'field-1', 'entry-1', { text: 'Updated' }]
  ]);
});

test('backend IPC rejects methods outside the allowlist', () => {
  assert.throws(
    () => invokeBackendMethod({}, 'constructor', []),
    /Unsupported backend method: constructor/
  );
});
