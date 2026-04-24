const { app, BrowserWindow, dialog, ipcMain, Menu, Tray, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildArchiveRuntimeSettings } = require('./shared/archive-settings');
const stateStore = require('./backend/state-store');
const BackendService = require('./backend/service');
const frameContract = require('../modules/frame-maker/frame-contract');

let mainWindow = null;
let devLogWindow = null;
let replyManagerWindow = null;
let helpWindow = null;
let tray = null;
let backendService = null;
const devLogBuffer = [];
const DEV_LOG_WINDOW_ENABLED = false;
const HELP_PAGES = {
  home: { file: 'index.html', title: 'Omelette Help' },
  gettingStarted: { file: 'getting-started.html', title: 'Omelette Help | Getting Started' },
  troubleshooting: { file: 'troubleshooting.html', title: 'Omelette Help | Troubleshooting' },
  privacy: { file: 'privacy-and-data.html', title: 'Omelette Help | Privacy and Data' },
  releaseNotes: { file: 'release-notes.html', title: 'Omelette Help | Release Notes' }
};

const BACKEND_METHODS = Object.freeze({
  loadState: (backend) => backend.loadState(),
  saveState: (backend, state) => backend.saveState(state),
  exportBackup: (backend) => backend.exportBackup(),
  importBackup: (backend, backupPath) => backend.importBackup(backupPath),
  runPublisherNow: (backend) => backend.runPublisherNow(),
  publishQueueItemNow: (backend, queueItemId) => backend.publishQueueItemNow(queueItemId),
  getCommentsState: (backend) => backend.getCommentsState(),
  refreshCommentsNow: (backend) => backend.refreshCommentsNow(),
  saveCommentsSettings: (backend, settings) => backend.saveCommentsSettings(settings),
  sendCommentReply: (backend, commentId, message) => backend.sendCommentReply(commentId, message),
  updateCommentStatus: (backend, commentId, status) => backend.updateCommentStatus(commentId, status),
  dismissAllOpenComments: (backend) => backend.dismissAllOpenComments(),
  moderateComment: (backend, commentId, action, options) => backend.moderateComment(commentId, action, options),
  testConnection: (backend) => backend.testConnection(),
  testAllConnections: (backend) => backend.testAllConnections(),
  fetchMetricsOverview: (backend, payload) => backend.fetchMetricsOverview(payload),
  previewFrame: (backend, payload) => backend.previewFrame(payload),
  processFrame: (backend, payload) => backend.processFrame(payload),
  generateComment: (backend, payload) => backend.generateComment(payload),
  'onboarding.configure': (backend, payload) => backend.configureOnboarding(payload),
  'onboarding.startWizard': (backend, payload) => backend.startOnboardingWizard(payload),
  'onboarding.fetchPages': (backend) => backend.fetchPageList(),
  'onboarding.saveSelection': (backend, payload) => backend.saveOnboardingPageSelection(payload),
  'onboarding.getConfig': (backend) => backend.getOnboardingConfig(),
  'onboarding.getDiagnostics': (backend) => backend.getOnboardingDiagnostics(),
  'frameMaker.getConfig': (backend) => backend.getFrameConfig(),
  'frameMaker.getPatterns': (backend) => backend.getFramePatterns(),
  'frameMaker.getPalettes': (backend) => backend.getFramePalettes(),
  'frameMaker.getGraphics': (backend, type) => backend.getFrameGraphics(type),
  'frameMaker.getProfiles': (backend) => backend.getFrameProfiles(),
  'frameMaker.addPalette': (backend, name, colors) => backend.addFramePalette(name, colors),
  'frameMaker.lockPalette': (backend, name) => backend.lockFramePalette(name),
  'frameMaker.addPattern': (backend, name, description) => backend.addFramePattern(name, description),
  'frameMaker.lockPattern': (backend, name) => backend.lockFramePattern(name),
  'frameMaker.setSelectedPalette': (backend, name) => backend.setSelectedFramePalette(name),
  'frameMaker.setSelectedPattern': (backend, name) => backend.setSelectedFramePattern(name),
  'frameMaker.setSelectedGraphic': (backend, type, id) => backend.setSelectedFrameGraphic(type, id),
  'frameMaker.setBuilderMode': (backend, mode) => backend.setFrameBuilderMode(mode),
  'frameMaker.setWorkingSettings': (backend, settings) => backend.setFrameWorkingSettings(settings),
  'frameMaker.saveProfile': (backend, name, settings) => backend.saveFrameProfile(name, settings),
  'frameMaker.setSelectedProfile': (backend, id) => backend.setSelectedFrameProfile(id),
  'frameMaker.lockProfile': (backend, id) => backend.lockFrameProfile(id),
  'commentGenerator.getFields': (backend) => backend.getCommentFields(),
  'commentGenerator.addField': (backend, name, entries) => backend.addCommentField(name, entries),
  'commentGenerator.updateField': (backend, fieldId, updates) => backend.updateCommentField(fieldId, updates),
  'commentGenerator.removeField': (backend, fieldId) => backend.removeCommentField(fieldId),
  'commentGenerator.addEntry': (backend, fieldId, entry) => backend.addCommentEntry(fieldId, entry),
  'commentGenerator.updateEntry': (backend, fieldId, entryId, updates) => backend.updateCommentEntry(fieldId, entryId, updates),
  'commentGenerator.removeEntry': (backend, fieldId, entryId) => backend.removeCommentEntry(fieldId, entryId)
});

