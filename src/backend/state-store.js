const fs = require('fs');
const os = require('os');
const path = require('path');
const { defaultPatterns, defaultWorkingSettings } = require('../../modules/frame-maker/frame-contract');
const { createDefaultArchiveSettings, normalizeArchiveSettings } = require('../shared/archive-settings');

let writeChain = Promise.resolve();

function resolveOmeletteDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Omelette');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Omelette');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Omelette');
}

function resolveStoragePaths() {
  const defaultConfigDir = path.join(resolveOmeletteDataDir(), 'config');
  const configDir = process.env.OMELETTE_CONFIG_DIR
    ? path.resolve(process.env.OMELETTE_CONFIG_DIR)
    : defaultConfigDir;
  return {
    configDir,
    stateFile: process.env.OMELETTE_STATE_FILE
      ? path.resolve(process.env.OMELETTE_STATE_FILE)
      : path.join(configDir, 'omelette-state.json'),
    backupDir: process.env.OMELETTE_BACKUP_DIR
      ? path.resolve(process.env.OMELETTE_BACKUP_DIR)
      : path.join(configDir, 'backups')
  };
}

function createDefaultRenderer() {
  return {
    settings: {
      graphVersion: 'v22.0',
      systemUserToken: '',
      appId: '',
      appSecret: '',
      redirectUri: 'https://www.facebook.com/connect/login_success.html',
      theme: 'light',
      calendarViewMode: 'month',
      archive: createDefaultArchiveSettings(),
      defaultPageId: '',
      recentEmojis: [],
      emojiUsage: {},
      pages: []
    },
    categories: [],
    queueItems: [],
    scheduleSlots: []
  };
}

function sanitizeRendererSettings(settings = {}) {
  return {
    ...settings,
    systemUserToken: '',
    appSecret: '',
    pageToken: '',
    userAccessToken: '',
    longLivedUserAccessToken: '',
    pendingOAuthState: '',
    pages: Array.isArray(settings.pages)
      ? settings.pages.map((page) => ({
          id: String(page?.id || '').trim(),
          name: String(page?.name || '').trim() || 'Untitled Page',
          isEnabled: page?.isEnabled !== false,
          source: String(page?.source || '').trim()
        })).filter((page) => page.id)
      : []
  };
}

function createDefaultFrameState() {
  return {
    palettes: [],
    patterns: defaultPatterns(),
    backgrounds: [],
    frames: [],
    cornerIcons: [],
    profiles: [],
    selectedPalette: null,
    selectedPattern: 'circles',
    selectedBackgroundId: '',
    selectedFrameId: '',
    selectedCornerIconId: '',
    selectedProfileId: '',
    builderMode: 'basic',
    workingSettings: defaultWorkingSettings()
  };
}

function createDefaultCommentState() {
  return {
    fields: []
  };
}

async function ensureDirs() {
  const { configDir, backupDir } = resolveStoragePaths();
  await fs.promises.mkdir(configDir, { recursive: true });
  await fs.promises.mkdir(backupDir, { recursive: true });
}

