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
    const frameMaker = await stateStore.loadFrameMakerState();
    const commentGenerator = await stateStore.loadCommentState();
    const statePath = path.join(tempRoot, 'config', 'omelette-state.json');
    const saved = JSON.parse(await fs.readFile(statePath, 'utf8'));

    assert.equal(renderer.settings.archive.profile, 'advanced');
    assert.equal(renderer.settings.calendarViewMode, 'month');
    assert.deepEqual(renderer.settings.emojiUsage, {});
    assert.ok(frameMaker.patterns.length >= 10);
    assert.equal(commentGenerator.fields.length, 0);
    assert.ok(saved.renderer);
    assert.ok(saved.frameMaker);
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
