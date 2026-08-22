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
  try {
    return await fn(tempRoot);
  } finally {
    delete process.env.OMELETTE_CONFIG_DIR;
    delete process.env.OMELETTE_STATE_FILE;
    delete process.env.OMELETTE_BACKUP_DIR;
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

test('state store can export and import backups without touching live repo config', async () => {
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
