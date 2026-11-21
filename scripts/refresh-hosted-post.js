const path = require('path');

function parseArgs(argv = []) {
  const options = {
    dataDir: '',
    queueItemId: '',
    latest: false
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = String(argv[index] || '').trim();
    if (!argument) continue;
    if (argument === '--latest') {
      options.latest = true;
      continue;
    }
    if (argument === '--staging') {
      options.dataDir = defaultStagingDataDir();
      continue;
    }
    if (argument === '--data-dir') {
      index += 1;
      options.dataDir = path.resolve(String(argv[index] || ''));
      continue;
    }
    if (argument === '--queue-item-id') {
      index += 1;
      options.queueItemId = String(argv[index] || '').trim();
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function defaultStagingDataDir() {
  const projectRoot = path.resolve(__dirname, '..');
  const workspaceRoot = path.resolve(projectRoot, '..');
  return path.join(workspaceRoot, 'Artifacts', 'Omelette-Staging-Profile');
}

function isCloudCandidate(item) {
  return Boolean(item?.id && item?.postJobId && Number(item?.scheduleRevision) >= 1);
}

function sortCandidates(items = []) {
  return [...items].sort((left, right) => {
    const leftTime = Date.parse(left?.hostedPostUpdatedAt || left?.createdAt || left?.assignedScheduledAt || '') || 0;
    const rightTime = Date.parse(right?.hostedPostUpdatedAt || right?.createdAt || right?.assignedScheduledAt || '') || 0;
    if (rightTime !== leftTime) return rightTime - leftTime;
    return String(right?.id || '').localeCompare(String(left?.id || ''));
  });
}

function pickQueueItem(state, options) {
  const queueItems = Array.isArray(state?.queueItems) ? state.queueItems : [];
  const candidates = sortCandidates(queueItems.filter(isCloudCandidate));
  if (options.queueItemId) {
    const match = candidates.find((item) => item.id === options.queueItemId);
    if (!match) {
      throw new Error(`Queue item ${options.queueItemId} was not found in the selected data directory.`);
    }
    return match;
  }
  if (candidates.length === 1 || options.latest) {
    return candidates[0] || null;
  }
  if (!candidates.length) {
    return null;
  }
  const summary = candidates
    .slice(0, 8)
    .map((item) => `${item.id} (${item.hostedPostStatus || 'unknown'} @ ${item.hostedPostUpdatedAt || item.createdAt || item.assignedScheduledAt || 'n/a'})`)
    .join(', ');
  throw new Error(`Multiple cloud queue items found. Re-run with --queue-item-id <id> or --latest. Candidates: ${summary}`);
}

function summarizeItem(item = {}) {
  return {
    queueItemId: String(item.id || ''),
    postJobId: String(item.postJobId || ''),
    scheduleRevision: Number(item.scheduleRevision) || 0,
    hostedPostStatus: String(item.hostedPostStatus || ''),
    hostedPostSafeToClose: item.hostedPostSafeToClose === true,
    hostedPostWorkflowInstanceId: String(item.hostedPostWorkflowInstanceId || ''),
    hostedPostUpdatedAt: String(item.hostedPostUpdatedAt || ''),
    hostedPostLastError: String(item.hostedPostLastError || ''),
    assignedScheduledAt: String(item.assignedScheduledAt || ''),
    publishedPostId: String(item.publishedPostId || ''),
    publishedCommentId: String(item.publishedCommentId || '')
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.dataDir) {
    options.dataDir = defaultStagingDataDir();
  }
  process.env.OMELETTE_DATA_DIR = options.dataDir;

  const { app } = require('electron');
  const { configureElectronUserData } = require('../src/shared/data-paths');
  const BackendService = require('../src/backend/service');

  configureElectronUserData(app);

  let service = null;
  await app.whenReady();
  try {
    service = new BackendService({ startPublisherLoop: false });
    await service.ensureReady();
    const beforeState = await service.loadState();
    const selectedBefore = pickQueueItem(beforeState, options);
    if (!selectedBefore) {
      throw new Error(`No cloud queue items were found under ${options.dataDir}.`);
    }

    const result = await service.refreshHostedPost(selectedBefore.id);
    const afterState = await service.loadState();
    const selectedAfter = (Array.isArray(afterState?.queueItems) ? afterState.queueItems : [])
      .find((item) => item.id === selectedBefore.id) || selectedBefore;

    process.stdout.write(`${JSON.stringify({
      ok: true,
      dataDir: options.dataDir,
      before: summarizeItem(selectedBefore),
      result: {
        status: String(result?.status || ''),
        safeToClose: result?.safeToClose === true
      },
      after: summarizeItem(selectedAfter)
    }, null, 2)}\n`);
  } finally {
    service?.stopPublisherLoop?.();
    await app.quit();
  }
}

main().catch(async (error) => {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    message: String(error?.message || error)
  }, null, 2)}\n`);
  try {
    const { app } = require('electron');
    await app.quit();
  } catch {}
  process.exitCode = 1;
});