async function readStateFile() {
  const { stateFile } = resolveStoragePaths();
  try {
    const raw = await fs.promises.readFile(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function writeStateFile(payload) {
  await ensureDirs();
  const { stateFile } = resolveStoragePaths();
  const tempPath = `${stateFile}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.promises.rename(tempPath, stateFile);
}

function normalizeFullState(candidate) {
  const normalizedArchive = normalizeArchiveSettings(candidate?.renderer?.settings?.archive || {});
  const normalized = {
    renderer: candidate?.renderer && typeof candidate.renderer === 'object'
      ? {
          ...createDefaultRenderer(),
          ...candidate.renderer,
          settings: {
            ...createDefaultRenderer().settings,
            ...(candidate.renderer.settings || {}),
            archive: normalizedArchive
          },
          categories: Array.isArray(candidate.renderer.categories) ? candidate.renderer.categories : [],
          queueItems: Array.isArray(candidate.renderer.queueItems) ? candidate.renderer.queueItems : [],
          scheduleSlots: Array.isArray(candidate.renderer.scheduleSlots) ? candidate.renderer.scheduleSlots : []
        }
      : createDefaultRenderer(),
    frameMaker: candidate?.frameMaker && typeof candidate.frameMaker === 'object'
      ? {
          ...createDefaultFrameState(),
          ...candidate.frameMaker,
          palettes: Array.isArray(candidate.frameMaker.palettes) ? candidate.frameMaker.palettes : [],
          patterns: Array.isArray(candidate.frameMaker.patterns) && candidate.frameMaker.patterns.length
            ? candidate.frameMaker.patterns
            : createDefaultFrameState().patterns,
          backgrounds: Array.isArray(candidate.frameMaker.backgrounds) ? candidate.frameMaker.backgrounds : [],
          frames: Array.isArray(candidate.frameMaker.frames) ? candidate.frameMaker.frames : [],
          cornerIcons: Array.isArray(candidate.frameMaker.cornerIcons) ? candidate.frameMaker.cornerIcons : [],
          profiles: Array.isArray(candidate.frameMaker.profiles) ? candidate.frameMaker.profiles : [],
          workingSettings: candidate.frameMaker.workingSettings && typeof candidate.frameMaker.workingSettings === 'object'
            ? {
                ...createDefaultFrameState().workingSettings,
                ...candidate.frameMaker.workingSettings
              }
            : createDefaultFrameState().workingSettings
        }
      : createDefaultFrameState(),
    commentGenerator: candidate?.commentGenerator && typeof candidate.commentGenerator === 'object'
      ? {
          fields: Array.isArray(candidate.commentGenerator.fields)
            ? candidate.commentGenerator.fields
            : createDefaultCommentState().fields
        }
      : createDefaultCommentState()
  };
  normalized.renderer.settings = sanitizeRendererSettings(normalized.renderer.settings);
  return normalized;
}

function enqueueWrite(task) {
  const run = writeChain.then(task, task);
  writeChain = run.catch(() => {});
  return run;
}

async function updateFullState(updater) {
  return enqueueWrite(async () => {
    const current = normalizeFullState(await readStateFile());
    const next = normalizeFullState(await updater(current));
    await writeStateFile(next);
    return next;
  });
}

async function loadFullState() {
  const existingRaw = await readStateFile();
  const existing = normalizeFullState(existingRaw);
  if (!existingRaw) {
    await writeStateFile(existing);
  }
  return existing;
}

async function loadRendererState() {
  const state = await loadFullState();
  return state.renderer;
}

async function saveRendererState(renderer) {
  const state = await updateFullState((current) => ({
    ...current,
    renderer: renderer || createDefaultRenderer()
  }));
  return state.renderer;
}

async function loadFrameMakerState() {
  const state = await loadFullState();
  return state.frameMaker;
}

async function saveFrameMakerState(frameMaker) {
  const state = await updateFullState((current) => ({
    ...current,
    frameMaker: frameMaker || createDefaultFrameState()
  }));
  return state.frameMaker;
}

async function loadCommentState() {
  const state = await loadFullState();
  return state.commentGenerator;
}

async function saveCommentState(commentState) {
  const state = await updateFullState((current) => ({
    ...current,
    commentGenerator: commentState || createDefaultCommentState()
  }));
  return state.commentGenerator;
}

async function exportBackup() {
  await ensureDirs();
  const { backupDir } = resolveStoragePaths();
  const current = await loadFullState();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupDir, `omelette-backup-${timestamp}.json`);
  await fs.promises.writeFile(backupPath, JSON.stringify(current, null, 2));
  return { path: backupPath };
}

async function importBackup(backupPath) {
  await ensureDirs();
  const { backupDir } = resolveStoragePaths();
  let source = backupPath;
  if (!source) {
    const files = await fs.promises.readdir(backupDir).catch(() => []);
    const candidates = files.filter((name) => name.endsWith('.json')).sort().reverse();
    if (candidates.length === 0) {
      return { canceled: true, message: 'No backups found.' };
    }
    source = path.join(backupDir, candidates[0]);
  }
  const raw = await fs.promises.readFile(source, 'utf8');
  const parsedJson = JSON.parse(raw);
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    throw new Error('Backup file is not valid Omelette state.');
  }
  const hasKnownSection = ['renderer', 'frameMaker', 'commentGenerator'].some((key) => key in parsedJson);
  if (!hasKnownSection) {
    throw new Error('Backup file is missing Omelette state sections.');
  }
  const parsed = normalizeFullState(parsedJson);
  await enqueueWrite(() => writeStateFile(parsed));
  return { path: source };
}

module.exports = {
  loadRendererState,
  saveRendererState,
  loadFrameMakerState,
  saveFrameMakerState,
  loadCommentState,
  saveCommentState,
  exportBackup,
  importBackup
};
