const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const stateStore = require('./backend/state-store');
const FrameMakerSettings = require('../modules/frame-maker/frame-maker');

let mainWindow = null;
let devLogWindow = null;
const devLogBuffer = [];

function formatLogEntry(level, args) {
  const rendered = args.map((value) => {
    if (typeof value === 'string') {
      return value;
    }
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }).join(' ');
  return `[${new Date().toISOString()}] ${level.toUpperCase()} ${rendered}`;
}

function appendDevLog(level, ...args) {
  const line = formatLogEntry(level, args);
  devLogBuffer.push(line);
  if (devLogBuffer.length > 1000) {
    devLogBuffer.shift();
  }
  if (devLogWindow && !devLogWindow.isDestroyed()) {
    const payload = JSON.stringify(`${line}\n`);
    devLogWindow.webContents.executeJavaScript(
      `window.__appendDevLog && window.__appendDevLog(${payload});`,
      true
    ).catch(() => {});
  }
}

function installDevLogMirrors() {
  const originalLog = console.log.bind(console);
  const originalError = console.error.bind(console);
  const originalWarn = console.warn.bind(console);
  console.log = (...args) => {
    originalLog(...args);
    appendDevLog('log', ...args);
  };
  console.error = (...args) => {
    originalError(...args);
    appendDevLog('error', ...args);
  };
  console.warn = (...args) => {
    originalWarn(...args);
    appendDevLog('warn', ...args);
  };
}

