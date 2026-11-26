const { app, BrowserWindow, dialog, ipcMain, Menu, Tray, shell } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { configureElectronUserData } = require('./shared/data-paths');
const { configureLinuxAutostart } = require('./shared/linux-autostart');
const { buildArchiveRuntimeSettings } = require('./shared/archive-settings');
const { buildArchiveFileName, hasScheduledArchiveContext } = require('./shared/archive-file-naming');
const { assertArchiveDirectoryContentsSafe } = require('./backend/archive-safety');
const { invokeBackendMethod } = require('./backend/ipc-methods');
const { assertTrustedSender, validateIpcArguments, createAssetAccess, mediaReferences,
  isAllowedDocument, isSafeExternalUrl } = require('./shared/ipc-security');
const stateStore = require('./backend/state-store');
const BackendService = require('./backend/service');

configureElectronUserData(app);
if (process.platform === 'linux' && typeof app.setDesktopName === 'function') {
  app.setDesktopName('omelette.desktop');
}

const isStagingRuntime = process.env.OMELETTE_STAGING_MODE === '1';
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  if (isStagingRuntime) {
    console.error('Omelette staging is already running. Closing its window hides it; choose Quit from the Omelette tray icon before relaunching updated source.');
    app.exit(73);
  } else {
    app.quit();
  }
} else if (isStagingRuntime) {
  console.log('Omelette staging runtime: lock acquired');
}

let mainWindow = null;
let devLogWindow = null;
let helpWindow = null;
let tray = null;
let backendService = null;
const assetAccess = createAssetAccess();
let isQuitting = false;
let quitReady = false;
let shutdownPromise = null;
const pendingIpcRequests = new Set();
const devLogBuffer = [];
const DEV_LOG_WINDOW_ENABLED = false;
const START_HIDDEN_FLAG = '--start-hidden';
const HELP_PAGES = {
  home: { file: 'index.html', title: 'Omelette Help' },
  gettingStarted: { file: 'getting-started.html', title: 'Omelette Help | Getting Started' },
  troubleshooting: { file: 'troubleshooting.html', title: 'Omelette Help | Troubleshooting' },
  cloudflareSetup: { file: 'cloudflare-setup.html', title: 'Omelette Help | Cloudflare Staging Setup' },
  privacy: { file: 'privacy-and-data.html', title: 'Omelette Help | Privacy and Data' },
  releaseNotes: { file: 'release-notes.html', title: 'Omelette Help | Release Notes' }
};

function getBackendService() {
  if (!backendService) {
    backendService = new BackendService({ startPublisherLoop: !isQuitting, onStateChanged: (update) => {
      if (!isQuitting && mainWindow && !mainWindow.isDestroyed()
          && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send('backend:state-changed', { stateRevision: update.stateRevision });
      }
    } });
  }
  return backendService;
}

function resolveAppIconPath() {
  const iconName = process.platform === 'linux' ? 'icon.png' : 'icon.ico';
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'build', iconName),
        path.join(__dirname, '..', 'build', iconName)
      ]
    : [
        path.join(__dirname, '..', 'build', iconName)
      ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0];
}

function resolveTrayIconPath() {
  const iconName = process.platform === 'linux' ? 'tray-icon.png' : 'tray-icon.ico';
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'build', iconName),
        path.join(__dirname, '..', 'build', iconName),
        resolveAppIconPath()
      ]
    : [
        path.join(__dirname, '..', 'build', iconName),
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

function openExternalSafe(url) {
  if (!isSafeExternalUrl(url)) {
    return Promise.resolve(false);
  }
  return shell.openExternal(url).then(() => true).catch(() => false);
}

function hardenWindowNavigation(browserWindow) {
  const allowedDocuments = browserWindow === mainWindow
    ? [path.join(__dirname, 'index.html')]
    : Object.values(HELP_PAGES).map((page) => resolveHelpDocPath(page.file));
  browserWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url).catch(() => {});
    return { action: 'deny' };
  });
  const guardNavigation = (event, url) => {
    if (isAllowedDocument(url, allowedDocuments)) {
      return;
    }
    event.preventDefault();
    openExternalSafe(url).catch(() => {});
  };
  browserWindow.webContents.on('will-navigate', guardNavigation);
  browserWindow.webContents.on('will-redirect', guardNavigation);
  browserWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  browserWindow.webContents.session.setPermissionCheckHandler(() => false);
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

