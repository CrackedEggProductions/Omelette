const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { mediaReferences } = require('../src/shared/ipc-security');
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
    let publisherChain = Promise.resolve();
    const service = {
      ensureReady: async () => {},
      _runPublisherTask: (task) => {
        const run = publisherChain.then(task, task);
        publisherChain = run.catch(() => {});
        return run;
      }
    };
    const context = { fs, os, path, Date, console, crypto, mediaReferences, ...naming, ...safety,
      getBackendService: () => service,
      app: { getPath: () => root, getAppPath: () => path.join(root, 'app') }, process,
      stateStore: {
        assertStorageHealthy: () => {},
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

async function stagedMove(run) {
  await fixture(async (setup) => {
    const { root, state, createContext } = setup;
    state.settings.archive.transferMode = 'move';
    const source = path.join(root, 'staged.jpg');
    await fs.promises.writeFile(source, 'original image bytes');
    const archive = createContext();
    const staged = await archive.archiveSelectedFiles([source], { preserveSource: true });
    const destination = staged.paths[0];
    const save = () => { state.queueItems = [{ id: 'saved-post', finalMediaPaths: [destination] }]; };
    await run({ ...setup, source, destination, archive, save });
  });
}

test('only a durable saved post completes staged Cut and Paste, retaining recoverable original bytes', async () => {
  await stagedMove(async ({ archive, source, destination, directory, save }) => {
    await assert.rejects(archive.finalizeArchiveMove('saved-post'), /successfully saved/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
    save();
    // A rejected save can retry the already-archived draft without losing its receipt.
    await archive.archiveSelectedFiles([destination], { preserveSource: true });
    const result = await archive.finalizeArchiveMove('saved-post');
    assert.equal(result.finalized, 1);
    assert.equal(result.warnings.length, 0);
    await assert.rejects(fs.promises.access(source), { code: 'ENOENT' });
    assert.equal(await fs.promises.readFile(destination, 'utf8'), 'original image bytes');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    assert.equal(await fs.promises.readFile(manifest.files[0].moveRecoveryPath, 'utf8'), 'original image bytes');
    assert.equal(manifest.files[0].pendingMove, false);
    const repeated = await archive.finalizeArchiveMove('saved-post');
    assert.equal(repeated.finalized, 0);
    assert.equal(repeated.warnings.length, 0);
  });
});

test('Copy mode, disabled Archive, unrelated saves and unchanged files never authorize source removal', async () => {
  for (const kind of ['copy', 'disabled', 'unrelated', 'already-used']) {
    await stagedMove(async ({ archive, source, state, save }) => {
      save();
      if (kind === 'copy') state.settings.archive.transferMode = 'copy';
      if (kind === 'disabled') state.settings.archive.enabled = false;
      if (kind === 'unrelated') state.queueItems[0].finalMediaPaths = [];
      if (kind === 'already-used') state.queueItems.push({ id: 'another-post', mediaPath: source });
      const result = await archive.finalizeArchiveMove('saved-post');
      assert.equal(result.finalized, 0);
      assert.equal(result.warnings.length, kind === 'already-used' ? 1 : 0);
      assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
    });
  }
});

test('restart and manifest substitution do not grant source-removal authority', async () => {
  for (const kind of ['restart', 'manifest']) {
    await stagedMove(async ({ archive, source, directory, createContext, save }) => {
      save();
      if (kind === 'manifest') {
        const file = path.join(directory, '.omelette-archive.json');
        const manifest = JSON.parse(await fs.promises.readFile(file, 'utf8'));
        manifest.files[0].originalPath = path.join(directory, 'arbitrary.jpg');
        await fs.promises.writeFile(file, JSON.stringify(manifest));
      }
      const result = await (kind === 'restart' ? createContext() : archive).finalizeArchiveMove('saved-post');
      assert.equal(result.finalized, 0);
      assert.equal(result.warnings.length, 1);
      assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
    });
  }
});

test('changed source bytes, replaced archive inode, symlinks and hardlinks keep the original', async () => {
  for (const kind of ['source-bytes', 'destination-inode', 'symlink', 'hardlink']) {
    await stagedMove(async ({ archive, source, destination, root, save }) => {
      save();
      if (kind === 'source-bytes') await fs.promises.writeFile(source, 'new bytes');
      if (kind === 'destination-inode') {
        await fs.promises.rename(destination, path.join(root, 'old-archive.jpg'));
        await fs.promises.writeFile(destination, 'original image bytes');
      }
      if (kind === 'symlink') {
        await fs.promises.rename(source, path.join(root, 'real.jpg'));
        await fs.promises.symlink(path.join(root, 'real.jpg'), source);
      }
      if (kind === 'hardlink') await fs.promises.link(source, path.join(root, 'alias.jpg'));
      const result = await archive.finalizeArchiveMove('saved-post');
      assert.equal(result.finalized, 0);
      assert.equal(result.warnings.length, 1);
      assert.equal(await fs.promises.readFile(source, 'utf8'), kind === 'source-bytes' ? 'new bytes' : 'original image bytes');
    });
  }
});

test('uncertain durable storage refuses finalization before any move', async () => {
  await stagedMove(async ({ archive, source, save }) => {
    save();
    archive.stateStore.assertStorageHealthy = () => { throw new Error('uncertain write'); };
    await assert.rejects(archive.finalizeArchiveMove('saved-post'), /uncertain write/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
  });
});

test('cross-device moves fail closed without copy-and-delete fallback', async () => {
  await stagedMove(async ({ archive, source, save }) => {
    save();
    archive.fs = { ...fs, promises: { ...fs.promises, rename: async (from, to) => {
      if (from === source) throw Object.assign(new Error('different filesystem'), { code: 'EXDEV' });
      return fs.promises.rename(from, to);
    }, unlink: async () => assert.fail('must never unlink a source') } };
    const result = await archive.finalizeArchiveMove('saved-post');
    assert.equal(result.finalized, 0);
    assert.equal(result.warnings.length, 1);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
  });
});

test('source substitution at atomic capture restores the captured file without deleting either version', async () => {
  await stagedMove(async ({ archive, source, root, directory, save }) => {
    save();
    const displaced = path.join(root, 'displaced-original.jpg');
    archive.fs = { ...fs, promises: { ...fs.promises, rename: async (from, to) => {
      if (from === source) {
        await fs.promises.rename(source, displaced);
        await fs.promises.writeFile(source, 'replacement bytes');
      }
      return fs.promises.rename(from, to);
    }, unlink: async () => assert.fail('must not delete captured file') } };
    const result = await archive.finalizeArchiveMove('saved-post');
    assert.equal(result.finalized, 0);
    assert.equal(result.warnings.length, 1);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'replacement bytes');
    assert.equal(await fs.promises.readFile(displaced, 'utf8'), 'original image bytes');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    assert.equal(await fs.promises.readFile(manifest.files[0].moveRecoveryPath, 'utf8'), 'replacement bytes');
  });
});

test('failed post-capture validation never overwrites a newly created source during restoration', async () => {
  await stagedMove(async ({ archive, source, destination, directory, save }) => {
    save();
    archive.fs = { ...fs, promises: { ...fs.promises, rename: async (from, to) => {
      await fs.promises.rename(from, to);
      if (from === source) {
        await fs.promises.writeFile(source, 'new unrelated file');
        await fs.promises.writeFile(destination, 'archive changed concurrently');
      }
    } } };
    const result = await archive.finalizeArchiveMove('saved-post');
    assert.equal(result.finalized, 0);
    assert.equal(result.warnings.length, 1);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'new unrelated file');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    assert.equal(await fs.promises.readFile(manifest.files[0].moveRecoveryPath, 'utf8'), 'original image bytes');
  });
});

test('media changing during staging never authorizes a later move', async () => {
  await fixture(async ({ root, state, createContext }) => {
    state.settings.archive.transferMode = 'move';
    const source = path.join(root, 'changing.jpg');
    await fs.promises.writeFile(source, 'before copy');
    const archive = createContext();
    archive.fs = { ...fs, promises: { ...fs.promises, copyFile: async (...args) => {
      await fs.promises.copyFile(...args);
      await fs.promises.writeFile(source, 'changed during copy');
    } } };
    await assert.rejects(archive.archiveSelectedFiles([source], { preserveSource: true }), /changed during Archive staging/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'changed during copy');
  });
});

function mutationHandler(archive, save) {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  let handler;
  Object.assign(archive, {
    trustedIpc: (_channel, callback) => callback,
    ipcMain: { handle: (_channel, callback) => { handler = callback; } },
    assetAccess: require('../src/shared/ipc-security').createAssetAccess(),
    invokeBackendMethod: (service, _method, args) => service._runPublisherTask(() => save(args[0]))
  });
  vm.runInContext(source.slice(source.indexOf("ipcMain.handle('backend:invoke'"), source.indexOf('installDevLogMirrors();')), archive);
  return handler;
}

function gate() {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  return { wait, release };
}

test('a concurrent save validates media only after finalization and cannot save the removed original', async () => {
  await stagedMove(async ({ archive, source, state, save }) => {
    save();
    const capture = gate();
    const finishCapture = gate();
    archive.fs = { ...fs, promises: { ...fs.promises, rename: async (from, to) => {
      if (from === source) { capture.release(); await finishCapture.wait; }
      return fs.promises.rename(from, to);
    } } };
    const invoke = mutationHandler(archive, async (payload) => {
      state.queueItems.push({ id: payload.id, ...payload.updates });
    });
    await archive.assetAccess.grantMedia([source]);
    const finalize = archive.finalizeArchiveMove('saved-post');
    await capture.wait;
    let validated = false;
    const validate = archive.assetAccess.assertMedia;
    archive.assetAccess.assertMedia = (...args) => { validated = true; return validate(...args); };
    const concurrent = invoke({}, 'mutateScheduledContent', [{ action: 'create-item', id: 'concurrent', updates: { mediaPath: source } }]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(validated, false, 'asset validation must not precede the queued save');
    finishCapture.release();
    assert.equal((await finalize).finalized, 1);
    await assert.rejects(concurrent, /not selected/);
    assert.equal(state.queueItems.length, 1);
  });
});

test('a save admitted first completes before finalizer checks references and preserves its original', async () => {
  await stagedMove(async ({ archive, source, state, save }) => {
    save();
    const saving = gate();
    const finishSave = gate();
    const invoke = mutationHandler(archive, async (payload) => {
      saving.release();
      await finishSave.wait;
      state.queueItems.push({ id: payload.id, ...payload.updates });
    });
    await archive.assetAccess.grantMedia([source]);
    const concurrent = invoke({}, 'mutateScheduledContent', [{ action: 'create-item', id: 'concurrent', updates: { mediaPath: source } }]);
    await saving.wait;
    const finalize = archive.finalizeArchiveMove('saved-post');
    finishSave.release();
    await concurrent;
    const result = await finalize;
    assert.equal(result.finalized, 0);
    assert.match(result.warnings[0], /still referenced/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
    assert.equal(state.queueItems[1].mediaPath, source);
  });
});

test('publisher work already in flight completes before finalizer takes its persisted snapshot', async () => {
  await stagedMove(async ({ archive, source, state, save }) => {
    save();
    const started = gate();
    const finish = gate();
    const publishing = archive.getBackendService()._runPublisherTask(async () => {
      started.release();
      await finish.wait;
      state.queueItems.push({ id: 'publisher-reference', mediaPath: source });
    });
    await started.wait;
    const finalize = archive.finalizeArchiveMove('saved-post');
    finish.release();
    await publishing;
    const result = await finalize;
    assert.equal(result.finalized, 0);
    assert.match(result.warnings[0], /still referenced/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
  });
});

test('manifest failure after capture restores the source and retains both Archive copies', async () => {
  await stagedMove(async ({ archive, source, destination, directory, save }) => {
    save();
    let captured = false;
    archive.fs = { ...fs, promises: { ...fs.promises, rename: async (from, to) => {
      if (captured && from === path.join(directory, '.omelette-archive.json.tmp')) throw new Error('manifest disk failure');
      await fs.promises.rename(from, to);
      if (from === source) captured = true;
    } } };
    const result = await archive.finalizeArchiveMove('saved-post');
    assert.equal(result.finalized, 0);
    assert.match(result.warnings[0], /manifest disk failure/);
    assert.equal(await fs.promises.readFile(source, 'utf8'), 'original image bytes');
    assert.equal(await fs.promises.readFile(destination, 'utf8'), 'original image bytes');
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    assert.equal(await fs.promises.readFile(manifest.files[0].moveRecoveryPath, 'utf8'), 'original image bytes');
  });
});

test('multi-image partial move keeps the saved post and all staged images while reporting the retained original', async () => {
  await fixture(async ({ root, state, createContext }) => {
    state.settings.archive.transferMode = 'move';
    const archive = createContext();
    const first = path.join(root, 'first.jpg');
    const second = path.join(root, 'second.jpg');
    await fs.promises.writeFile(first, 'first image');
    await fs.promises.writeFile(second, 'second image');
    const staged = await archive.archiveSelectedFiles([first, second], { preserveSource: true });
    state.queueItems = [{ id: 'multi', finalMediaPaths: staged.paths }];
    await fs.promises.writeFile(second, 'changed second image');
    const result = await archive.finalizeArchiveMove('multi');
    assert.equal(result.finalized, 1);
    assert.equal(result.warnings.length, 1);
    await assert.rejects(fs.promises.access(first), { code: 'ENOENT' });
    assert.equal(await fs.promises.readFile(second, 'utf8'), 'changed second image');
    assert.equal(await fs.promises.readFile(staged.paths[0], 'utf8'), 'first image');
    assert.equal(await fs.promises.readFile(staged.paths[1], 'utf8'), 'second image');
    assert.equal(state.queueItems[0].id, 'multi');
  });
});