function createDevLogWindow() {
  devLogWindow = new BrowserWindow({
    width: 860,
    height: 520,
    title: 'Omlette Dev Log',
    webPreferences: {
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  const initialLog = devLogBuffer.join('\n');
  const html = `<!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <title>Omlette Dev Log</title>
      <style>
        body { margin: 0; font: 12px/1.45 Consolas, "Courier New", monospace; background: #111827; color: #e5e7eb; }
        header { padding: 10px 14px; border-bottom: 1px solid #374151; background: #0f172a; position: sticky; top: 0; }
        pre { margin: 0; padding: 14px; white-space: pre-wrap; word-break: break-word; }
      </style>
    </head>
    <body>
      <header>Omlette Dev Log</header>
      <pre id="log"></pre>
      <script>
        const log = document.getElementById('log');
        log.textContent = ${JSON.stringify(initialLog)};
        window.__appendDevLog = (chunk) => {
          log.textContent += chunk;
          window.scrollTo(0, document.body.scrollHeight);
        };
      </script>
    </body>
  </html>`;
  devLogWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  devLogWindow.on('closed', () => {
    devLogWindow = null;
  });
}

async function logBootstrap() {
  console.log('Omlette bootstrap starting...');
  try {
    const [rendererState, frameState, commentState] = await Promise.all([
      stateStore.loadRendererState(),
      stateStore.loadFrameMakerState(),
      stateStore.loadCommentState()
    ]);
    console.log('Existing renderer configuration:', {
      graphVersion: rendererState.settings?.graphVersion || '',
      theme: rendererState.settings?.theme || 'light',
      defaultPageId: rendererState.settings?.defaultPageId || '',
      pageCount: Array.isArray(rendererState.settings?.pages) ? rendererState.settings.pages.length : 0,
      hasSystemUserToken: Boolean(rendererState.settings?.systemUserToken),
      hasAppId: Boolean(rendererState.settings?.appId),
      hasAppSecret: Boolean(rendererState.settings?.appSecret)
    });
    if (!rendererState.settings.appId || !rendererState.settings.appSecret) {
      console.log(
        'Onboarding is waiting for your Meta App credentials. Call onboarding.configureApp({ appId, appSecret, redirectUri }) before running startWizard().'
      );
    } else {
      console.log('Meta App credentials detected. Run onboarding.startWizard() to open the OAuth browser flow.');
    }
    console.log('Frame Maker palettes sample:', frameState.palettes);
    console.log('Comment generator schema sample:', commentState.fields || commentState);
    if (process.env.OMLETTE_DISABLE_ONBOARDING !== '0') {
      console.log('Meta onboarding is temporarily disabled (OMLETTE_DISABLE_ONBOARDING !== 0).');
    }
    console.log('Omlette scaffold ready for onboarding, frame maker, and comment generator wiring.');
  } catch (error) {
    console.error('Failed to log bootstrap state:', error);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 760,
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    appendDevLog('renderer', `${message} (${sourceId || 'renderer'}:${line || 0}, level ${level})`);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    appendDevLog('error', 'Renderer process gone', details);
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    appendDevLog('error', 'Window failed to load', { code, description, url });
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  return mainWindow;
}

function getBasicArchiveDirectory() {
  if (app.isPackaged) {
    return path.join(path.dirname(app.getPath('exe')), 'Archive');
  }
  return path.join(app.getAppPath(), 'Archive');
}

function getArchiveDialogStartPath(currentDirectory = '') {
  const preferred = currentDirectory && String(currentDirectory).trim()
    ? String(currentDirectory).trim()
    : getBasicArchiveDirectory();
  if (fs.existsSync(preferred)) {
    return preferred;
  }
  const parent = path.dirname(preferred);
  if (fs.existsSync(parent)) {
    return parent;
  }
  return app.getPath('documents');
}

async function ensureFrameAssetDirectory(type) {
  const assetDirectory = path.join(app.getPath('userData'), 'frame-maker-assets', type);
  await fs.promises.mkdir(assetDirectory, { recursive: true });
  return assetDirectory;
}

async function importFrameGraphics(type, filePaths = []) {
  const assetDirectory = await ensureFrameAssetDirectory(type);
  const imported = [];
  for (const sourcePath of filePaths) {
    if (!sourcePath) {
      continue;
    }
    const extension = path.extname(sourcePath);
    const base = path.basename(sourcePath, extension);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const destinationPath = path.join(assetDirectory, `${base}-${stamp}${extension}`);
    await fs.promises.copyFile(sourcePath, destinationPath);
    imported.push({
      name: path.basename(sourcePath),
      path: destinationPath,
      source: 'imported',
      uploadedAt: new Date().toISOString()
    });
  }
  return imported;
}

async function ensureDirectory(directoryPath) {
  await fs.promises.mkdir(directoryPath, { recursive: true });
}

function normalizeArchiveOptions(archiveOptions = {}) {
  const profile = archiveOptions.profile === 'advanced' ? 'advanced' : 'basic';
  const customDirectory = String(archiveOptions.customDirectory || archiveOptions.directory || '').trim();
  const directory = profile === 'advanced' && customDirectory ? customDirectory : getBasicArchiveDirectory();
  const autoClearDaysRaw = Number(archiveOptions.autoClearDays);
  const autoClearDays = profile === 'advanced' && Number.isFinite(autoClearDaysRaw) && autoClearDaysRaw > 0
    ? Math.floor(autoClearDaysRaw)
    : 0;
  return {
    enabled: Boolean(archiveOptions.enabled),
    profile,
    mode: profile === 'advanced' && archiveOptions.transferMode === 'move' ? 'move' : 'copy',
    directory,
    customDirectory,
    autoClearDays,
    lastAutoClearAt: String(archiveOptions.lastAutoClearAt || '').trim()
  };
}

function buildArchiveFileName(sourcePath) {
  const extension = path.extname(sourcePath);
  const base = path.basename(sourcePath, extension);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${base}-${stamp}${extension}`;
}

async function moveFileSafe(sourcePath, destinationPath) {
  try {
    await fs.promises.rename(sourcePath, destinationPath);
  } catch (error) {
    if (error.code !== 'EXDEV') {
      throw error;
    }
    await fs.promises.copyFile(sourcePath, destinationPath);
    await fs.promises.unlink(sourcePath);
  }
}

async function archiveSelectedFiles(filePaths, archiveOptions = {}) {
  const normalized = await maybeAutoClearArchive(archiveOptions);
  const { directory, mode } = normalized;
  await ensureDirectory(directory);
  const processedPaths = [];

  for (const sourcePath of filePaths) {
    if (!sourcePath) {
      continue;
    }
    const absoluteSource = path.resolve(sourcePath);
    if (path.resolve(path.dirname(absoluteSource)) === path.resolve(directory)) {
      processedPaths.push(absoluteSource);
      continue;
    }
    const destinationPath = path.join(directory, buildArchiveFileName(absoluteSource));
    if (mode === 'move') {
      await moveFileSafe(absoluteSource, destinationPath);
    } else {
      await fs.promises.copyFile(absoluteSource, destinationPath);
    }
    processedPaths.push(destinationPath);
  }

  const info = await getArchiveInfo(normalized);
  return {
    directory,
    paths: processedPaths,
    info
  };
}

async function walkArchive(directory) {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  let fileCount = 0;
  let totalBytes = 0;
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await walkArchive(entryPath);
      fileCount += nested.fileCount;
      totalBytes += nested.totalBytes;
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    const stats = await fs.promises.stat(entryPath);
    fileCount += 1;
    totalBytes += stats.size;
  }
  return { fileCount, totalBytes };
}

async function maybeAutoClearArchive(archiveOptions = {}) {
  const normalized = normalizeArchiveOptions(archiveOptions);
  if (!normalized.enabled || normalized.profile !== 'advanced' || normalized.autoClearDays < 1) {
    return normalized;
  }
  const now = new Date();
  const last = normalized.lastAutoClearAt ? Date.parse(normalized.lastAutoClearAt) : NaN;
  if (!Number.isFinite(last)) {
    return { ...normalized, lastAutoClearAt: now.toISOString() };
  }
  const elapsedMs = now.getTime() - last;
  const thresholdMs = normalized.autoClearDays * 24 * 60 * 60 * 1000;
  if (elapsedMs < thresholdMs) {
    return normalized;
  }
  await ensureDirectory(normalized.directory);
  const entries = await fs.promises.readdir(normalized.directory, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(normalized.directory, entry.name);
    await fs.promises.rm(entryPath, { recursive: true, force: true });
  }));
  return {
    ...normalized,
    lastAutoClearAt: now.toISOString(),
    didAutoClear: true
  };
}

async function getArchiveInfo(archiveOptions = {}) {
  const normalized = await maybeAutoClearArchive(archiveOptions);
  const { directory, enabled, mode, profile, autoClearDays, lastAutoClearAt, didAutoClear } = normalized;
  if (enabled) {
    await ensureDirectory(directory);
  }
  const { fileCount, totalBytes } = await walkArchive(directory);
  return {
    enabled,
    profile,
    mode,
    directory,
    customDirectory: normalized.customDirectory,
    autoClearDays,
    lastAutoClearAt,
    didAutoClear: Boolean(didAutoClear),
    fileCount,
    totalBytes
  };
}

async function clearArchive(archiveOptions = {}) {
  const normalized = normalizeArchiveOptions(archiveOptions);
  const directory = normalized.directory;
  await ensureDirectory(directory);
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(directory, entry.name);
    await fs.promises.rm(entryPath, { recursive: true, force: true });
  }));
  return getArchiveInfo({
    ...normalized,
    lastAutoClearAt: normalized.autoClearDays > 0 ? new Date().toISOString() : normalized.lastAutoClearAt
  });
}

ipcMain.handle('media:pick', async (_event, options = {}) => {
  const result = await dialog.showOpenDialog({
    title: 'Select media',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'mp4', 'mov', 'm4v', 'avi'] }
    ]
  });

  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true };
  }

  if (options?.archive?.enabled) {
    const archived = await archiveSelectedFiles(result.filePaths, options.archive);
    return {
      canceled: false,
      path: archived.paths[0],
      paths: archived.paths,
      archiveInfo: archived.info
    };
  }

  return {
    canceled: false,
    path: result.filePaths[0],
    paths: result.filePaths,
    archiveInfo: await getArchiveInfo(options?.archive || {})
  };
});

ipcMain.handle('archive:select-directory', (event, currentDirectory = '') => {
  try {
    const parentWindow = BrowserWindow.fromWebContents(event.sender) || undefined;
    const selectedPaths = dialog.showOpenDialogSync(parentWindow, {
      title: 'Choose Archive folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: getArchiveDialogStartPath(currentDirectory)
    });
    if (!Array.isArray(selectedPaths) || selectedPaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, directory: selectedPaths[0] };
  } catch (error) {
    return {
      canceled: true,
      error: error?.message || 'Archive folder chooser could not be opened.'
    };
  }
});

ipcMain.handle('archive:get-info', async (_event, archiveOptions = {}) => getArchiveInfo(archiveOptions));
ipcMain.handle('archive:clear', async (_event, archiveOptions = {}) => clearArchive(archiveOptions));
ipcMain.handle('frame:import-graphics', async (event, type = 'background') => {
  const parentWindow = BrowserWindow.fromWebContents(event.sender) || undefined;
  const result = await dialog.showOpenDialog(parentWindow, {
    title: `Import ${type} graphic${type === 'corner' ? '' : 's'}`,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'svg'] }
    ],
    defaultPath: app.getPath('pictures')
  });
  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true, assets: [] };
  }
  const copiedAssets = await importFrameGraphics(type, result.filePaths);
  const frameMaker = new FrameMakerSettings();
  const existingState = await stateStore.loadFrameMakerState();
  frameMaker.hydrate(existingState);
  const assets = copiedAssets.map((asset) => frameMaker.importGraphic(type, asset));
  await stateStore.saveFrameMakerState(frameMaker.snapshot());
  return { canceled: false, assets };
});

installDevLogMirrors();
process.on('uncaughtException', (error) => {
  appendDevLog('error', 'Uncaught exception', error?.stack || error?.message || String(error));
});
process.on('unhandledRejection', (reason) => {
  appendDevLog('error', 'Unhandled rejection', reason);
});

app.whenReady().then(async () => {
  createDevLogWindow();
  await logBootstrap();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createDevLogWindow();
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
