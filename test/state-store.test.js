const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const stateStoreModulePath = path.resolve(__dirname, '../src/backend/state-store.js');

function clearStateStoreModule() {
  delete require.cache[require.resolve(stateStoreModulePath)];
}

function loadStateStore(tempRoot) {
  process.env.OMELETTE_CONFIG_DIR = path.join(tempRoot, 'config');
  delete process.env.OMELETTE_STATE_FILE;
  delete process.env.OMELETTE_BACKUP_DIR;
  clearStateStoreModule();
  return require(stateStoreModulePath);
}

async function withTempStore(fn) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-state-store-'));
  const originalDataDir = process.env.OMELETTE_DATA_DIR;
  process.env.OMELETTE_DATA_DIR = path.join(tempRoot, 'data', 'Omelette');
  try {
    return await fn(tempRoot);
  } finally {
    delete process.env.OMELETTE_CONFIG_DIR;
    delete process.env.OMELETTE_STATE_FILE;
    delete process.env.OMELETTE_BACKUP_DIR;
    if (originalDataDir === undefined) delete process.env.OMELETTE_DATA_DIR;
    else process.env.OMELETTE_DATA_DIR = originalDataDir;
    clearStateStoreModule();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

test('state store bootstraps default sections inside an isolated temp config dir', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const renderer = await stateStore.loadRendererState();
    const commentGenerator = await stateStore.loadCommentState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));

    assert.equal(renderer.settings.archive.profile, 'advanced');
    assert.equal(renderer.settings.calendarViewMode, 'month');
    assert.deepEqual(renderer.settings.emojiUsage, {});
    assert.equal(commentGenerator.fields.length, 0);
    assert.ok(saved.renderer);
    assert.ok(saved.commentGenerator);
  });
});

test('media folder survives a store restart and stale renderer settings saves', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const stale = await store.loadRendererState();
    const mediaDirectory = path.join(tempRoot, 'my-media');
    await store.updateMediaDirectory(mediaDirectory);
    stale.settings.lastMediaDirectory = path.join(tempRoot, 'stale-folder');
    stale.settings.theme = 'dark';
    await store.saveRendererState(stale);
    const restarted = loadStateStore(tempRoot);
    const restored = await restarted.loadRendererState();
    assert.equal(restored.settings.lastMediaDirectory, mediaDirectory);
    assert.equal(restored.settings.theme, 'dark');
    await restarted.saveCommentState({ fields: [] });
    assert.equal((await loadStateStore(tempRoot).loadRendererState()).settings.lastMediaDirectory, mediaDirectory);
  });
});

test('media folder accepts only absolute local paths without corrupting the saved preference', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const mediaDirectory = path.join(tempRoot, 'media');
    await store.updateMediaDirectory(mediaDirectory);
    for (const invalid of ['', 'relative/path', null, 42, `${tempRoot}\0invalid`]) {
      await assert.rejects(store.updateMediaDirectory(invalid), TypeError);
    }
    assert.equal((await loadStateStore(tempRoot).loadRendererState()).settings.lastMediaDirectory, mediaDirectory);
  });
});

test('state store can export and import backups without touching live repo config', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-15T00:00:00.000Z') });
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const baseRenderer = await stateStore.loadRendererState();

    await stateStore.saveRendererState({
      ...baseRenderer,
      settings: {
        ...baseRenderer.settings,
        theme: 'dark',
        calendarViewMode: 'week',
        emojiUsage: { '🔥': 3, '❤️': 7 },
        archive: {
          ...baseRenderer.settings.archive,
          enabled: true,
          profile: 'advanced',
          transferMode: 'move',
          customDirectory: 'C:\\Archive',
          autoClearDays: 7
        }
      },
      categories: [
        {
          id: 'cat-1',
          pageId: 'page-1',
          name: 'Launches',
          color: '#2563eb',
          cue: 'Launch',
          schedule: {
            time: '07:30',
            weekdays: [0, 2]
          }
        }
      ]
    });

    const backup = await stateStore.exportBackup();

    await stateStore.saveRendererState({
      ...baseRenderer,
      settings: {
        ...baseRenderer.settings,
        theme: 'light'
      },
      categories: []
    });

    await stateStore.importBackup(backup.path);
    const restored = await stateStore.loadRendererState();

    assert.equal(restored.settings.theme, 'dark');
    assert.equal(restored.settings.calendarViewMode, 'week');
    assert.deepEqual(restored.settings.emojiUsage, { '🔥': 3, '❤️': 7 });
    assert.equal(restored.settings.archive.enabled, true);
    assert.equal(restored.settings.archive.transferMode, 'move');
    assert.equal(restored.settings.archive.customDirectory, 'C:\\Archive');
    assert.equal(restored.categories.length, 1);
    assert.equal(restored.categories[0].name, 'Launches');
  });
});

