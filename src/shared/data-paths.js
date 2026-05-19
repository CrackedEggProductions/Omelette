const os = require('os');
const path = require('path');

const OMELETTE_DATA_DIR_NAME = 'Omelette';
const LEGACY_DATA_DIR_NAMES = ['omelette-scheduler', 'omlette-scheduler', 'Omlette'];

function getElectronApp() {
  try {
    const { app } = require('electron');
    return app || null;
  } catch {
    return null;
  }
}

function normalizePathForComparison(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveAppDataRoot() {
  const app = getElectronApp();
  if (app && typeof app.getPath === 'function') {
    try {
      return app.getPath('appData');
    } catch {}
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    return process.env.APPDATA;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

function resolveOmeletteDataDir() {
  if (process.env.OMELETTE_DATA_DIR) {
    return path.resolve(process.env.OMELETTE_DATA_DIR);
  }
  return path.join(resolveAppDataRoot(), OMELETTE_DATA_DIR_NAME);
}

function configureElectronUserData(app) {
  const electronApp = app || getElectronApp();
  const dataDir = resolveOmeletteDataDir();
  if (electronApp && typeof electronApp.setPath === 'function') {
    try {
      const currentUserData = electronApp.getPath('userData');
      if (normalizePathForComparison(currentUserData) !== normalizePathForComparison(dataDir)) {
        electronApp.setPath('userData', dataDir);
      }
    } catch {
      try {
        electronApp.setPath('userData', dataDir);
      } catch {}
    }
  }
  return dataDir;
}

function resolveLegacyOmeletteDataDirs() {
  const canonical = resolveOmeletteDataDir();
  const appDataRoot = path.dirname(canonical);
  return [...new Set(
    LEGACY_DATA_DIR_NAMES
      .map((name) => path.join(appDataRoot, name))
      .filter((candidate) => normalizePathForComparison(candidate) !== normalizePathForComparison(canonical))
  )];
}

module.exports = {
  configureElectronUserData,
  normalizePathForComparison,
  resolveAppDataRoot,
  resolveLegacyOmeletteDataDirs,
  resolveOmeletteDataDir
};