function getBackendService() {
  if (!backendService) {
    backendService = new BackendService();
  }
  return backendService;
}

function getFrameMakerDefaults() {
  return {
    aliases: { ...frameContract.LEGACY_PATTERN_ALIASES },
    families: frameContract.defaultPatternFamilies(),
    patterns: frameContract.defaultPatterns(),
    workingSettings: frameContract.defaultWorkingSettings()
  };
}

function resolveAppIconPath() {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'build', 'icon.ico'),
        path.join(__dirname, '..', 'build', 'icon.ico')
      ]
    : [
        path.join(__dirname, '..', 'build', 'icon.ico')
      ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function resolveTrayIconPath() {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'build', 'tray-icon.ico'),
        path.join(__dirname, '..', 'build', 'tray-icon.ico'),
        resolveAppIconPath()
      ]
    : [
        path.join(__dirname, '..', 'build', 'tray-icon.ico'),
        resolveAppIconPath()
      ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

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

function isSafeExternalUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isAllowedLocalNavigation(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'file:') {
      return false;
    }
    const targetPath = decodeURIComponent(parsed.pathname);
    const normalizedTarget = process.platform === 'win32' && targetPath.startsWith('/')
      ? targetPath.slice(1)
      : targetPath;
    return isSameOrChildPath(normalizedTarget, app.getAppPath());
  } catch {
    return false;
  }
}

function openExternalSafe(url) {
  if (!isSafeExternalUrl(url)) {
    return Promise.resolve(false);
  }
  return shell.openExternal(url).then(() => true).catch(() => false);
}

function hardenWindowNavigation(browserWindow) {
  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url).catch(() => {});
    return { action: 'deny' };
  });
  browserWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowedLocalNavigation(url)) {
      return;
    }
    event.preventDefault();
    openExternalSafe(url).catch(() => {});
  });
  browserWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
}