test('state store preserves distinct ordered backups across simultaneous exports and restarts', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-15T00:00:00.000Z') });
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    await stateStore.loadRendererState();
    const first = await stateStore.exportBackup();
    const simultaneous = await Promise.all([stateStore.exportBackup(), stateStore.exportBackup()]);
    const restartedStore = loadStateStore(tempRoot);
    const afterRestart = await restartedStore.exportBackup();
    const exportedPaths = [first.path, ...simultaneous.map((backup) => backup.path), afterRestart.path];

    assert.equal(new Set(exportedPaths).size, 4);
    assert.equal([...exportedPaths].sort().at(-1), afterRestart.path);
    const files = await fs.readdir(path.join(tempRoot, 'config', 'backups'));
    assert.equal(files.filter((name) => name.endsWith('.json')).length, 5);
  });
});

test('state store strips legacy renderer secrets before returning or exporting state', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const baseRenderer = await stateStore.loadRendererState();

    await stateStore.saveRendererState({
      ...baseRenderer,
      settings: {
        ...baseRenderer.settings,
        systemUserToken: 'system-token',
        appSecret: 'app-secret',
        pageToken: 'page-token',
        userAccessToken: 'user-token',
        longLivedUserAccessToken: 'long-user-token',
        pendingOAuthState: 'oauth-state',
        pages: [{ id: 'page-1', name: 'Main Page', access_token: 'page-token' }]
      }
    });

    const renderer = await stateStore.loadRendererState();
    const backup = await stateStore.exportBackup();
    const backupJson = JSON.parse(await fs.readFile(backup.path, 'utf8'));

    assert.equal(renderer.settings.systemUserToken, '');
    assert.equal(renderer.settings.appSecret, '');
    assert.equal(renderer.settings.pageToken, '');
    assert.equal(renderer.settings.userAccessToken, '');
    assert.equal(renderer.settings.longLivedUserAccessToken, '');
    assert.equal(renderer.settings.pendingOAuthState, '');
    assert.equal(renderer.settings.pages[0].access_token, undefined);
    assert.equal(backupJson.renderer.settings.appSecret, '');
    assert.equal(backupJson.renderer.settings.pages[0].access_token, undefined);
  });
});

test('state store writes rolling backup snapshots when renderer state changes', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const baseRenderer = await stateStore.loadRendererState();

    await stateStore.saveRendererState({
      ...baseRenderer,
      settings: {
        ...baseRenderer.settings,
        theme: 'dark'
      },
      categories: [
        {
          id: 'cat-1',
          pageId: 'page-1',
          name: 'Queue',
          color: '#111827',
          cue: 'Queue'
        }
      ]
    });

    const backupDir = path.join(tempRoot, 'config', 'backups');
    const backupFiles = (await fs.readdir(backupDir))
      .filter((name) => name.endsWith('.json'))
      .sort()
      .reverse();

    assert.ok(backupFiles.length >= 1);

    const backupJson = JSON.parse(await fs.readFile(path.join(backupDir, backupFiles[0]), 'utf8'));
    assert.equal(backupJson.renderer.settings.theme, 'dark');
    assert.equal(backupJson.renderer.categories.length, 1);
  });
});

