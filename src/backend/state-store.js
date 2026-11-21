const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { resolveLegacyOmeletteDataDirs, resolveOmeletteDataDir } = require('../shared/data-paths');
const { createDefaultArchiveSettings, normalizeArchiveSettings } = require('../shared/archive-settings');

let writeChain = Promise.resolve();
let lastBackupTimestamp = 0;
let uncertainWriteError = null;
let lastRendererRevision = 0;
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
      systemUserToken: '',
      appId: '',
      appSecret: '',
      redirectUri: 'https://www.facebook.com/connect/login_success.html',
      theme: 'light',
      calendarViewMode: 'month',
      lastMediaDirectory: '',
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
    lastMediaDirectory: typeof settings.lastMediaDirectory === 'string'
      && !settings.lastMediaDirectory.includes('\0') && path.isAbsolute(settings.lastMediaDirectory)
      ? settings.lastMediaDirectory : '',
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
  for (const directory of [configDir, backupDir]) {
    const firstCreated = await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    if (firstCreated) {
      // Persist every newly created directory entry, including recursive parents.
      let current = directory;
      while (current !== path.dirname(firstCreated)) {
        await syncDirectory(current);
        current = path.dirname(current);
      }
      await syncDirectory(current);
    }
  }
}

async function syncDirectory(directory) {
  // Node cannot portably open Windows directories for fsync. File handles still
  // get flushed there; POSIX directory-sync errors must not become success.
  if (process.platform === 'win32') return;
  const handle = await fs.promises.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writePrivateFile(filePath, contents) {
  const handle = await fs.promises.open(filePath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Exclusive creation succeeded: never clean up a pre-existing collision.
    await fs.promises.unlink(filePath).catch(() => {});
    throw error;
  }
}

function createTimestampToken(timestamp = Date.now()) {
  return new Date(timestamp).toISOString().replace(/[:.]/g, '-');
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
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw createCorruptStateError(stateFile, 'State file is not valid JSON.', error);
  }
  assertValidState(parsed, stateFile);
  return parsed;
}

function assertValidState(candidate, source) {
  const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
  const version = candidate?.schemaVersion ?? candidate?.version;
  const validRenderer = record(candidate?.renderer)
    && record(candidate.renderer.settings)
    && ['categories', 'queueItems', 'scheduleSlots'].every((key) =>
      Array.isArray(candidate.renderer[key]) && candidate.renderer[key].every(record));
  const validComments = record(candidate?.commentGenerator) && Array.isArray(candidate.commentGenerator.fields);
  if (!record(candidate) || (version !== undefined && version !== 1)
    || !validRenderer
    || ('commentGenerator' in candidate && !validComments)) {
    throw createCorruptStateError(source, 'File does not contain a supported Omelette state structure.');
  }
}

