const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildArchiveRuntimeSettings } = require('../src/shared/archive-settings');
const naming = require('../src/shared/archive-file-naming');
const safety = require('../src/backend/archive-safety');

async function fixture(run) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omelette-archive-workflow-'));
  const directory = path.join(root, 'Archive');
  await fs.promises.mkdir(directory);
  const state = { settings: { archive: { enabled: true, customDirectory: directory,
    transferMode: 'copy', autoClearDays: 7, lastAutoClearAt: '2020-01-01T00:00:00Z' } }, queueItems: [] };
  const createContext = () => {
    const context = { fs, os, path, Date, console, ...naming, ...safety,
      app: { getPath: () => root, getAppPath: () => path.join(root, 'app') }, process,
      stateStore: {
        loadRendererState: async () => structuredClone(state),
        updateArchiveSettings: async (patch) => Object.assign(state.settings.archive, patch)
      },
      buildArchiveRuntimeSettings,
      isSupportedMediaPath: (file) => /\.(png|jpe?g)$/i.test(file),
      getBasicArchiveDirectory: () => directory,
      validateArchiveDirectory: (value) => value
    };
    const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
    vm.runInNewContext(source.slice(source.indexOf('async function ensureDirectory('),
      source.indexOf("ipcMain.handle('media:pick'")), context);
    return context;
  };
  try { await run({ root, directory, state, createContext }); }
  finally { await fs.promises.rm(root, { recursive: true, force: true }); }
}

test('archive info is read-only and overdue import preserves copy and move media', async () => {
  for (const mode of ['copy', 'move']) await fixture(async ({ root, directory, state, createContext }) => {
    const old = path.join(directory, 'unmanaged.jpg');
    await fs.promises.writeFile(old, 'keep unmanaged');
    const source = path.join(root, 'new.jpg');
    await fs.promises.writeFile(source, 'new image');
    state.settings.archive.transferMode = mode;
    const archive = createContext();
    await archive.getArchiveInfo();
    assert.equal(await fs.promises.readFile(old, 'utf8'), 'keep unmanaged');
    const imported = await archive.archiveSelectedFiles([source]);
    assert.equal(await fs.promises.readFile(imported.paths[0], 'utf8'), 'new image');
    assert.notEqual(state.settings.archive.lastAutoClearAt, '2020-01-01T00:00:00Z');
    await archive.getArchiveInfo();
    assert.equal(await fs.promises.readFile(imported.paths[0], 'utf8'), 'new image');
  });
});

test('archive cleanup protects pending and draft references and quarantines only owned unused media', async () => {
  await fixture(async ({ root, directory, state, createContext }) => {
    const sources = ['pending.jpg', 'draft.jpg', 'unused.jpg'].map((name) => path.join(root, name));
    for (const file of sources) await fs.promises.writeFile(file, path.basename(file));
    const imported = await createContext().archiveSelectedFiles(sources);
    state.queueItems = [{ status: 'queued', finalMediaPaths: [imported.paths[0]] }];
    const unknown = path.join(directory, 'unknown.jpg');
    await fs.promises.writeFile(unknown, 'unowned');
    const result = await createContext().clearArchive({ protectedPaths: [imported.paths[1]] });
    assert.equal(await fs.promises.readFile(imported.paths[0], 'utf8'), 'pending.jpg');
    assert.equal(await fs.promises.readFile(imported.paths[1], 'utf8'), 'draft.jpg');
    assert.equal(await fs.promises.readFile(unknown, 'utf8'), 'unowned');
    await assert.rejects(fs.promises.access(imported.paths[2]));
    assert.ok(result.quarantineDirectory);
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    const removed = manifest.files.find((entry) => entry.path === imported.paths[2]);
    assert.equal(await fs.promises.readFile(removed.quarantinePath, 'utf8'), 'unused.jpg');
    assert.equal(removed.originalPath, sources[2]);
  });
});

test('archive operations serialize imports against cleanup and preserve interrupted move originals', async () => {
  await fixture(async ({ root, state, createContext }) => {
    state.settings.archive.transferMode = 'move';
    const source = path.join(root, 'new.jpg');
    await fs.promises.writeFile(source, 'new image');
    const archive = createContext();
    const [imported] = await Promise.all([archive.archiveSelectedFiles([source]), archive.clearArchive()]);
    assert.equal(await fs.promises.readFile(imported.paths[0], 'utf8'), 'new image');
    const second = path.join(root, 'second.jpg');
    await fs.promises.writeFile(second, 'second image');
    await assert.rejects(archive.archiveSelectedFiles([second, path.join(root, 'missing.jpg')]));
    assert.equal(await fs.promises.readFile(second, 'utf8'), 'second image');
  });
});

test('queue staging preserves the source even when the configured archive mode is move', async () => {
  await fixture(async ({ root, state, createContext }) => {
    state.settings.archive.transferMode = 'move';
    const source = path.join(root, 'queue-stage.jpg');
    await fs.promises.writeFile(source, 'recoverable image');
    const result = await createContext().archiveSelectedFiles([source], { preserveSource: true });
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'recoverable image');
    assert.equal(await fs.promises.readFile(result.paths[0], 'utf8'), 'recoverable image');
  });
});

test('a mid-import move failure restores earlier source files with recoverable provenance', async (t) => {
  await fixture(async ({ root, directory, state, createContext }) => {
    state.settings.archive.transferMode = 'move';
    const first = path.join(root, 'first.jpg');
    const second = path.join(root, 'second.jpg');
    await fs.promises.writeFile(first, 'first bytes');
    await fs.promises.writeFile(second, 'second bytes');
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, 'rename', async (source, target) => {
      if (source === second) throw new Error('injected move failure');
      return rename(source, target);
    });
    await assert.rejects(createContext().archiveSelectedFiles([first, second]), /move failure/);
    assert.equal(await fs.promises.readFile(first, 'utf8'), 'first bytes');
    assert.equal(await fs.promises.readFile(second, 'utf8'), 'second bytes');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    assert.equal(manifest.files[0].originalPath, first);
  });
});

test('auto-clear persists before import and skips newer owned files after restart', async () => {
  await fixture(async ({ root, state, createContext }) => {
    const first = path.join(root, 'first.jpg');
    await fs.promises.writeFile(first, 'first');
    const initial = await createContext().archiveSelectedFiles([first]);
    state.settings.archive.lastAutoClearAt = '2020-01-01T00:00:00Z';
    const second = path.join(root, 'second.jpg');
    await fs.promises.writeFile(second, 'second');
    const fresh = createContext();
    const originalUpdate = fresh.stateStore.updateArchiveSettings;
    let persisted = false;
    fresh.stateStore.updateArchiveSettings = async (patch) => { persisted = true; return originalUpdate(patch); };
    const copyFile = fs.promises.copyFile;
    const fakeFs = { ...fs, promises: { ...fs.promises, copyFile: async (...args) => {
      assert.equal(persisted, true, 'cleanup timestamp must commit before import');
      return copyFile(...args);
    } } };
    fresh.fs = fakeFs;
    await fresh.archiveSelectedFiles([second]);
    assert.equal(await fs.promises.readFile(initial.paths[0], 'utf8'), 'first');
  });
});