app.on('second-instance', () => {
  showMainWindow();
});

function shouldStartHidden() {
  return Boolean(tray) && process.argv.includes(START_HIDDEN_FLAG);
}

function configureLaunchAtLogin() {
  if (!app.isPackaged) {
    return;
  }
  try {
    if (process.platform === 'linux') {
      configureLinuxAutostart();
      return;
    }
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      return;
    }
    const loginItemOptions = {
      openAtLogin: true,
      path: process.execPath,
      args: [START_HIDDEN_FLAG]
    };
    const currentSettings = app.getLoginItemSettings(loginItemOptions);
    if (!currentSettings.openAtLogin) {
      app.setLoginItemSettings(loginItemOptions);
    }
  } catch (error) {
    console.warn('Launch at login could not be configured:', error?.message || String(error));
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
    const [rendererState, commentState] = await Promise.all([
      stateStore.loadRendererState(),
      stateStore.loadCommentState()
    ]);
    console.log('Existing renderer configuration:', {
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
    console.log('Comment generator schema sample:', commentState.fields || commentState);
    console.log('Omelette ready for Meta onboarding and comment generator wiring.');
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
        { label: `Omelette ${app.getVersion()}`, enabled: false },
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
          label: 'Cloudflare Staging Setup',
          click: () => {
            createHelpWindow(HELP_PAGES.cloudflareSetup);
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
        }
      ]
    }
  );
  return Menu.buildFromTemplate(template);
}

