const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { assertTrustedSender, validateIpcArguments, createAssetAccess, isAllowedDocument, isSafeExternalUrl } = require('../src/shared/ipc-security');

test('only the main window main frame at the expected document may invoke privileged IPC', () => {
  const documentPath = path.resolve(__dirname, '../src/index.html');
  const mainFrame = { url: pathToFileURL(documentPath).href };
  const sender = { mainFrame };
  assert.doesNotThrow(() => assertTrustedSender({ sender, senderFrame: mainFrame }, sender, documentPath));
  for (const event of [{ sender: {}, senderFrame: mainFrame }, { sender, senderFrame: { ...mainFrame } },
    { sender }, { sender: null, senderFrame: null }]) {
    assert.throws(() => assertTrustedSender(event, sender, documentPath), /Untrusted/);
  }
  mainFrame.url = 'https://example.com';
  assert.throws(() => assertTrustedSender({ sender, senderFrame: mainFrame }, sender, documentPath), /Untrusted/);
});

test('IPC validates argument shape before executing any backend or file operation', () => {
  assert.doesNotThrow(() => validateIpcArguments('backend:invoke', ['publishDirectPost', [{ text: 'hello', mediaPaths: [] }]]));
  assert.doesNotThrow(() => validateIpcArguments('backend:invoke', ['importBackup', [undefined]]));
  for (const args of [['saveState', ['bad']], ['publishDirectPost', [[]]], ['loadState', [1]],
    ['publishQueueItemNow', [{}]], ['constructor', []], ['saveState', { queueItems: [] }],
    ['onboarding.setHostedPublishingEnabled', ['true']]]) {
    assert.throws(() => validateIpcArguments('backend:invoke', args), /Invalid|Unsupported/);
  }
  assert.throws(() => validateIpcArguments('media:archive', [['/tmp/a.jpg', 42], {}, {}]), /Invalid/);
  assert.doesNotThrow(() => validateIpcArguments('media:finalize-archive-move', ['saved-item-id']));
  assert.throws(() => validateIpcArguments('media:finalize-archive-move', [{ source: '/tmp/a.jpg' }]), /Invalid/);
  assert.throws(() => validateIpcArguments('media:finalize-archive-move', ['saved-item-id', '/tmp/a.jpg']), /Invalid/);
  assert.throws(() => validateIpcArguments('archive:clear', [JSON.parse('{"__proto__":{"x":1}}')]), /Invalid/);
});

test('media access allows selected assets and saved references without authorizing arbitrary paths', async () => {
  const selected = path.resolve(__dirname, 'security-boundary.test.js');
  const other = path.resolve(__dirname, '../package.json');
  const access = createAssetAccess();
  await assert.rejects(access.assertMedia([selected], {}), /not selected/);
  await access.grantMedia([selected]);
  await access.assertMedia([selected], {});
  await assert.rejects(access.assertMedia([other], {}), /not selected/);
  await access.assertMedia([other], { queueItems: [{ finalMediaPaths: [other] }] });
  await assert.rejects(access.assertMedia([other], { settings: { arbitrary: other } }), /not selected/);
});

test('navigation only admits declared local documents and safe external HTTPS links', () => {
  const entry = path.resolve(__dirname, '../src/index.html');
  assert.equal(isAllowedDocument(`${pathToFileURL(entry).href}#calendar`, [entry]), true);
  assert.equal(isAllowedDocument(pathToFileURL(path.resolve(__dirname, '../preload.js')).href, [entry]), false);
  assert.equal(isSafeExternalUrl('https://www.facebook.com/123/posts/456'), true);
  for (const value of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:password@example.com']) {
    assert.equal(isSafeExternalUrl(value), false);
  }
});