function showMainWindow() {
  const window = mainWindow || createWindow();
  window.show();
  if (window.isMinimized()) {
    window.restore();
  }
  window.focus();
  return window;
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
    title: 'Omelette Dev Log',
    icon: resolveAppIconPath(),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  hardenWindowNavigation(devLogWindow);

  const initialLog = devLogBuffer.join('\n');
  const html = `<!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <title>Omelette Dev Log</title>
      <style>
        body { margin: 0; font: 12px/1.45 Consolas, "Courier New", monospace; background: #111827; color: #e5e7eb; }
        header { padding: 10px 14px; border-bottom: 1px solid #374151; background: #0f172a; position: sticky; top: 0; }
        pre { margin: 0; padding: 14px; white-space: pre-wrap; word-break: break-word; }
      </style>
    </head>
    <body>
      <header>Omelette Dev Log</header>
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
  console.log('Omelette bootstrap starting...');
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
    console.log('Omelette ready for Meta onboarding, frame maker, and comment generator wiring.');
  } catch (error) {
    console.error('Failed to log bootstrap state:', error);
  }
}

function resolveHelpDocPath(fileName) {
  return path.join(app.getAppPath(), 'docs', fileName);
}

function createHelpWindow(page = HELP_PAGES.home) {
  const targetPage = page || HELP_PAGES.home;
  if (helpWindow && !helpWindow.isDestroyed()) {
    helpWindow.setTitle(targetPage.title);
    helpWindow.loadFile(resolveHelpDocPath(targetPage.file)).catch((error) => {
      dialog.showErrorBox('Help could not open', error?.message || String(error));
    });
    helpWindow.show();
    helpWindow.focus();
    return helpWindow;
  }

  helpWindow = new BrowserWindow({
    width: 1080,
    height: 820,
    minWidth: 860,
    minHeight: 640,
    title: targetPage.title,
    icon: resolveAppIconPath(),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  });
  hardenWindowNavigation(helpWindow);
  helpWindow.loadFile(resolveHelpDocPath(targetPage.file)).catch((error) => {
    dialog.showErrorBox('Help could not open', error?.message || String(error));
  });
  helpWindow.on('closed', () => {
    helpWindow = null;
  });
  return helpWindow;
}

function buildApplicationMenu() {
  const template = [];
  if (process.platform === 'darwin') {
    template.push({
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    });
  }
  template.push(
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Omelette',
          click: () => {
            showMainWindow();
          }
        },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: process.platform === 'darwin'
        ? [
            { role: 'minimize' },
            { role: 'zoom' },
            { type: 'separator' },
            { role: 'front' }
          ]
        : [
            { role: 'minimize' },
            { role: 'close' }
          ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Help Home',
          click: () => {
            createHelpWindow(HELP_PAGES.home);
          }
        },
        {
          label: 'Getting Started',
          click: () => {
            createHelpWindow(HELP_PAGES.gettingStarted);
          }
        },
        {
          label: 'Troubleshooting',
          click: () => {
            createHelpWindow(HELP_PAGES.troubleshooting);
          }
        },
        {
          label: 'Privacy and Data',
          click: () => {
            createHelpWindow(HELP_PAGES.privacy);
          }
        },
        {
          label: 'Release Notes',
          click: () => {
            createHelpWindow(HELP_PAGES.releaseNotes);
          }
        },
        { type: 'separator' },
        {
          label: 'Project Website',
          click: () => {
            openExternalSafe('https://github.com/EbonRose42/Omlette').catch(() => {});
          }
        }
      ]
    }
  );
  return Menu.buildFromTemplate(template);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 820,
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  });
  hardenWindowNavigation(mainWindow);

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

function createTray() {
  if (tray) {
    return tray;
  }
  try {
    tray = new Tray(resolveTrayIconPath());
    tray.setToolTip('Omelette');
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: 'Open Omelette',
        click: () => {
          showMainWindow();
        }
      },
      {
        label: 'Quit',
        click: () => {
          app.quit();
        }
      }
    ]));
    tray.on('click', () => {
      showMainWindow();
    });
  } catch (error) {
    console.warn('Tray icon could not be created:', error?.message || String(error));
    tray = null;
  }
  return tray;
}

function createReplyManagerWindow() {
  if (replyManagerWindow && !replyManagerWindow.isDestroyed()) {
    replyManagerWindow.show();
    replyManagerWindow.focus();
    return replyManagerWindow;
  }
  replyManagerWindow = new BrowserWindow({
    width: 1180,
    height: 760,
    title: 'Omelette Reply Manager',
    icon: resolveAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false
    }
  });
  hardenWindowNavigation(replyManagerWindow);
  replyManagerWindow.loadFile(path.join(__dirname, 'reply-manager.html'));
  replyManagerWindow.on('closed', () => {
    replyManagerWindow = null;
  });
  return replyManagerWindow;
}

function getBasicArchiveDirectory() {
  return path.join(app.getPath('userData'), 'Archive');
}

function normalizePathForComparison(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSamePath(left, right) {
  return normalizePathForComparison(left) === normalizePathForComparison(right);
}

function isSameOrChildPath(candidate, parent) {
  const normalizedCandidate = normalizePathForComparison(candidate);
  const normalizedParent = normalizePathForComparison(parent);
  if (normalizedCandidate === normalizedParent) {
    return true;
  }
  const separator = process.platform === 'win32' ? '\\' : path.sep;
  return normalizedCandidate.startsWith(`${normalizedParent}${separator}`);
}

function isSupportedMediaPath(filePath) {
  return /\.(png|jpe?g|gif|webp|bmp|tiff?|mp4|mov|m4v|avi)$/i.test(filePath || '');
}

function blockedArchiveDirectories() {
  const candidates = [
    app.getAppPath(),
    process.resourcesPath,
    process.env.WINDIR,
    process.env.SystemRoot,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)']
  ].filter(Boolean);
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function validateArchiveDirectory(directoryPath, operationName = 'archive operation') {
  const resolved = path.resolve(String(directoryPath || '').trim());
  if (!resolved) {
    throw new Error(`Choose an Archive folder before running ${operationName}.`);
  }
  const parsed = path.parse(resolved);
  if (isSamePath(resolved, parsed.root)) {
    throw new Error('The Archive folder cannot be a drive or filesystem root.');
  }
  const homeDirectory = os.homedir();
  if (homeDirectory && isSamePath(resolved, homeDirectory)) {
    throw new Error('The Archive folder cannot be your home folder.');
  }
  const appDataPath = app.getPath('appData');
  const userDataPath = app.getPath('userData');
  if (appDataPath && userDataPath && isSameOrChildPath(resolved, appDataPath) && !isSameOrChildPath(resolved, userDataPath)) {
    throw new Error('The Archive folder cannot be another application data folder.');
  }
  const blocked = blockedArchiveDirectories().find((blockedDirectory) => isSameOrChildPath(resolved, blockedDirectory));
  if (blocked) {
    throw new Error('The Archive folder cannot be inside an application or system folder.');
  }
  return resolved;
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
  const normalized = buildArchiveRuntimeSettings(archiveOptions, getBasicArchiveDirectory());
  return {
    ...normalized,
    directory: validateArchiveDirectory(normalized.directory)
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
    if (!isSupportedMediaPath(absoluteSource)) {
      throw new Error(`Unsupported media file type: ${path.basename(absoluteSource)}`);
    }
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

ipcMain.handle('media:archive', async (_event, filePaths = [], archiveOptions = {}) => {
  const paths = Array.isArray(filePaths) ? filePaths : [filePaths];
  const archived = await archiveSelectedFiles(paths.filter(Boolean), archiveOptions);
  return {
    canceled: false,
    path: archived.paths[0] || '',
    paths: archived.paths,
    archiveInfo: archived.info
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
ipcMain.on('runtime:get-frame-maker-defaults', (event) => {
  event.returnValue = getFrameMakerDefaults();
});
ipcMain.handle('backend:invoke', async (_event, methodName, args = []) => {
  const handler = BACKEND_METHODS[String(methodName || '')];
  if (!handler) {
    throw new Error(`Unsupported backend method: ${methodName || '(empty)'}`);
  }
  const safeArgs = Array.isArray(args) ? args : [];
  return handler(getBackendService(), ...safeArgs);
});
ipcMain.handle('reply-manager:open-window', () => {
  createReplyManagerWindow();
  return { ok: true };
});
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
  const assets = await getBackendService().importFrameGraphics(type, copiedAssets);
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
  Menu.setApplicationMenu(buildApplicationMenu());
  if (DEV_LOG_WINDOW_ENABLED) {
    createDevLogWindow();
  }
  await logBootstrap();
  createTray();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      if (DEV_LOG_WINDOW_ENABLED) {
        createDevLogWindow();
      }
      createWindow();
    }
  });
}).catch((error) => {
  appendDevLog('error', 'Startup failed', error?.stack || error?.message || String(error));
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