test('state store skips disk and backup writes when normalized state is unchanged', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const renderer = await stateStore.loadRendererState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    const backupDir = path.join(tempRoot, 'config', 'backups');
    const beforeState = await fs.stat(statePath);
    const beforeBackups = (await fs.readdir(backupDir)).filter((name) => name.endsWith('.json'));

    await new Promise((resolve) => setTimeout(resolve, 20));
    await stateStore.saveRendererState(renderer);

    const afterState = await fs.stat(statePath);
    const afterBackups = (await fs.readdir(backupDir)).filter((name) => name.endsWith('.json'));
    assert.equal(afterState.mtimeMs, beforeState.mtimeMs);
    assert.deepEqual(afterBackups.sort(), beforeBackups.sort());
  });
});

test('state store restores the latest valid backup when the live state file is corrupted', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const baseRenderer = await stateStore.loadRendererState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    const backupDir = path.join(tempRoot, 'config', 'backups');

    await stateStore.saveRendererState({
      ...baseRenderer,
      settings: {
        ...baseRenderer.settings,
        theme: 'dark'
      },
      categories: [
        {
          id: 'cat-1',
          pageId: 'page-1',
          name: 'Recovered',
          color: '#2563eb',
          cue: 'Recovered'
        }
      ],
      scheduleSlots: [
        {
          id: 'slot-1',
          pageId: 'page-1',
          categoryId: 'cat-1',
          scheduledAt: '2026-04-26T07:30:00.000Z'
        }
      ]
    });

    await fs.writeFile(statePath, Buffer.alloc(4096));
    const restored = await stateStore.loadRendererState();

    assert.equal(restored.settings.theme, 'dark');
    assert.equal(restored.categories.length, 1);
    assert.equal(restored.categories[0].name, 'Recovered');
    assert.equal(restored.scheduleSlots.length, 1);

    const repaired = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(repaired.renderer.categories[0].name, 'Recovered');

    const backupFiles = await fs.readdir(backupDir);
    assert.ok(backupFiles.some((name) => name.startsWith('omelette-state-corrupt-')));
    assert.ok(backupFiles.some((name) => name.startsWith('omelette-backup-') && name.endsWith('.json')));
  });
});

test('state store accepts UTF-8 BOM-prefixed JSON state files', async () => {
  await withTempStore(async (tempRoot) => {
    const stateStore = loadStateStore(tempRoot);
    const baseRenderer = await stateStore.loadRendererState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');

    const payload = {
      renderer: {
        ...baseRenderer,
        categories: [
          {
            id: 'cat-bom',
            pageId: 'page-1',
            name: 'BOM Safe',
            color: '#2563eb',
            cue: 'BOM'
          }
        ]
      },
      commentGenerator: {
        fields: []
      }
    };
    await fs.writeFile(statePath, `\uFEFF${JSON.stringify(payload, null, 2)}`, 'utf8');

    const renderer = await stateStore.loadRendererState();

    assert.equal(renderer.categories.length, 1);
    assert.equal(renderer.categories[0].name, 'BOM Safe');
  });
});

test('recovery skips structurally invalid newer backups and holds restored jobs', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    renderer.queueItems = [{ id: 'uncertain', status: 'queued', postJobId: 'remote-job' }];
    renderer.scheduleSlots = [{ id: 'pending', status: 'scheduled' }];
    await store.saveRendererState(renderer);
    const backupDir = path.join(tempRoot, 'config', 'backups');
    const invalid = [{}, { unrelated: true }, { renderer: { queueItems: 'wrong' } },
      { version: 999, renderer, commentGenerator: { fields: [] } }];
    for (const [index, payload] of invalid.entries()) {
      const file = path.join(backupDir, `invalid-${index}.json`);
      await fs.writeFile(file, JSON.stringify(payload));
      const later = new Date(Date.now() + (index + 1) * 10000);
      await fs.utimes(file, later, later);
    }
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    await fs.writeFile(statePath, 'broken state');
    const recovered = await store.loadRendererState();
    assert.equal(recovered.queueItems[0]?.id, 'uncertain');
    assert.equal(recovered.queueItems[0].recoveryRequired, true);
    assert.equal(recovered.scheduleSlots[0].recoveryRequired, true);
    assert.equal(recovered.recovery.required, true);
    const preserved = (await fs.readdir(backupDir)).find((name) => name.startsWith('omelette-state-corrupt-'));
    assert.equal(await fs.readFile(path.join(backupDir, preserved), 'utf8'), 'broken state');
  });
});