function createWindow() {
  const startHidden = shouldStartHidden();
  mainWindow = new BrowserWindow({
    width: 1460,
    height: 820,
    icon: resolveAppIconPath(),
    show: !startHidden,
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
  mainWindow.on('close', (event) => {
    if (isQuitting) {
      if (!quitReady) event.preventDefault();
      return;
    }
    if (!tray) {
      event.preventDefault();
      isQuitting = true;
      app.quit();
      return;
    }
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('minimize', (event) => {
    if (isQuitting || !tray) {
      return;
    }
    event.preventDefault();
    mainWindow.hide();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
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
          isQuitting = true;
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

function trustedIpc(channel, handler) {
  return async (event, ...args) => {
    assertTrustedSender(event, mainWindow?.webContents, path.join(__dirname, 'index.html'));
    validateIpcArguments(channel, args);
    if (isQuitting) throw new Error('Omelette is closing; no new work was started.');
    const request = Promise.resolve().then(() => handler(event, ...args));
    pendingIpcRequests.add(request);
    try { return await request; } finally { pendingIpcRequests.delete(request); }
  };
}

async function ensureDirectory(directoryPath) {
  await fs.promises.mkdir(directoryPath, { recursive: true });
}

function normalizeArchiveOptions(archiveOptions = {}, operationName = 'archive operation') {
  const normalized = buildArchiveRuntimeSettings(archiveOptions, getBasicArchiveDirectory());
  return {
    ...normalized,
    directory: validateArchiveDirectory(normalized.directory, operationName)
  };
}

async function normalizePersistedArchiveOptions(operationName = 'archive operation', options = {}) {
  const rendererState = await stateStore.loadRendererState();
  const archive = rendererState?.settings?.archive || {};
  const normalized = normalizeArchiveOptions(archive, operationName);
  if (options.requireEnabled && !normalized.enabled) {
    throw new Error('Archive mode must be enabled before running this archive operation.');
  }
  return normalized;
}

let archiveOperationChain = Promise.resolve();
const activeArchivePaths = new Set();
// Never reconstruct source-removal authority from a manifest after restart.
const pendingArchiveMoves = new Map();
let mediaCommitChain = Promise.resolve();

function serializeMediaCommit(task) {
  const operation = mediaCommitChain.then(task, task);
  mediaCommitChain = operation.catch(() => {});
  return operation;
}

function serializeArchiveOperation(task) {
  const operation = archiveOperationChain.then(task, task);
  archiveOperationChain = operation.catch(() => {});
  return operation;
}

async function readArchiveManifest(directory) {
  try {
    const manifest = JSON.parse(await fs.promises.readFile(path.join(directory, '.omelette-archive.json'), 'utf8'));
    if (manifest.version !== 1 || !Array.isArray(manifest.files)) throw new Error('Invalid Archive manifest.');
    return manifest;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, files: [] };
    throw error;
  }
}

async function writeArchiveManifest(directory, manifest) {
  const target = path.join(directory, '.omelette-archive.json');
  await fs.promises.writeFile(`${target}.tmp`, JSON.stringify(manifest, null, 2));
  await fs.promises.rename(`${target}.tmp`, target);
}

async function quarantineArchiveFiles(normalized, options = {}) {
  const directory = normalized.directory;
  await ensureDirectory(directory);
  await assertArchiveDirectoryContentsSafe(directory);
  const protectedPaths = new Set([...activeArchivePaths, ...(options.protectedPaths || [])].map((value) => path.resolve(value)));
  // Keep every persisted reference, including retry/upload fields and pending drafts.
  const collect = (value) => {
    if (typeof value === 'string' && path.isAbsolute(value)) protectedPaths.add(path.resolve(value));
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  };
  collect(await stateStore.loadRendererState());
  const manifest = await readArchiveManifest(directory);
  const quarantineDirectory = path.join(directory, '.omelette-quarantine');
  for (const entry of manifest.files) {
    const source = path.resolve(entry.path);
    if (entry.quarantinePath || path.dirname(source) !== path.resolve(directory) || protectedPaths.has(source)) continue;
    if (options.olderThan && !(Date.parse(entry.importedAt) < options.olderThan)) continue;
    const stats = await fs.promises.lstat(source).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stats?.isFile()) continue;
    await ensureDirectory(quarantineDirectory);
    if ((await fs.promises.lstat(quarantineDirectory)).isSymbolicLink()) {
      throw new Error('Archive quarantine cannot be a symbolic link.');
    }
    const destination = await uniqueArchiveDestination(quarantineDirectory, path.basename(source));
    entry.quarantinePath = destination;
    entry.quarantinedAt = new Date().toISOString();
    entry.size = stats.size;
    // Record the recoverable destination before moving so interruption loses no provenance.
    await writeArchiveManifest(directory, manifest);
    await moveFileSafe(source, destination);
  }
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

async function uniqueArchiveDestination(directory, fileName) {
  const extension = path.extname(fileName);
  const base = path.basename(fileName, extension);
  let candidate = path.join(directory, fileName);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(directory, `${base} (${suffix})${extension}`);
    suffix += 1;
  }
  return candidate;
}

function archiveSelectedFiles(filePaths, archiveOptions = {}, archiveContext = {}) {
  return serializeArchiveOperation(() => importArchiveFiles(filePaths, archiveOptions, archiveContext));
}

async function archiveFileIdentity(filePath) {
  const named = await fs.promises.lstat(filePath);
  if (!named.isFile() || named.nlink !== 1 || await fs.promises.realpath(filePath) !== path.resolve(filePath)) {
    throw new Error('Archive move requires an ordinary, single-link file without symbolic links.');
  }
  const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat();
    if (before.dev !== named.dev || before.ino !== named.ino) throw new Error('Archive file identity changed.');
    const hash = crypto.createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
        || after.nlink !== 1) throw new Error('Archive file changed while being checked.');
    return { dev: after.dev, ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, hash: hash.digest('hex') };
  } finally { await handle.close(); }
}

function sameArchiveFile(left, right) {
  return ['dev', 'ino', 'size', 'mtimeMs', 'hash'].every((key) => left[key] === right[key]);
}

function finalizeArchiveMove(queueItemId) {
  // Order: media admission -> publisher -> Archive. Backend calls do not acquire
  // the media lock themselves; Archive imports never acquire the publisher lock.
  // Keep renderer media validation inside the same lock as its eventual save.
  return serializeMediaCommit(() => {
    const service = getBackendService();
    return service._runPublisherTask(async () => {
      await service.ensureReady();
      return finalizeArchiveMoveUnlocked(queueItemId);
    });
  });
}

function finalizeArchiveMoveUnlocked(queueItemId) {
  return serializeArchiveOperation(async () => {
    stateStore.assertStorageHealthy();
    const saved = await stateStore.loadRendererState();
    const item = saved.queueItems?.find((candidate) => candidate.id === queueItemId);
    if (!item) throw new Error('Archive move requires a successfully saved queue item.');
    const normalized = normalizeArchiveOptions(saved.settings?.archive || {}, 'archive move completion');
    const result = { finalized: 0, warnings: [] };
    if (!normalized.enabled || normalized.mode !== 'move') return result;
    const manifest = await readArchiveManifest(normalized.directory);
    const paths = new Set(mediaReferences({ queueItems: [item] }).map((value) => path.resolve(value)));
    const referencedSources = new Set(mediaReferences(saved).map((value) => path.resolve(value)));
    for (const destination of paths) {
      const receipt = pendingArchiveMoves.get(destination);
      const entry = manifest.files.find((candidate) => candidate.path === destination && candidate.pendingMove);
      if (!receipt && !entry) continue;
      let recoveryPath;
      let captured = false;
      try {
        if (!receipt || !entry || receipt.directory !== normalized.directory
            || entry.originalPath !== receipt.source || path.dirname(destination) !== path.resolve(normalized.directory)) {
          throw new Error('No matching staged move receipt; original retained.');
        }
        if (referencedSources.has(receipt.source)) throw new Error('Original is still referenced by a saved post.');
        if (!sameArchiveFile(await archiveFileIdentity(receipt.source), receipt.sourceIdentity)
            || !sameArchiveFile(await archiveFileIdentity(destination), receipt.destinationIdentity)) {
          throw new Error('Source or archived copy changed; original retained.');
        }
        const recoveryRoot = path.join(normalized.directory, '.omelette-moved-originals');
        await fs.promises.mkdir(recoveryRoot, { recursive: true, mode: 0o700 });
        if (!(await fs.promises.lstat(recoveryRoot)).isDirectory()
            || await fs.promises.realpath(recoveryRoot) !== path.resolve(recoveryRoot)) {
          throw new Error('Archive recovery folder is not an ordinary directory.');
        }
        const recoveryDirectory = await fs.promises.mkdtemp(path.join(recoveryRoot, 'move-'));
        recoveryPath = path.join(recoveryDirectory, path.basename(receipt.source));
        // Retain provenance before the atomic move. Never overwrite the queued copy,
        // unlink an unchecked pathname, or fall back to copy-and-delete across disks.
        entry.moveRecoveryPath = recoveryPath;
        await writeArchiveManifest(normalized.directory, manifest);
        stateStore.assertStorageHealthy();
        pendingArchiveMoves.delete(destination);
        await fs.promises.rename(receipt.source, recoveryPath);
        captured = true;
        if (!sameArchiveFile(await archiveFileIdentity(recoveryPath), receipt.sourceIdentity)
            || !sameArchiveFile(await archiveFileIdentity(destination), receipt.destinationIdentity)) {
          throw new Error('File changed during Archive move; recoverable original retained.');
        }
        entry.pendingMove = false;
        entry.moveCompletedAt = new Date().toISOString();
        await writeArchiveManifest(normalized.directory, manifest);
        result.finalized += 1;
      } catch (error) {
        if (captured) {
          // Exclusive link restores the visible source without overwriting a new file.
          // Keep the recovery copy even if restoration cannot complete.
          try { await fs.promises.link(recoveryPath, receipt.source); } catch { /* Recovery path is retained below. */ }
        }
        result.warnings.push(`${path.basename(destination)}: ${error.message}${captured ? ` Recovery copy: ${recoveryPath}` : ''}`);
      }
    }
    return result;
  });
}

async function importArchiveFiles(filePaths, archiveOptions = {}, archiveContext = {}) {
  const supportedPaths = filePaths.filter(Boolean).map((source) => path.resolve(source));
  // Validate the entire selection before cleanup or moving any source.
  for (const source of supportedPaths) {
    if (!isSupportedMediaPath(source) || !(await fs.promises.stat(source)).isFile()) {
      throw new Error(`Unsupported media file: ${path.basename(source)}`);
    }
  }
  const normalized = await maybeAutoClearArchive(archiveOptions, {
    usePersistedSettings: true, protectedPaths: [...supportedPaths, ...(archiveOptions.protectedPaths || [])]
  });
  if (!normalized.enabled) {
    throw new Error('Archive mode must be enabled before media can be archived.');
  }
  const { directory } = normalized;
  // Queue submission may still fail after archiving. Keep its source available.
  const mode = archiveOptions.preserveSource === true ? 'copy' : normalized.mode;
  await ensureDirectory(directory);
  const processedPaths = [];
  const manifest = await readArchiveManifest(directory);
  const movedFiles = [];
  const stagedMoves = [];
  try {
    for (const [index, sourcePath] of supportedPaths.entries()) {
      const absoluteSource = path.resolve(sourcePath);
      if (path.resolve(path.dirname(absoluteSource)) === path.resolve(directory)) {
        processedPaths.push(absoluteSource);
        activeArchivePaths.add(absoluteSource);
        continue;
      }
      const destinationPath = await uniqueArchiveDestination(directory, buildArchiveFileName(absoluteSource, archiveContext, {
        index,
        pathApi: path,
        totalCount: hasScheduledArchiveContext(archiveContext) ? supportedPaths.length : 0
      }));
      const pendingMove = archiveOptions.preserveSource === true && normalized.mode === 'move';
      const sourceIdentity = pendingMove ? await archiveFileIdentity(absoluteSource) : null;
      manifest.files.push({ path: destinationPath, originalPath: absoluteSource, importedAt: new Date().toISOString(),
        ...(pendingMove ? { pendingMove: true } : {}) });
      await writeArchiveManifest(directory, manifest);
      if (mode === 'move') {
        await moveFileSafe(absoluteSource, destinationPath);
        movedFiles.push({ source: absoluteSource, destination: destinationPath });
      } else {
        await fs.promises.copyFile(absoluteSource, destinationPath, fs.constants.COPYFILE_EXCL);
      }
      if (pendingMove) {
        const destinationIdentity = await archiveFileIdentity(destinationPath);
        if (!sameArchiveFile(await archiveFileIdentity(absoluteSource), sourceIdentity)
            || destinationIdentity.hash !== sourceIdentity.hash) throw new Error('Media changed during Archive staging.');
        const handle = await fs.promises.open(destinationPath, 'r');
        try { await handle.sync(); } finally { await handle.close(); }
        stagedMoves.push([destinationPath, { source: absoluteSource, directory, sourceIdentity, destinationIdentity }]);
      }
      processedPaths.push(destinationPath);
      activeArchivePaths.add(destinationPath);
    }
  } catch (error) {
    for (const moved of movedFiles.reverse()) {
      try {
        if (!fs.existsSync(moved.source)) await moveFileSafe(moved.destination, moved.source);
      } catch { /* Manifest retains both paths for recovery if rollback cannot finish. */ }
    }
    throw error;
  }

  const info = await getArchiveInfo(normalized);
  for (const [destination, receipt] of stagedMoves) pendingArchiveMoves.set(destination, receipt);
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
    if (entry.name.startsWith('.omelette-')) continue;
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

async function maybeAutoClearArchive(archiveOptions = {}, options = {}) {
  const normalized = options.usePersistedSettings
    ? await normalizePersistedArchiveOptions('archive auto-clear')
    : normalizeArchiveOptions(archiveOptions, 'archive auto-clear');
  if (!normalized.enabled || normalized.profile !== 'advanced' || normalized.autoClearDays < 1) {
    return normalized;
  }
  const now = new Date();
  const last = normalized.lastAutoClearAt ? Date.parse(normalized.lastAutoClearAt) : NaN;
  if (!Number.isFinite(last)) {
    await stateStore.updateArchiveSettings({ lastAutoClearAt: now.toISOString() });
    return { ...normalized, lastAutoClearAt: now.toISOString() };
  }
  const elapsedMs = now.getTime() - last;
  const thresholdMs = normalized.autoClearDays * 24 * 60 * 60 * 1000;
  if (elapsedMs < thresholdMs) {
    return normalized;
  }
  await quarantineArchiveFiles(normalized, { ...options, olderThan: now.getTime() - thresholdMs });
  await stateStore.updateArchiveSettings({ lastAutoClearAt: now.toISOString() });
  return {
    ...normalized,
    lastAutoClearAt: now.toISOString(),
    didAutoClear: true
  };
}

async function getArchiveInfo(archiveOptions = {}) {
  const normalized = await normalizePersistedArchiveOptions('archive information');
  const { directory, enabled, mode, profile, autoClearDays, lastAutoClearAt, didAutoClear } = normalized;
  const { fileCount, totalBytes } = await walkArchive(directory);
  const manifest = await readArchiveManifest(directory);
  const quarantined = manifest.files.filter((entry) => entry.quarantinePath);
  const quarantineBytes = quarantined.reduce((total, entry) => total + (Number(entry.size) || 0), 0);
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
    totalBytes,
    quarantineDirectory: path.join(directory, '.omelette-quarantine'),
    quarantineBytes,
    quarantineNeedsReview: quarantineBytes > 1024 * 1024 * 1024
      || quarantined.some((entry) => Date.parse(entry.quarantinedAt) < Date.now() - 30 * 86400000),
    quarantinePolicy: 'Retained until manually reviewed; review after 30 days or 1 GiB. No automatic deletion.'
  };
}

function clearArchive(options = {}) {
  return serializeArchiveOperation(() => clearArchiveFiles(options));
}

async function clearArchiveFiles(options = {}) {
  const normalized = await normalizePersistedArchiveOptions('archive clear', { requireEnabled: true });
  await quarantineArchiveFiles(normalized, options);
  await stateStore.updateArchiveSettings({
    lastAutoClearAt: normalized.autoClearDays > 0 ? new Date().toISOString() : normalized.lastAutoClearAt
  });
  return getArchiveInfo();
}

// Electron 43+ no longer restores the native dialog's last-used directory.
ipcMain.handle('media:pick', trustedIpc('media:pick', async (_event, options = {}) => {
  const savedState = await stateStore.loadRendererState();
  const result = await dialog.showOpenDialog({
    title: 'Select media',
    defaultPath: savedState.settings?.lastMediaDirectory || undefined,
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'mp4', 'mov', 'm4v', 'avi'] }
    ]
  });

  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true };
  }

  await stateStore.updateMediaDirectory(path.dirname(result.filePaths[0]));
  await assetAccess.grantMedia(result.filePaths);
  if (options?.archive?.enabled) {
    const archived = await archiveSelectedFiles(result.filePaths, options.archive);
    await assetAccess.grantMedia(archived.paths);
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
}));

