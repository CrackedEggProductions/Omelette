const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const configStoreModulePath = path.resolve(__dirname, '../modules/onboarding/configStore.js');

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`protected:${value}`, 'utf8'),
    decryptString: (value) => String(value).replace(/^protected:/, '')
  };
}

async function withConfigStore(fn) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omelette-config-store-'));
  process.env.OMELETTE_DATA_DIR = tempRoot;
  delete require.cache[require.resolve(configStoreModulePath)];
  const configStore = require(configStoreModulePath);
  try {
    return await fn(configStore, tempRoot);
  } finally {
    configStore._internal?.setSafeStorageForTests?.(null);
    delete require.cache[require.resolve(configStoreModulePath)];
    delete process.env.OMELETTE_DATA_DIR;
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

test('config store encrypts every persisted credential', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    await configStore.writeConfig({
      appId: 'app-id',
      appSecret: 'app-secret',
      userAccessToken: 'user-token',
      connectionId: 'connection-1',
      connectionSecret: 'connection-secret',
      pages: [{ id: 'page-1', name: 'Page 1', access_token: 'page-token' }]
    });

    const raw = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    assert.doesNotMatch(raw, /app-secret|user-token|page-token|connection-secret/);
    const restored = await configStore.readConfig();
    assert.equal(restored.appSecret, 'app-secret');
    assert.equal(restored.userAccessToken, 'user-token');
    assert.equal(restored.connectionId, 'connection-1');
    assert.equal(restored.connectionSecret, 'connection-secret');
    assert.equal(restored.pages[0].access_token, 'page-token');
    assert.equal(restored.__secureStorage.mode, 'electron-safe-storage');
  });
});

test('config store refuses to persist plaintext credentials when encryption is unavailable', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests({ isEncryptionAvailable: () => false });

    await assert.rejects(
      configStore.writeConfig({ appId: 'app-id', appSecret: 'must-not-leak' }),
      (error) => error?.code === 'OMELETTE_SECURE_STORAGE_UNAVAILABLE'
    );
    await assert.rejects(fs.access(configStore.CONFIG_FILE));
  });
});

test('config store migrates legacy plaintext credentials on read when encryption is available', async () => {
  await withConfigStore(async (configStore) => {
    await fs.mkdir(path.dirname(configStore.CONFIG_FILE), { recursive: true });
    await fs.writeFile(configStore.CONFIG_FILE, JSON.stringify({
      appId: 'app-id',
      appSecret: 'legacy-secret',
      pageToken: 'legacy-page-token'
    }, null, 2));
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());

    const restored = await configStore.readConfig();
    const migratedRaw = await fs.readFile(configStore.CONFIG_FILE, 'utf8');

    assert.equal(restored.appSecret, 'legacy-secret');
    assert.equal(restored.pageToken, 'legacy-page-token');
    assert.doesNotMatch(migratedRaw, /legacy-secret|legacy-page-token/);
  });
});

test('config store rejects the Linux basic_text backend without touching stored credentials', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    await configStore.writeConfig({ appSecret: 'protected-secret' });
    const before = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    configStore._internal.setSafeStorageForTests({
      ...createFakeSafeStorage(),
      getSelectedStorageBackend: () => 'basic_text',
      encryptString: () => assert.fail('basic_text must never encrypt credentials'),
      decryptString: () => assert.fail('basic_text must never decrypt credentials')
    });

    assert.equal(configStore.canUseSafeStorage(), false);
    await assert.rejects(configStore.writeConfig({ appSecret: 'must-not-leak' }), (error) => {
      assert.equal(error.code, 'OMELETTE_SECURE_STORAGE_UNAVAILABLE');
      assert.match(error.message, /KWallet or Secret Service/);
      return true;
    });
    await assert.rejects(configStore.readConfig(), { code: 'OMELETTE_SECURE_STORAGE_UNAVAILABLE' });
    assert.equal(await fs.readFile(configStore.CONFIG_FILE, 'utf8'), before);
  });
});

test('config store supports Linux wallets and fails closed when backend discovery throws', async () => {
  await withConfigStore(async (configStore) => {
    for (const backend of ['kwallet', 'kwallet5', 'kwallet6', 'gnome_libsecret']) {
      configStore._internal.setSafeStorageForTests({
        ...createFakeSafeStorage(),
        getSelectedStorageBackend: () => backend
      });
      assert.equal(configStore.canUseSafeStorage(), true);
      await configStore.writeConfig({ appSecret: 'wallet-secret' });
      assert.equal((await configStore.readConfig()).appSecret, 'wallet-secret');
    }
    configStore._internal.setSafeStorageForTests({
      ...createFakeSafeStorage(),
      getSelectedStorageBackend: () => { throw new Error('wallet unavailable'); }
    });
    assert.equal(configStore.canUseSafeStorage(), false);
    await assert.rejects(configStore.writeConfig({ appSecret: 'must-not-leak' }), {
      code: 'OMELETTE_SECURE_STORAGE_UNAVAILABLE'
    });
  });
});