test('corrupt state without valid recovery reports an error instead of silently resetting', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    await fs.mkdir(path.join(tempRoot, 'config', 'backups'), { recursive: true });
    await fs.writeFile(path.join(tempRoot, 'config', 'omelette-state.json'), '{}');
    await fs.writeFile(path.join(tempRoot, 'config', 'backups', 'unrelated.json'), '{"other":true}');
    await assert.rejects(store.loadRendererState(), { code: 'OMELETTE_STATE_CORRUPT' });
    assert.equal(await fs.readFile(path.join(tempRoot, 'config', 'omelette-state.json'), 'utf8'), '{}');
  });
});

test('manual backup import rejects wrong section types and marks legacy jobs for recovery', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    const backup = path.join(tempRoot, 'manual.json');
    await fs.writeFile(backup, JSON.stringify({ renderer: { queueItems: 'wrong' } }));
    await assert.rejects(store.importBackup(backup), /valid|state|structure/i);
    await fs.writeFile(backup, JSON.stringify({ renderer: { ...renderer,
      queueItems: [{ id: 'legacy', status: 'queued' }, { id: 'live', status: 'published', publishedPostId: 'receipt' }] } }));
    await store.importBackup(backup);
    const restored = await store.loadRendererState();
    assert.equal(restored.queueItems[0].recoveryRequired, true);
    assert.equal(restored.queueItems[1].publishedPostId, 'receipt');
  });
});

test('stale renderer saves cannot roll back the committed archive cleanup timestamp', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const stale = await store.loadRendererState();
    await store.updateArchiveSettings({ lastAutoClearAt: '2026-10-01T00:00:00.000Z' });
    await store.saveRendererState({ ...stale, categories: [{ id: 'new-category' }] });
    const saved = await store.loadRendererState();
    assert.equal(saved.settings.archive.lastAutoClearAt, '2026-10-01T00:00:00.000Z');
    assert.equal(saved.categories[0].id, 'new-category');
  });
});

test('new state, backup and corrupt-preservation files are private on POSIX', { skip: process.platform === 'win32' }, async () => {
  const previousUmask = process.umask(0);
  try {
    await withTempStore(async (tempRoot) => {
      const store = loadStateStore(tempRoot);
      await store.loadRendererState();
      const config = path.join(tempRoot, 'config');
      const backupDir = path.join(config, 'backups');
      const statePath = path.join(config, 'omelette-state.json');
      assert.equal((await fs.stat(config)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(backupDir)).mode & 0o777, 0o700);
      assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600);
      await fs.chmod(statePath, 0o644);
      await fs.writeFile(statePath, 'broken state');
      await store.loadRendererState();
      assert.equal((await fs.stat(statePath)).mode & 0o777, 0o600);
      for (const name of await fs.readdir(backupDir)) {
        assert.equal((await fs.stat(path.join(backupDir, name))).mode & 0o777, 0o600);
      }
    });
  } finally {
    process.umask(previousUmask);
  }
});

function traceStorageHandles(t, events, failSync = () => false) {
  const originalOpen = fs.open;
  t.mock.method(fs, 'open', async (filePath, flags, mode) => {
    const handle = await originalOpen(filePath, flags, mode);
    const kind = flags === 'r' ? 'directory' : String(filePath).endsWith('.tmp') ? 'state' : 'backup';
    events.push(`open:${kind}`);
    return {
      writeFile: (...args) => handle.writeFile(...args),
      sync: async () => {
        events.push(`sync:${kind}`);
        if (failSync(kind)) throw Object.assign(new Error('Synthetic disk sync failure'), { code: 'EIO' });
        await handle.sync();
      },
      close: async () => {
        events.push(`close:${kind}`);
        await handle.close();
      }
    };
  });
}

