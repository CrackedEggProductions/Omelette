const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { BACKEND_METHODS, invokeBackendMethod } = require('../src/backend/ipc-methods');

test('backend IPC exposes only the documented method allowlist', () => {
  assert.deepEqual(Object.keys(BACKEND_METHODS).sort(), [
    'cancelHostedPost',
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
    'mutateScheduledContent',
    'onboarding.configure',
    'onboarding.fetchPages',
    'onboarding.getConfig',
    'onboarding.getDiagnostics',
    'onboarding.saveSelection',
    'onboarding.setHostedPublishingEnabled',
    'onboarding.startWizard',
    'publishDirectPost',
    'publishQueueItemNow',
    'refreshHostedPost',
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


test('state-change preload exposes only a validated revision and supports removal', () => {
  const exposed = {};
  const listeners = new Map();
  require('node:vm').runInNewContext(fs.readFileSync(path.resolve(__dirname, '../preload.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (key, value) => { exposed[key] = value; } },
      ipcRenderer: { on: (name, fn) => listeners.set(name, fn), removeListener: name => listeners.delete(name) } })
  });
  const received = [];
  const stop = exposed.schedulerApi.onStateChanged(value => received.push(value));
  const notify = listeners.get('backend:state-changed');
  notify({ sender: 'private' }, { stateRevision: 9, secret: 'must-not-cross' });
  notify({}, { stateRevision: -1 }); notify({}, { stateRevision: '10' });
  assert.deepEqual(JSON.parse(JSON.stringify(received)), [{ stateRevision: 9 }]);
  stop();
  assert.equal(listeners.size, 0);
});

function loadMainFunction(name, values) {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main.js'), 'utf8');
  const start = source.indexOf(`function ${name}(`);
  const tail = source.slice(start);
  const next = tail.slice(1).search(/\n(?:async )?function \w+\(|\napp\.on\(/);
  const context = require('node:vm').createContext({ console, ...values });
  require('node:vm').runInContext(next < 0 ? tail : tail.slice(0, next + 1), context);
  return context;
}

test('quit drains accepted IPC before backend shutdown and does not quit twice', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const calls = [];
  const context = loadMainFunction('handleBeforeQuit', {
    isQuitting: false, quitReady: false, shutdownPromise: null,
    pendingIpcRequests: new Set([pending]),
    backendService: { stopPublisherLoop: () => calls.push('stop'), shutdown: async () => calls.push('drain') },
    app: { quit: () => calls.push('quit') }, dialog: { showMessageBox: async () => {} },
    setTimeout: () => 1, clearTimeout() {}, appendDevLog() {}
  });
  const event = { preventDefault: () => calls.push('prevent') };
  context.handleBeforeQuit(event);
  context.handleBeforeQuit(event);
  assert.deepEqual(calls, ['prevent', 'stop', 'prevent']);
  release();
  await context.shutdownPromise;
  assert.deepEqual(calls, ['prevent', 'stop', 'prevent', 'drain', 'quit']);
  context.handleBeforeQuit(event);
  assert.equal(calls.length, 5);
});

test('shutdown failure keeps app open and never retries work', async () => {
  let messages = 0;
  let quits = 0;
  const context = loadMainFunction('handleBeforeQuit', {
    isQuitting: false, quitReady: false, shutdownPromise: null, pendingIpcRequests: new Set(),
    backendService: { stopPublisherLoop() {}, shutdown: async () => { throw new Error('Uncertain disk write'); } },
    app: { quit: () => { quits++; } }, dialog: { showMessageBox: async () => { messages++; } },
    setTimeout: () => 1, clearTimeout() {}, appendDevLog() {}
  });
  context.handleBeforeQuit({ preventDefault() {} });
  await context.shutdownPromise;
  assert.equal(quits, 0);
  assert.equal(context.isQuitting, true);
  assert.equal(messages, 1);
});

test('IPC closes admission during quit and tracks already accepted requests', async () => {
  let release;
  let handled = 0;
  const context = loadMainFunction('trustedIpc', {
    isQuitting: false, pendingIpcRequests: new Set(), mainWindow: { webContents: {} },
    __dirname: '/synthetic/app', path, assertTrustedSender() {}, validateIpcArguments() {}
  });
  const invoke = context.trustedIpc('test', () => { handled++; return new Promise(resolve => { release = resolve; }); });
  const accepted = invoke({});
  await Promise.resolve();
  assert.equal(context.pendingIpcRequests.size, 1);
  context.isQuitting = true;
  await assert.rejects(invoke({}), /closing/);
  assert.equal(handled, 1);
  release('saved');
  assert.equal(await accepted, 'saved');
  assert.equal(context.pendingIpcRequests.size, 0);
});