function actualHandlers({ pickerResults, archivedPaths, storedSettings = {}, saveDirectoryError } = {}) {
  const documentPath = path.resolve(__dirname, '../src/index.html');
  const mainFrame = { url: pathToFileURL(documentPath).href };
  const sender = { mainFrame };
  const calls = [];
  const pickerOptions = [];
  const handlers = new Map();
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main.js'), 'utf8');
  const security = require('../src/shared/ipc-security');
  const context = { ...security, path, __dirname: path.dirname(documentPath),
    isQuitting: false, pendingIpcRequests: new Set(),
    mainWindow: { webContents: sender }, assetAccess: security.createAssetAccess(),
    stateStore: {
      loadRendererState: async () => ({ queueItems: [], settings: storedSettings }),
      updateMediaDirectory: async (directory) => {
        if (saveDirectoryError) throw saveDirectoryError;
        storedSettings.lastMediaDirectory = directory;
      }
    },
    ipcMain: { handle: (name, callback) => handlers.set(name, callback) },
    invokeBackendMethod: async (_service, method, args) => { calls.push([method, args]); return {}; },
    getBackendService: () => ({}), getBasicArchiveDirectory: () => path.resolve(__dirname),
    dialog: { showOpenDialog: async (options) => {
      pickerOptions.push(options);
      return pickerResults ? pickerResults.shift() : { canceled: false, filePaths: [__filename] };
    } },
    getArchiveInfo: async () => ({}),
    finalizeArchiveMove: async (id) => { calls.push(['finalizeArchiveMove', id]); return { finalized: 1, warnings: [] }; },
    archiveSelectedFiles: async (paths) => { calls.push(['archive', paths]); return { paths: archivedPaths || paths, info: {} }; }
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('let mediaCommitChain ='), source.indexOf('function serializeArchiveOperation(')), context);
  vm.runInContext(source.slice(source.indexOf('function trustedIpc('), source.indexOf('async function ensureDirectory(')), context);
  vm.runInContext(source.slice(source.indexOf("ipcMain.handle('media:pick'"), source.indexOf('installDevLogMirrors();')), context);
  return { handlers, calls, pickerOptions, context, event: { sender, senderFrame: mainFrame } };
}

test('archive finalization only accepts a saved item ID from the trusted main frame', async () => {
  const { handlers, event, calls } = actualHandlers();
  const finalize = handlers.get('media:finalize-archive-move');
  await assert.rejects(finalize({ ...event, sender: {} }, 'saved-item'), /Untrusted/);
  await assert.rejects(finalize(event, 'saved-item', '/tmp/arbitrary.jpg'), /Invalid/);
  await assert.rejects(finalize(event, { path: '/tmp/arbitrary.jpg' }), /Invalid/);
  assert.equal(calls.length, 0);
  const result = await finalize(event, 'saved-item');
  assert.equal(result.finalized, 1);
  assert.deepEqual(calls, [['finalizeArchiveMove', 'saved-item']]);
});

test('media picker remembers the selected folder through cancellations and empty selections', async () => {
  const alternate = path.resolve(__dirname, '../package.json');
  const { handlers, event, pickerOptions } = actualHandlers({ pickerResults: [
    { canceled: false, filePaths: [__filename] },
    { canceled: true, filePaths: [alternate] },
    { canceled: false, filePaths: [] },
    { canceled: false, filePaths: [alternate] },
    { canceled: true, filePaths: [] }
  ] });
  for (let i = 0; i < 5; i += 1) await handlers.get('media:pick')(event, {});
  assert.deepEqual(pickerOptions.map(options => options.defaultPath), [
    undefined, __dirname, __dirname, __dirname, path.dirname(alternate)
  ]);
});

test('archiving selected media does not change the next picker folder to the archive', async () => {
  const { handlers, event, pickerOptions } = actualHandlers({ pickerResults: [
    { canceled: false, filePaths: [__filename] },
    { canceled: true, filePaths: [] }
  ], archivedPaths: [path.resolve(__dirname, '../package.json')] });
  await handlers.get('media:pick')(event, { archive: { enabled: true } });
  await handlers.get('media:pick')(event, {});
  assert.equal(pickerOptions[1].defaultPath, __dirname);
});

test('a fresh picker handler restores the saved folder after a restart', async () => {
  const storedSettings = {};
  const first = actualHandlers({ storedSettings });
  await first.handlers.get('media:pick')(first.event, {});
  const restarted = actualHandlers({ storedSettings, pickerResults: [{ canceled: true, filePaths: [] }] });
  await restarted.handlers.get('media:pick')(restarted.event, {});
  assert.equal(restarted.pickerOptions[0].defaultPath, __dirname);
});

test('picker persistence failure prevents archiving or success', async () => {
  const error = Object.assign(new Error('Storage uncertain'), { code: 'OMELETTE_STATE_DURABILITY_UNCERTAIN' });
  const { handlers, event, calls } = actualHandlers({ saveDirectoryError: error });
  await assert.rejects(handlers.get('media:pick')(event, { archive: { enabled: true } }), error);
  assert.deepEqual(calls, []);
});