function prepareRecoveredState(candidate, source) {
  const normalized = normalizeFullState(candidate);
  const hold = (item) => item.status === 'published' ? item : { ...item, recoveryRequired: true };
  normalized.renderer.queueItems = normalized.renderer.queueItems.map(hold);
  normalized.renderer.scheduleSlots = normalized.renderer.scheduleSlots.map(hold);
  normalized.renderer.recovery = { required: true, source, restoredAt: new Date().toISOString() };
  return normalized;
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
  const serialized = JSON.stringify(payload, null, 2);
  let backupPath;
  while (true) {
    // Keep snapshots distinct and chronologically sortable even within one millisecond.
    lastBackupTimestamp = Math.max(Date.now(), lastBackupTimestamp + 1);
    backupPath = path.join(backupDir, `${BACKUP_FILE_PREFIX}${createTimestampToken(lastBackupTimestamp)}.json`);
    try {
      await writePrivateFile(backupPath, serialized);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
  await syncDirectory(backupDir);
  await pruneRollingBackups();
  return backupPath;
}

async function preserveCorruptStateFile() {
  await ensureDirs();
  const { stateFile, backupDir } = resolveStoragePaths();
  const destination = path.join(backupDir, `${CORRUPT_FILE_PREFIX}${createTimestampToken()}-${randomUUID()}.bin`);
  await writePrivateFile(destination, await fs.promises.readFile(stateFile));
  await syncDirectory(backupDir);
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
    let parsed;
    try {
      const raw = await fs.promises.readFile(candidate.path);
      parsed = parseStateBuffer(raw, candidate.path);
    } catch { continue; }
    const normalized = prepareRecoveredState(parsed, candidate.path);
    normalized.renderer.stateRevision = nextRendererRevision(normalized.renderer);
    await writeStateFile(normalized);
    rememberRendererRevision(normalized.renderer);
    return normalized;
  }

  corruptionError.corruptCopyPath = corruptCopyPath;
  throw corruptionError;
}

async function writeStateFile(payload) {
  await ensureDirs();
  const { stateFile } = resolveStoragePaths();
  const tempPath = `${stateFile}.${randomUUID()}.tmp`;
  let replaced = false;
  let temporaryWritten = false;
  try {
    await writePrivateFile(tempPath, JSON.stringify(payload, null, 2));
    temporaryWritten = true;
    await fs.promises.rename(tempPath, stateFile);
    replaced = true;
    await syncDirectory(path.dirname(stateFile));
    await writeBackupSnapshot(payload);
  } catch (cause) {
    if (replaced) {
      // Never roll back a replacement or let an unchanged-state optimization
      // hide an uncertain save. Restart/recovery must establish state anew.
      uncertainWriteError = new Error('State was replaced, but durable save or backup confirmation failed. Restart Omelette before making further changes.');
      uncertainWriteError.code = 'OMELETTE_STATE_DURABILITY_UNCERTAIN';
      uncertainWriteError.stateCommitted = true;
      uncertainWriteError.cause = cause;
      throw uncertainWriteError;
    }
    throw cause;
  } finally {
    // Only this operation's exclusive temporary file is eligible for cleanup.
    if (temporaryWritten && !replaced) await fs.promises.unlink(tempPath).catch(() => {});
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
  normalized.renderer.stateRevision = rendererRevision(normalized.renderer);
  return normalized;
}

function rendererRevision(renderer) {
  const revision = renderer?.stateRevision;
  return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

function rememberRendererRevision(renderer) {
  lastRendererRevision = Math.max(lastRendererRevision, rendererRevision(renderer));
}

function nextRendererRevision(...renderers) {
  const revision = Math.max(lastRendererRevision, ...renderers.map(rendererRevision));
  if (revision >= Number.MAX_SAFE_INTEGER) {
    const error = new Error('State revision limit reached. State was not changed.');
    error.code = 'OMELETTE_STATE_REVISION_EXHAUSTED';
    throw error;
  }
  return revision + 1;
}

function assertStorageHealthy() {
  if (uncertainWriteError) throw uncertainWriteError;
}

function enqueueWrite(task) {
  const guardedTask = () => {
    assertStorageHealthy();
    return task();
  };
  const run = writeChain.then(guardedTask, guardedTask);
  writeChain = run.catch(() => {});
  return run;
}

function statesEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function updateFullState(updater) {
  return enqueueWrite(async () => {
    const current = await loadFullStateUnlocked();
    const next = normalizeFullState(await updater(current));
    // Revisions belong to the durable store, not stale renderer snapshots or
    // individual background publishers. No-op saves must not generate updates.
    next.renderer.stateRevision = current.renderer.stateRevision;
    if (!statesEqual(current.renderer, next.renderer)) {
      next.renderer.stateRevision = nextRendererRevision(current.renderer);
    }
    if (statesEqual(current, next)) {
      return current;
    }
    await writeStateFile(next);
    rememberRendererRevision(next.renderer);
    return next;
  });
}

function loadFullState() {
  return enqueueWrite(loadFullStateUnlocked);
}

async function loadFullStateUnlocked() {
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
  rememberRendererRevision(existing.renderer);
  return existing;
}

async function loadRendererState() {
  const state = await loadFullState();
  return state.renderer;
}

async function saveRendererState(renderer) {
  const state = await updateFullState((current) => {
    const nextRenderer = renderer || createDefaultRenderer();
    const committedArchive = current.renderer.settings.archive;
    const incomingArchive = nextRenderer.settings?.archive || {};
    const lastAutoClearAt = Date.parse(committedArchive.lastAutoClearAt) > (Date.parse(incomingArchive.lastAutoClearAt) || 0)
      ? committedArchive.lastAutoClearAt : incomingArchive.lastAutoClearAt;
    return {
      ...current,
      renderer: {
        ...nextRenderer,
        settings: {
          ...nextRenderer.settings,
          lastMediaDirectory: current.renderer.settings.lastMediaDirectory,
          archive: { ...incomingArchive, lastAutoClearAt }
        }
      }
    };
  });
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
    const candidates = (await listJsonFiles(backupDir)).sort((a, b) =>
      b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    if (candidates.length === 0) {
      return { canceled: true, message: 'No backups found.' };
    }
    for (const candidate of candidates) {
      try {
        parseStateBuffer(await fs.promises.readFile(candidate.path), candidate.path);
        source = candidate.path;
        break;
      } catch {}
    }
    if (!source) throw createCorruptStateError(backupDir, 'No valid Omelette backup was found.');
  }
  const raw = await fs.promises.readFile(source, 'utf8');
  const parsedJson = parseStateBuffer(Buffer.from(raw), source);
  const parsed = prepareRecoveredState(parsedJson, source);
  await enqueueWrite(async () => {
    let current;
    try {
      current = await readStateFile();
    } catch (error) {
      if (error.code !== 'OMELETTE_STATE_CORRUPT') throw error;
      await preserveCorruptStateFile();
    }
    parsed.renderer.stateRevision = nextRendererRevision(current?.renderer, parsed.renderer);
    await writeStateFile(parsed);
    rememberRendererRevision(parsed.renderer);
  });
  return { path: source };
}

async function updateArchiveSettings(partial) {
  const state = await updateFullState((current) => ({
    ...current,
    renderer: {
      ...current.renderer,
      settings: { ...current.renderer.settings, archive: { ...current.renderer.settings.archive, ...partial } }
    }
  }));
  return state.renderer.settings.archive;
}

async function updateMediaDirectory(directory) {
  if (typeof directory !== 'string' || directory.includes('\0') || !path.isAbsolute(directory)) {
    throw new TypeError('Media directory must be an absolute local path.');
  }
  await updateFullState((current) => ({
    ...current,
    renderer: {
      ...current.renderer,
      settings: { ...current.renderer.settings, lastMediaDirectory: directory }
    }
  }));
}

module.exports = {
  assertStorageHealthy,
  loadRendererState,
  saveRendererState,
  loadCommentState,
  saveCommentState,
  exportBackup,
  importBackup,
  updateArchiveSettings,
  updateMediaDirectory
};