test('config store refuses to discard encrypted credentials when secure storage becomes unavailable', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    await configStore.writeConfig({ appId: 'app-id', appSecret: 'protected-secret' });
    configStore._internal.setSafeStorageForTests({ isEncryptionAvailable: () => false });

    await assert.rejects(
      configStore.readConfig(),
      (error) => error?.code === 'OMELETTE_SECURE_STORAGE_UNAVAILABLE'
    );
    const raw = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    assert.doesNotMatch(raw, /protected-secret/);
  });
});

test('config store leaves encrypted credentials untouched when decryption fails', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    await configStore.writeConfig({ appId: 'app-id', appSecret: 'protected-secret' });
    const before = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    configStore._internal.setSafeStorageForTests({
      isEncryptionAvailable: () => true,
      decryptString: () => {
        throw new Error('wrong Windows profile');
      }
    });

    await assert.rejects(
      configStore.readConfig(),
      (error) => error?.code === 'OMELETTE_CREDENTIAL_DECRYPT_FAILED'
    );
    assert.equal(await fs.readFile(configStore.CONFIG_FILE, 'utf8'), before);
  });
});

test('overlapping manager updates preserve unrelated settings and committed cache', async () => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    const modulePath = require.resolve('../modules/onboarding/token-manager');
    delete require.cache[modulePath];
    const Manager = require(modulePath);
    const manager = new Manager();
    await manager.persistConfig({ appId: 'app-id' });
    await Promise.all([
      manager.persistConfig({ userAccessToken: 'new-token' }),
      manager.persistConfig({ hostedPostsEnabled: true }),
      manager.persistConfig({ pages: [{ id: 'page', access_token: 'page-token' }] })
    ]);
    const disk = await configStore.readConfig();
    assert.equal(disk.userAccessToken, 'new-token');
    assert.equal(disk.hostedPostsEnabled, true);
    assert.equal(disk.pages[0].id, 'page');
    assert.equal((await manager.getConfig()).hostedPostsEnabled, true);
    delete require.cache[modulePath];
  });
});

test('failed atomic config replacement retains usable disk and cache then allows another update', async (t) => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    const modulePath = require.resolve('../modules/onboarding/token-manager');
    delete require.cache[modulePath];
    const Manager = require(modulePath);
    const manager = new Manager();
    await manager.persistConfig({ appId: 'original', userAccessToken: 'original-token' });
    const prior = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    const rename = fs.rename;
    const mock = t.mock.method(fs, 'rename', async () => { throw new Error('disk replacement failed'); });
    await assert.rejects(manager.persistConfig({ appId: 'lost' }), /replacement failed/);
    assert.equal(await fs.readFile(configStore.CONFIG_FILE, 'utf8'), prior);
    assert.equal((await manager.getConfig()).appId, 'original');
    mock.mock.restore();
    assert.equal(fs.rename, rename);
    await manager.persistConfig({ hostedPostsEnabled: true });
    assert.equal((await configStore.readConfig()).userAccessToken, 'original-token');
    delete require.cache[modulePath];
  });
});

test('config write failures leave prior encrypted config usable and no temporary collision', async (t) => {
  await withConfigStore(async (configStore) => {
    configStore._internal.setSafeStorageForTests(createFakeSafeStorage());
    await configStore.writeConfig({ appId: 'original', userAccessToken: 'saved-token' });
    const prior = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    const write = fs.writeFile;
    const failedWrite = t.mock.method(fs, 'writeFile', async (target, ...args) => {
      if (String(target).endsWith('.tmp')) throw new Error('disk write failed');
      return write(target, ...args);
    });
    await assert.rejects(configStore.updateConfig({ appId: 'uncommitted' }), /disk write failed/);
    assert.equal(await fs.readFile(configStore.CONFIG_FILE, 'utf8'), prior);
    failedWrite.mock.restore();
    await Promise.all([configStore.updateConfig({ hostedPostsEnabled: true }), configStore.updateConfig({ theme: 'dark' })]);
    const restored = await configStore.readConfig();
    assert.equal(restored.userAccessToken, 'saved-token');
    assert.equal(restored.hostedPostsEnabled, true);
    assert.equal(restored.theme, 'dark');
    assert.equal((await fs.readdir(configStore.CONFIG_DIR)).some((name) => name.endsWith('.tmp')), false);
  });
});