test('registered privileged handlers reject foreign frames and malformed input before side effects', async () => {
  const { handlers, calls, event } = actualHandlers();
  for (const handler of handlers.values()) {
    await assert.rejects(handler({ ...event, senderFrame: { ...event.senderFrame } }), /Untrusted/);
  }
  await assert.rejects(handlers.get('backend:invoke')(event, 'saveState', ['invalid']), /Invalid/);
  await handlers.get('backend:invoke')(event, 'loadState', []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'loadState');
});

test('native picker grants media for archive and publishing while arbitrary IPC paths stay blocked', async () => {
  const { handlers, calls, event } = actualHandlers();
  await assert.rejects(handlers.get('media:archive')(event, [__filename], {}, {}), /not selected/);
  await handlers.get('media:pick')(event, {});
  await handlers.get('media:archive')(event, [__filename], {}, {});
  await handlers.get('backend:invoke')(event, 'publishDirectPost', [{ mediaPaths: [__filename] }]);
  const secret = path.resolve(__dirname, '../package.json');
  await assert.rejects(handlers.get('backend:invoke')(event, 'saveState', [{ queueItems: [{ mediaPaths: [secret] }] }]), /not selected/);
  await assert.rejects(handlers.get('backend:invoke')(event, 'importBackup', [secret]), /not selected/);
  assert.deepEqual(calls.map(([method]) => method), ['archive', 'publishDirectPost']);
});

test('archive directories require native selection and every backend method has a valid schema', async () => {
  const access = createAssetAccess();
  await assert.rejects(access.assertDirectory(__dirname, {}, path.dirname(__dirname)), /not selected/);
  await access.grantDirectory(__dirname);
  await access.assertDirectory(__dirname, {}, path.dirname(__dirname));
  const valid = {
    loadState: [], saveState: [{}], mutateScheduledContent: [{}], exportBackup: [], importBackup: [],
    runPublisherNow: [], publishQueueItemNow: ['id'], cancelHostedPost: ['id'], refreshHostedPost: ['id'],
    testConnection: [], testAllConnections: [], generateComment: [{}], publishDirectPost: [{}],
    'onboarding.configure': [{}], 'onboarding.startWizard': [{}], 'onboarding.fetchPages': [],
    'onboarding.saveSelection': [{}], 'onboarding.getConfig': [], 'onboarding.getDiagnostics': [],
    'onboarding.setHostedPublishingEnabled': [true], 'commentGenerator.getFields': [],
    'commentGenerator.addField': ['', []], 'commentGenerator.updateField': ['id', {}],
    'commentGenerator.removeField': ['id'], 'commentGenerator.moveField': ['id', -1],
    'commentGenerator.addEntry': ['id', {}], 'commentGenerator.updateEntry': ['id', 'entry', {}],
    'commentGenerator.removeEntry': ['id', 'entry']
  };
  assert.deepEqual(Object.keys(valid).sort(), Object.keys(require('../src/backend/ipc-methods').BACKEND_METHODS).sort());
  for (const [method, args] of Object.entries(valid)) {
    assert.doesNotThrow(() => validateIpcArguments('backend:invoke', [method, args]), method);
  }
});

test('window navigation denies unexpected documents and redirects, keeps HTTPS links external', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main.js'), 'utf8');
  const events = {};
  const opened = [];
  let openWindow;
  const window = { webContents: {
    on: (name, callback) => { events[name] = callback; },
    setWindowOpenHandler: (callback) => { openWindow = callback; },
    session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }
  } };
  const context = { mainWindow: window, path, __dirname: path.resolve(__dirname, '../src'),
    isAllowedDocument, openExternalSafe: async (url) => { if (isSafeExternalUrl(url)) opened.push(url); } };
  vm.runInNewContext(source.slice(source.indexOf('function hardenWindowNavigation('), source.indexOf('function showMainWindow(')), context);
  context.hardenWindowNavigation(window);
  let prevented = 0;
  for (const name of ['will-navigate', 'will-redirect']) events[name]({ preventDefault: () => prevented++ }, 'file:///etc/passwd');
  assert.equal(prevented, 2);
  assert.equal(openWindow({ url: 'https://www.facebook.com/123' }).action, 'deny');
  assert.deepEqual(opened, ['https://www.facebook.com/123']);
});
