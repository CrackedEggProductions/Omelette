const fs = require('fs');
const path = require('path');
const { resolveLegacyOmeletteDataDirs, resolveOmeletteDataDir } = require('../shared/data-paths');
const { createDefaultArchiveSettings, normalizeArchiveSettings } = require('../shared/archive-settings');

let writeChain = Promise.resolve();
const MAX_ROLLING_BACKUPS = 48;
const BACKUP_FILE_PREFIX = 'omelette-backup-';
const CORRUPT_FILE_PREFIX = 'omelette-state-corrupt-';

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

function createDefaultCommentState() {
  return {
    fields: []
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

async function ensureDirs() {
  const { configDir, backupDir } = resolveStoragePaths();
  await fs.promises.mkdir(configDir, { recursive: true });
  await fs.promises.mkdir(backupDir, { recursive: true });
}

function createTimestampToken() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function createCorruptStateError(stateFile, reason, cause) {
  const error = new Error(reason);
  error.code = 'OMELETTE_STATE_CORRUPT';
  error.stateFile = stateFile;
  if (cause) {
    error.cause = cause;
  }
  return error;
}

function parseStateBuffer(buffer, stateFile) {
  if (!buffer || buffer.length === 0) {
    throw createCorruptStateError(stateFile, 'State file is empty.');
  }
  const allNuls = buffer.every((value) => value === 0);
  if (allNuls) {
    throw createCorruptStateError(stateFile, 'State file contains only NUL bytes.');
  }
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (!raw.trim()) {
    throw createCorruptStateError(stateFile, 'State file does not contain valid JSON content.');
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw createCorruptStateError(stateFile, 'State file is not valid JSON.', error);
  }
}

async function readStateFile() {
  const { stateFile } = resolveStoragePaths();
  try {
    const raw = await fs.promises.readFile(stateFile);
    return parseStateBuffer(raw, stateFile);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function listJsonFiles(directoryPath) {
  const entries = await fs.promises.readdir(directoryPath, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  const files = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map(async (entry) => {
      const filePath = path.join(directoryPath, entry.name);
      const stats = await fs.promises.stat(filePath).catch(() => null);
      return stats ? { path: filePath, mtimeMs: stats.mtimeMs, name: entry.name } : null;
    }));
  return files.filter(Boolean);
}

async function pruneRollingBackups() {
  const { backupDir } = resolveStoragePaths();
  const files = (await listJsonFiles(backupDir))
    .filter((entry) => entry.name.startsWith(BACKUP_FILE_PREFIX))
    .sort((left, right) => right.mtimeMs - left.mtimeMs);
  const stale = files.slice(MAX_ROLLING_BACKUPS);
  await Promise.all(stale.map((entry) => fs.promises.unlink(entry.path).catch(() => {})));
}

async function writeBackupSnapshot(payload) {
  await ensureDirs();
  const { backupDir } = resolveStoragePaths();
  const backupPath = path.join(backupDir, `${BACKUP_FILE_PREFIX}${createTimestampToken()}.json`);
  await fs.promises.writeFile(backupPath, JSON.stringify(payload, null, 2), 'utf8');
  await pruneRollingBackups();
  return backupPath;
}

async function preserveCorruptStateFile() {
  await ensureDirs();
  const { stateFile, backupDir } = resolveStoragePaths();
  const destination = path.join(backupDir, `${CORRUPT_FILE_PREFIX}${createTimestampToken()}.bin`);
  await fs.promises.copyFile(stateFile, destination).catch(() => {});
  return destination;
}

async function collectRecoveryCandidates() {
  const { configDir, stateFile, backupDir } = resolveStoragePaths();
  const candidateEntries = [];
  const knownPaths = new Set([path.resolve(stateFile)]);

  const addCandidatePath = async (candidatePath) => {
    if (!candidatePath) {
      return;
    }
    const resolved = path.resolve(candidatePath);
    if (knownPaths.has(resolved)) {
      return;
    }
    const stats = await fs.promises.stat(resolved).catch(() => null);
    if (!stats || !stats.isFile()) {
      return;
    }
    knownPaths.add(resolved);
    candidateEntries.push({ path: resolved, mtimeMs: stats.mtimeMs, name: path.basename(resolved) });
  };

  const backupFiles = await listJsonFiles(backupDir);
  for (const entry of backupFiles) {
    await addCandidatePath(entry.path);
  }

  const configFiles = (await listJsonFiles(configDir))
    .filter((entry) => entry.name !== path.basename(stateFile) && entry.name.includes('state'));
  for (const entry of configFiles) {
    await addCandidatePath(entry.path);
  }

  for (const legacyDir of resolveLegacyOmeletteDataDirs()) {
    await addCandidatePath(path.join(legacyDir, 'config', 'omelette-state.json'));
    await addCandidatePath(path.join(legacyDir, 'config', 'omlette-state.json'));
  }

  return candidateEntries.sort((left, right) =>
    (right.mtimeMs - left.mtimeMs) ||
    String(right.name || right.path).localeCompare(String(left.name || left.path))
  );
}

async function restoreFromLatestValidBackup(corruptionError) {
  const candidates = await collectRecoveryCandidates();
  const corruptCopyPath = await preserveCorruptStateFile();

  for (const candidate of candidates) {
    try {
      const raw = await fs.promises.readFile(candidate.path);
      const parsed = parseStateBuffer(raw, candidate.path);
      const normalized = normalizeFullState(parsed);
      await writeStateFile(normalized, { backup: false });
      await writeBackupSnapshot(normalized);
      return normalized;
    } catch {}
  }

  corruptionError.corruptCopyPath = corruptCopyPath;
  throw corruptionError;
}

async function writeStateFile(payload, options = {}) {
  await ensureDirs();
  const { stateFile } = resolveStoragePaths();
  const tempPath = `${stateFile}.tmp`;
  await fs.promises.writeFile(tempPath, JSON.stringify(payload, null, 2), 'utf8');
  await fs.promises.rename(tempPath, stateFile);
  if (options.backup !== false) {
    await writeBackupSnapshot(payload);
  }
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

function statesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function updateFullState(updater) {
  return enqueueWrite(async () => {
    const current = await loadFullState();
    const next = normalizeFullState(await updater(current));
    if (statesEqual(current, next)) {
      return current;
    }
    await writeStateFile(next);
    return next;
  });
}

async function loadFullState() {
  let existingRaw;
  try {
    existingRaw = await readStateFile();
  } catch (error) {
    if (error.code !== 'OMELETTE_STATE_CORRUPT') {
      throw error;
    }
    return restoreFromLatestValidBackup(error);
  }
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
  const current = await loadFullState();
  const backupPath = await writeBackupSnapshot(current);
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
  const hasKnownSection = ['renderer', 'commentGenerator'].some((key) => key in parsedJson);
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
  loadCommentState,
  saveCommentState,
  exportBackup,
  importBackup
};