test('failed media-folder persistence keeps the previously durable folder', async (t) => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const originalDirectory = path.join(tempRoot, 'original-media');
    await store.updateMediaDirectory(originalDirectory);
    traceStorageHandles(t, [], (kind) => kind === 'state');
    await assert.rejects(store.updateMediaDirectory(path.join(tempRoot, 'new-media')), { code: 'EIO' });
    assert.equal((await loadStateStore(tempRoot).loadRendererState()).settings.lastMediaDirectory, originalDirectory);
  });
});

test('state data is flushed before replacement and backup data before successful return', async (t) => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    const events = [];
    traceStorageHandles(t, events);
    const originalRename = fs.rename;
    t.mock.method(fs, 'rename', async (...args) => {
      events.push('rename');
      return originalRename(...args);
    });
    await store.saveRendererState({ ...renderer, categories: [{ id: 'durable' }] });
    assert.ok(events.indexOf('sync:state') < events.indexOf('close:state'));
    assert.ok(events.indexOf('close:state') < events.indexOf('rename'));
    assert.ok(events.indexOf('rename') < events.indexOf('sync:backup'));
    if (process.platform !== 'win32') {
      assert.ok(events.indexOf('rename') < events.indexOf('sync:directory'));
      assert.ok(events.indexOf('sync:backup') < events.lastIndexOf('sync:directory'));
    }
  });
});

test('file sync failure keeps previous state and backups and closes its handle', async (t) => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    const config = path.join(tempRoot, 'config');
    const statePath = path.join(config, 'omelette-state.json');
    const before = await fs.readFile(statePath, 'utf8');
    const backups = await fs.readdir(path.join(config, 'backups'));
    const events = [];
    let fail = true;
    traceStorageHandles(t, events, (kind) => fail && kind === 'state');
    await assert.rejects(store.saveRendererState({ ...renderer, categories: [{ id: 'not-committed' }] }), { code: 'EIO' });
    assert.equal(await fs.readFile(statePath, 'utf8'), before);
    assert.deepEqual(await fs.readdir(path.join(config, 'backups')), backups);
    assert.ok(events.includes('close:state'));
    assert.equal((await fs.readdir(config)).some((name) => name.endsWith('.tmp')), false);
    fail = false;
    const saved = await store.saveRendererState({ ...renderer, categories: [{ id: 'retry-save' }] });
    assert.equal(saved.stateRevision, renderer.stateRevision + 1);
    assert.equal((await store.loadRendererState()).categories[0].id, 'retry-save');
  });
});

test('rename failure preserves prior state and never overwrites a legacy temporary file', async (t) => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    const config = path.join(tempRoot, 'config');
    const statePath = path.join(config, 'omelette-state.json');
    const before = await fs.readFile(statePath, 'utf8');
    await fs.writeFile(`${statePath}.tmp`, 'existing recovery evidence');
    t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('Synthetic rename failure'), { code: 'EACCES' }); });
    await assert.rejects(store.saveRendererState({ ...renderer, categories: [{ id: 'not-committed' }] }), { code: 'EACCES' });
    assert.equal(await fs.readFile(statePath, 'utf8'), before);
    assert.equal(await fs.readFile(`${statePath}.tmp`, 'utf8'), 'existing recovery evidence');
    assert.deepEqual((await fs.readdir(config)).filter((name) => name.endsWith('.tmp')), ['omelette-state.json.tmp']);
  });
});