ipcMain.handle('media:archive', trustedIpc('media:archive', async (_event, filePaths = [], archiveOptions = {}, archiveContext = {}) => {
  const paths = Array.isArray(filePaths) ? filePaths : [filePaths];
  await assetAccess.assertMedia(paths, await stateStore.loadRendererState());
  const archived = await archiveSelectedFiles(paths.filter(Boolean), archiveOptions, archiveContext);
  await assetAccess.grantMedia(archived.paths);
  return {
    canceled: false,
    path: archived.paths[0] || '',
    paths: archived.paths,
    archiveInfo: archived.info
  };
}));

ipcMain.handle('media:finalize-archive-move', trustedIpc('media:finalize-archive-move',
  async (_event, queueItemId) => finalizeArchiveMove(queueItemId)));

ipcMain.handle('archive:select-directory', trustedIpc('archive:select-directory', async (event, currentDirectory = '') => {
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
    await assetAccess.grantDirectory(selectedPaths[0]);
    return { canceled: false, directory: selectedPaths[0] };
  } catch (error) {
    return {
      canceled: true,
      error: error?.message || 'Archive folder chooser could not be opened.'
    };
  }
}));

ipcMain.handle('archive:get-info', trustedIpc('archive:get-info', async (_event, archiveOptions = {}) => getArchiveInfo(archiveOptions)));
ipcMain.handle('archive:clear', trustedIpc('archive:clear', async (_event, archiveOptions = {}) => clearArchive(archiveOptions)));
ipcMain.handle('backend:invoke', trustedIpc('backend:invoke', async (_event, methodName, args = []) => {
  const invoke = async () => {
    const persisted = await stateStore.loadRendererState();
    if (methodName === 'saveState') {
      await assetAccess.assertMedia(mediaReferences(args[0]), persisted);
      await assetAccess.assertDirectory(args[0]?.settings?.archive?.customDirectory || args[0]?.settings?.archive?.directory, persisted, getBasicArchiveDirectory());
    }
    if (['publishDirectPost', 'mutateScheduledContent'].includes(methodName)) {
      await assetAccess.assertMedia(mediaReferences({ queueItems: [args[0]?.updates || args[0]] }), persisted);
    }
    if (methodName === 'importBackup') assetAccess.assertBackup(args[0]);
    const result = await invokeBackendMethod(getBackendService(), methodName, args);
    if (methodName === 'exportBackup' && result?.path) assetAccess.grantBackup(result.path);
    return result;
  };
  return ['saveState', 'mutateScheduledContent', 'publishDirectPost', 'importBackup'].includes(methodName)
    ? serializeMediaCommit(invoke) : invoke();
}));
installDevLogMirrors();
process.on('uncaughtException', (error) => {
  appendDevLog('error', 'Uncaught exception', error?.stack || error?.message || String(error));
});
process.on('unhandledRejection', (reason) => {
  appendDevLog('error', 'Unhandled rejection', reason);
});

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) {
    return;
  }
  configureLaunchAtLogin();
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
  if (process.platform !== 'darwin' && isQuitting) {
    app.quit();
  }
});

