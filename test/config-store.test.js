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
      pages: [{ id: 'page-1', name: 'Page 1', access_token: 'page-token' }]
    });

    const raw = await fs.readFile(configStore.CONFIG_FILE, 'utf8');
    assert.doesNotMatch(raw, /app-secret|user-token|page-token/);
    const restored = await configStore.readConfig();
    assert.equal(restored.appSecret, 'app-secret');
    assert.equal(restored.userAccessToken, 'user-token');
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
