const fs = require('fs');
const path = require('path');
const { resolveOmeletteDataDir } = require('../../src/shared/data-paths');

let safeStorage = null;
try {
  ({ safeStorage } = require('electron'));
} catch {}

const CONFIG_DIR = path.join(resolveOmeletteDataDir(), 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'omelette-config.json');
const SECURE_SENTINEL = '__omelette_secure_v1__';
const SECURE_STORAGE_ERROR_CODE = 'OMELETTE_SECURE_STORAGE_UNAVAILABLE';
const CREDENTIAL_DECRYPT_ERROR_CODE = 'OMELETTE_CREDENTIAL_DECRYPT_FAILED';
const SECRET_FIELDS = [
  'appSecret',
  'systemUserToken',
  'userAccessToken',
  'longLivedUserAccessToken',
  'pageToken',
  'pendingOAuthState'
];

function canUseSafeStorage(storage = safeStorage) {
  try {
    return Boolean(storage && typeof storage.isEncryptionAvailable === 'function' && storage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function createSecureStorageError() {
  const error = new Error('Windows secure credential storage is unavailable. Omelette refused to save Meta credentials as plaintext.');
  error.code = SECURE_STORAGE_ERROR_CODE;
  return error;
}

function encryptString(value, storage = safeStorage) {
  if (value && typeof value === 'object' && value[SECURE_SENTINEL] === true) {
    return value;
  }
  if (typeof value !== 'string' || !value) {
    return value;
  }
  if (!canUseSafeStorage(storage)) {
    throw createSecureStorageError();
  }
  const encrypted = storage.encryptString(value);
  return {
    [SECURE_SENTINEL]: true,
    encoding: 'base64',
    value: encrypted.toString('base64')
  };
}

function decryptString(value, storage = safeStorage) {
  if (!value || typeof value !== 'object' || value[SECURE_SENTINEL] !== true) {
    return value;
  }
  if (!canUseSafeStorage(storage)) {
    throw createSecureStorageError();
  }
  try {
    const buffer = Buffer.from(String(value.value || ''), 'base64');
    return storage.decryptString(buffer);
  } catch (error) {
    const decryptionError = new Error('Omelette could not decrypt the stored Meta credentials. The encrypted config was left unchanged.');
    decryptionError.code = CREDENTIAL_DECRYPT_ERROR_CODE;
    decryptionError.cause = error;
    throw decryptionError;
  }
}

function readMaybeProtectedString(value, storage = safeStorage) {
  if (value && typeof value === 'object' && value[SECURE_SENTINEL] === true) {
    return decryptString(value, storage);
  }
  return String(value || '');
}

function protectConfig(data = {}, storage = safeStorage) {
  const next = { ...(data || {}) };
  SECRET_FIELDS.forEach((field) => {
    next[field] = encryptString(next[field], storage);
  });
  if (Array.isArray(next.pages)) {
    next.pages = next.pages.map((page) => ({
      ...page,
      access_token: encryptString(page?.access_token, storage)
    }));
  }
  next.__secureStorage = {
    mode: canUseSafeStorage(storage) ? 'electron-safe-storage' : 'unavailable'
  };
  return next;
}

function restoreConfig(data = {}, storage = safeStorage) {
  const next = { ...(data || {}) };
  SECRET_FIELDS.forEach((field) => {
    next[field] = readMaybeProtectedString(next[field], storage);
  });
  if (Array.isArray(next.pages)) {
    next.pages = next.pages.map((page) => ({
      ...page,
      access_token: readMaybeProtectedString(page?.access_token, storage)
    }));
  }
  if (!next.__secureStorage) {
    next.__secureStorage = { mode: 'legacy-plain' };
  }
  return next;
}

function hasPlaintextSecrets(data = {}) {
  if (SECRET_FIELDS.some((field) => typeof data?.[field] === 'string' && data[field])) {
    return true;
  }
  return Array.isArray(data?.pages) && data.pages.some((page) => typeof page?.access_token === 'string' && page.access_token);
}

async function ensureConfigDir() {
  try {
    await fs.promises.mkdir(CONFIG_DIR, { recursive: true });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
}

async function readConfig() {
  await ensureConfigDir();
  try {
    const raw = await fs.promises.readFile(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const restored = restoreConfig(parsed);
    if (hasPlaintextSecrets(parsed) && canUseSafeStorage()) {
      await writeConfig(restored);
      restored.__secureStorage = { mode: 'electron-safe-storage' };
    }
    return restored;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function writeConfig(data) {
  await ensureConfigDir();
  const protectedConfig = protectConfig(data || {});
  const tempPath = `${CONFIG_FILE}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(protectedConfig, null, 2), 'utf8');
  await fs.promises.rename(tempPath, CONFIG_FILE);
}

module.exports = {
  CONFIG_DIR,
  CONFIG_FILE,
  canUseSafeStorage,
  readConfig,
  writeConfig,
  _internal: {
    hasPlaintextSecrets,
    protectConfig,
    restoreConfig,
    setSafeStorageForTests(storage) {
      safeStorage = storage;
    }
  }
};