for (const failingKind of ['directory', 'backup']) {
  test(`post-replacement ${failingKind} sync failure latches uncertainty without rolling state back`, {
    skip: failingKind === 'directory' && process.platform === 'win32'
  }, async (t) => {
    await withTempStore(async (tempRoot) => {
      const store = loadStateStore(tempRoot);
      const renderer = await store.loadRendererState();
      const config = path.join(tempRoot, 'config');
      const backupDir = path.join(config, 'backups');
      const backupsBefore = await fs.readdir(backupDir);
      const events = [];
      traceStorageHandles(t, events, (kind) => kind === failingKind);
      let uncertainty;
      await assert.rejects(store.saveRendererState({ ...renderer, categories: [{ id: 'replaced' }] }), (error) => {
        uncertainty = error;
        assert.equal(error.code, 'OMELETTE_STATE_DURABILITY_UNCERTAIN');
        assert.equal(error.stateCommitted, true);
        assert.equal(error.cause.code, 'EIO');
        return true;
      });
      const replaced = JSON.parse(await fs.readFile(path.join(config, 'omelette-state.json'), 'utf8'));
      assert.equal(replaced.renderer.categories[0].id, 'replaced');
      assert.deepEqual(await fs.readdir(backupDir), backupsBefore);
      assert.ok(events.includes(`close:${failingKind}`));
      const eventCount = events.length;
      assert.throws(() => store.assertStorageHealthy(), (error) => error === uncertainty);
      await assert.rejects(store.loadRendererState(), (error) => error === uncertainty);
      await assert.rejects(store.saveRendererState(replaced.renderer), (error) => error === uncertainty);
      assert.equal(events.length, eventCount);
      // A fresh store can inspect the valid retained replacement. No automatic
      // retry or rollback occurs within the process that saw the uncertain save.
      const restartedStore = loadStateStore(tempRoot);
      assert.equal((await restartedStore.loadRendererState()).categories[0].id, 'replaced');
    });
  });
}

test('recovery snapshot failure latches uncertainty after retaining restored state and corrupt original', async (t) => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const renderer = await store.loadRendererState();
    await store.saveRendererState({ ...renderer, queueItems: [{ id: 'recover-me', status: 'queued' }] });
    const config = path.join(tempRoot, 'config');
    const statePath = path.join(config, 'omelette-state.json');
    const backupDir = path.join(config, 'backups');
    const backupsBefore = (await fs.readdir(backupDir)).sort();
    await fs.writeFile(statePath, 'corrupt original');
    let replacementSynced = false;
    traceStorageHandles(t, [], (kind) => {
      if (kind === 'state') replacementSynced = true;
      return replacementSynced && kind === 'backup';
    });
    let uncertainty;
    await assert.rejects(store.loadRendererState(), (error) => {
      uncertainty = error;
      assert.equal(error.code, 'OMELETTE_STATE_DURABILITY_UNCERTAIN');
      assert.equal(error.stateCommitted, true);
      assert.equal(error.cause.code, 'EIO');
      return true;
    });
    const recovered = JSON.parse(await fs.readFile(statePath, 'utf8'));
    assert.equal(recovered.renderer.queueItems[0].id, 'recover-me');
    assert.equal(recovered.renderer.queueItems[0].recoveryRequired, true);
    assert.equal(recovered.renderer.recovery.required, true);
    const files = await fs.readdir(backupDir);
    assert.deepEqual(files.filter((name) => name.endsWith('.json')).sort(), backupsBefore);
    const corruptCopy = files.find((name) => name.startsWith('omelette-state-corrupt-'));
    assert.equal(await fs.readFile(path.join(backupDir, corruptCopy), 'utf8'), 'corrupt original');
    assert.throws(() => store.assertStorageHealthy(), (error) => error === uncertainty);
    await assert.rejects(store.loadRendererState(), (error) => error === uncertainty);
    await assert.rejects(store.saveRendererState(renderer), (error) => error === uncertainty);
  });
});

test('Windows path flushes files without attempting unsupported directory handles', async (t) => {
  await withTempStore(async (tempRoot) => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    try {
      const events = [];
      traceStorageHandles(t, events);
      const store = loadStateStore(tempRoot);
      await store.loadRendererState();
      assert.ok(events.includes('sync:state'));
      assert.ok(events.includes('sync:backup'));
      assert.equal(events.includes('open:directory'), false);
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
  });
});

