const fs = require('fs');
const os = require('os');
const path = require('path');

let safeStorage = null;
try {
  ({ safeStorage } = require('electron'));
} catch {}

function resolveOmeletteDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Omelette');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Omelette');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Omelette');
}

const CONFIG_DIR = path.join(resolveOmeletteDataDir(), 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'omelette-config.json');
const SECURE_SENTINEL = '__omelette_secure_v1__';

function canUseSafeStorage() {
  try {
    return Boolean(safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable());
  } catch {
    return false;
  }
}

function encryptString(value) {
  if (typeof value !== 'string' || !value) {
    return value;
  }
  if (!canUseSafeStorage()) {
    return value;
  }
  const encrypted = safeStorage.encryptString(value);
  return {
    [SECURE_SENTINEL]: true,
    encoding: 'base64',
    value: encrypted.toString('base64')
  };
}

function decryptString(value) {
  if (!value || typeof value !== 'object' || value[SECURE_SENTINEL] !== true) {
    return value;
  }
  if (!canUseSafeStorage()) {
    return '';
  }
  try {
    const buffer = Buffer.from(String(value.value || ''), 'base64');
    return safeStorage.decryptString(buffer);
  } catch {
    return '';
  }
}

function readMaybeProtectedString(value) {
  if (value && typeof value === 'object' && value[SECURE_SENTINEL] === true) {
    return decryptString(value);
  }
  return String(value || '');
}

function protectConfig(data = {}) {
  const next = { ...(data || {}) };
  next.appSecret = encryptString(next.appSecret);
  next.systemUserToken = encryptString(next.systemUserToken);
  next.userAccessToken = encryptString(next.userAccessToken);
  next.longLivedUserAccessToken = encryptString(next.longLivedUserAccessToken);
  next.pageToken = encryptString(next.pageToken);
  next.pendingOAuthState = encryptString(next.pendingOAuthState);
  if (Array.isArray(next.pages)) {
    next.pages = next.pages.map((page) => ({
      ...page,
      access_token: encryptString(page?.access_token)
    }));
  }
  next.__secureStorage = {
    mode: canUseSafeStorage() ? 'electron-safe-storage' : 'plain-fallback'
  };
  return next;
}

function restoreConfig(data = {}) {
  const next = { ...(data || {}) };
  next.appSecret = readMaybeProtectedString(next.appSecret);
  next.systemUserToken = readMaybeProtectedString(next.systemUserToken);
  next.userAccessToken = readMaybeProtectedString(next.userAccessToken);
  next.longLivedUserAccessToken = readMaybeProtectedString(next.longLivedUserAccessToken);
  next.pageToken = readMaybeProtectedString(next.pageToken);
  next.pendingOAuthState = readMaybeProtectedString(next.pendingOAuthState);
  if (Array.isArray(next.pages)) {
    next.pages = next.pages.map((page) => ({
      ...page,
      access_token: readMaybeProtectedString(page?.access_token)
    }));
  }
  return next;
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
    return restoreConfig(JSON.parse(raw));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function writeConfig(data) {
  await ensureConfigDir();
  await fs.promises.writeFile(CONFIG_FILE, JSON.stringify(protectConfig(data || {}), null, 2));
}

module.exports = {
  CONFIG_DIR,
  CONFIG_FILE,
  canUseSafeStorage,
  readConfig,
  writeConfig
};