function handleBeforeQuit(event) {
  isQuitting = true;
  if (quitReady) return;
  event.preventDefault();
  if (shutdownPromise) return;
  backendService?.stopPublisherLoop();
  const slowShutdownTimer = setTimeout(() => {
    dialog.showMessageBox({
      type: 'info', title: 'Finishing Omelette operations',
      message: 'Omelette is still finishing an operation.',
      detail: 'It will close after existing work is saved. No new work is being accepted. Keeping it open avoids interrupting a delivery whose result is not yet known.',
      buttons: ['Keep waiting']
    }).catch(() => {});
  }, 30_000);
  shutdownPromise = (async () => {
    // IPC admitted before Quit may still be validating input. Let those requests settle first.
    await Promise.allSettled([...pendingIpcRequests]);
    await backendService?.shutdown();
    quitReady = true;
    app.quit();
  })().catch(() => {
    appendDevLog('error', 'Shutdown could not confirm completion of saved work.');
    dialog.showMessageBox({
      type: 'error', title: 'Omelette could not finish closing',
      message: 'Completion of an existing operation could not be confirmed.',
      detail: 'Omelette has stopped accepting new work and has not retried any delivery. Keep the application open for investigation.',
      buttons: ['OK']
    }).catch(() => {});
  }).finally(() => clearTimeout(slowShutdownTimer));
}

app.on('before-quit', handleBeforeQuit);