test('renderer revisions advance only for durable content changes across background and settings saves', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const initial = await store.loadRendererState();
    assert.equal(initial.stateRevision, 0);
    const scheduled = await store.saveRendererState({ ...initial,
      stateRevision: 999, scheduleSlots: [{ id: 'slot', status: 'scheduled' }] });
    assert.equal(scheduled.stateRevision, 1);
    const config = path.join(tempRoot, 'config');
    const backupsBefore = await fs.readdir(path.join(config, 'backups'));
    const unchanged = await store.saveRendererState({ ...scheduled, stateRevision: -1 });
    assert.equal(unchanged.stateRevision, 1);
    assert.deepEqual(await fs.readdir(path.join(config, 'backups')), backupsBefore);
    await store.saveCommentState({ fields: [{ id: 'field' }] });
    assert.equal((await store.loadRendererState()).stateRevision, 1);
    const published = await store.saveRendererState({ ...scheduled,
      scheduleSlots: [{ id: 'slot', status: 'published', publishedPostId: 'synthetic-post' }] });
    assert.equal(published.stateRevision, 2);
    await store.updateArchiveSettings({ autoClearDays: 14 });
    assert.equal((await store.loadRendererState()).stateRevision, 3);
    await store.updateArchiveSettings({ autoClearDays: 14 });
    assert.equal((await store.loadRendererState()).stateRevision, 3);
    assert.equal(JSON.parse(await fs.readFile(path.join(config, 'omelette-state.json'), 'utf8')).renderer.stateRevision, 3);
  });
});

test('historical imports advance current revision while preserving imported content and source bytes', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const initial = await store.loadRendererState();
    const backup = await store.exportBackup();
    const source = await fs.readFile(backup.path, 'utf8');
    const first = await store.saveRendererState({ ...initial, categories: [{ id: 'newer' }] });
    await store.saveRendererState({ ...first, categories: [{ id: 'newest' }] });
    await store.importBackup(backup.path);
    const imported = await store.loadRendererState();
    assert.equal(imported.stateRevision, 3);
    assert.deepEqual(imported.categories, []);
    assert.equal(imported.recovery.required, true);
    assert.equal(await fs.readFile(backup.path, 'utf8'), source);
    const updated = await store.saveRendererState({ ...imported, categories: [{ id: 'after-import' }] });
    assert.equal(updated.stateRevision, 4);
    const foreignBackup = path.join(tempRoot, 'higher-revision.json');
    await fs.writeFile(foreignBackup, JSON.stringify({ renderer: { ...initial, stateRevision: 50 } }));
    await store.importBackup(foreignBackup);
    assert.equal((await store.loadRendererState()).stateRevision, 51);
  });
});

test('corruption recovery never reuses an older revision already observed by the running app', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    const initial = await store.loadRendererState();
    const first = await store.saveRendererState({ ...initial, queueItems: [{ id: 'old', status: 'queued' }] });
    const older = await store.exportBackup();
    await store.saveRendererState({ ...first, queueItems: [{ id: 'new', status: 'queued' }] });
    const config = path.join(tempRoot, 'config');
    const backupDir = path.join(config, 'backups');
    for (const file of await fs.readdir(backupDir)) {
      const target = path.join(backupDir, file);
      if (target !== older.path) await fs.writeFile(target, '{}');
    }
    await fs.writeFile(path.join(config, 'omelette-state.json'), 'broken');
    const recovered = await store.loadRendererState();
    assert.equal(recovered.stateRevision, 3);
    assert.equal(recovered.queueItems[0].id, 'old');
    assert.equal(recovered.queueItems[0].recoveryRequired, true);
    assert.equal((await store.saveRendererState({ ...recovered, categories: [{ id: 'after-recovery' }] })).stateRevision, 4);
  });
});

test('revision exhaustion fails before replacing state rather than wrapping or losing precision', async () => {
  await withTempStore(async (tempRoot) => {
    const store = loadStateStore(tempRoot);
    await store.loadRendererState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    const payload = JSON.parse(await fs.readFile(statePath, 'utf8'));
    payload.renderer.stateRevision = Number.MAX_SAFE_INTEGER;
    const before = JSON.stringify(payload);
    await fs.writeFile(statePath, before);
    await assert.rejects(store.saveRendererState({ ...payload.renderer, categories: [{ id: 'overflow' }] }), {
      code: 'OMELETTE_STATE_REVISION_EXHAUSTED'
    });
    assert.equal(await fs.readFile(statePath, 'utf8'), before);
  });
});
