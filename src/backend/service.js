const fs = require('fs');
const os = require('os');
const path = require('path');
const { nativeImage } = require('electron');
const { URL } = require('url');

const OnboardingManager = require('../../modules/onboarding/token-manager');
const oauthClient = require('../../modules/onboarding/oauth-client');
const FrameMakerSettings = require('../../modules/frame-maker/frame-maker');
const {
  DEFAULT_FRAME_OUTPUT,
  buildFrameGeometry,
  buildPatternMarkup,
  clamp,
  createSeededRandom,
  escapeXml,
  resolveExecutionPatterns,
  resolveRecipeColors,
  sanitizeFrameSettings
} = require('../../modules/frame-maker/frame-render');
const CommentGenerator = require('../../modules/comment-generator/comment-schema');
const { createReplyManagerService } = require('./reply-manager-service');
const {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  localDateKeyForTimestamp,
  shouldUseLivePublish
} = require('./publish-policy');
const stateStore = require('./state-store');
const PUBLISH_INTERVAL_MS = 60_000;
const FACEBOOK_MIN_SCHEDULE_LEAD_MS = 20 * 60_000;
const FACEBOOK_SCHEDULE_AHEAD_DAYS = 29;
const FACEBOOK_SCHEDULE_AHEAD_MS = FACEBOOK_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000;
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60];
const COMMENT_RETRY_BACKOFF_MINUTES = [1, 2, 5, 10, 15, 30];
const NO_QUEUED_CONTENT_MESSAGE = 'This slot came due with no queued content.';

function resolveOmeletteDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Omelette');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Omelette');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Omelette');
}

const FRAME_RENDER_DIR = path.join(resolveOmeletteDataDir(), 'frame-renders');

function fileExtension(pathValue) {
  return path.extname(pathValue || '').toLowerCase();
}

function mimeTypeForPath(filePath) {
  const extension = fileExtension(filePath);
  if (extension === '.png') return 'image/png';
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.svg') return 'image/svg+xml';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  return 'application/octet-stream';
}

function isImagePath(filePath) {
  return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(filePath || '');
}

function isVideoPath(filePath) {
  return /\.(mp4|mov|m4v|avi)$/i.test(filePath || '');
}

function normalizePathForComparison(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeQueueItem(item = {}) {
  return {
    ...item,
    id: item.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    pageId: item.pageId || '',
    categoryId: item.categoryId || '',
    type: item.type || 'text',
    text: item.text || '',
    mediaPath: item.mediaPath || '',
    finalMediaPath: item.finalMediaPath || item.mediaPath || '',
    useFrame: Boolean(item.useFrame),
    frameSettings: item.frameSettings || null,
    firstComment: item.firstComment || '',
    status: item.status || 'queued',
    createdAt: item.createdAt || new Date().toISOString(),
    publishedAt: item.publishedAt || '',
    publishedObjectId: item.publishedObjectId || '',
    publishedPostId: item.publishedPostId || '',
    publishedCommentId: item.publishedCommentId || '',
    facebookScheduledObjectId: item.facebookScheduledObjectId || '',
    facebookScheduledPostId: item.facebookScheduledPostId || '',
    facebookScheduledAt: item.facebookScheduledAt || '',
    facebookScheduledPublishTime: item.facebookScheduledPublishTime || '',
    livePostResolvedAt: item.livePostResolvedAt || '',
    firstCommentStatus: item.firstComment ? item.firstCommentStatus || 'pending' : 'none',
    firstCommentRetryCount: Number(item.firstCommentRetryCount) || 0,
    nextFirstCommentRetryAt: item.nextFirstCommentRetryAt || '',
    lastFirstCommentAttemptAt: item.lastFirstCommentAttemptAt || '',
    firstCommentLastTargets: Array.isArray(item.firstCommentLastTargets) ? item.firstCommentLastTargets : [],
    firstCommentLastError: item.firstCommentLastError || '',
    errorMessage: item.errorMessage || '',
    retryCount: Number(item.retryCount) || 0,
    nextRetryAt: item.nextRetryAt || '',
    lastAttemptAt: item.lastAttemptAt || '',
    order: Number.isFinite(item.order) ? item.order : Date.now()
  };
}

function normalizeScheduleSlot(slot = {}) {
  return {
    ...slot,
    id: slot.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    pageId: slot.pageId || '',
    categoryId: slot.categoryId || '',
    scheduledAt: slot.scheduledAt || new Date().toISOString(),
    publishAt: slot.publishAt || slot.scheduledAt || new Date().toISOString(),
    status: slot.status || 'scheduled',
    assignedQueueItemId: slot.assignedQueueItemId || '',
    publishedObjectId: slot.publishedObjectId || '',
    publishedPostId: slot.publishedPostId || '',
    publishedCommentId: slot.publishedCommentId || '',
    facebookScheduledObjectId: slot.facebookScheduledObjectId || '',
    facebookScheduledPostId: slot.facebookScheduledPostId || '',
    facebookScheduledAt: slot.facebookScheduledAt || '',
    facebookScheduledPublishTime: slot.facebookScheduledPublishTime || '',
    livePostResolvedAt: slot.livePostResolvedAt || '',
    errorMessage: slot.errorMessage || '',
    retryCount: Number(slot.retryCount) || 0,
    nextRetryAt: slot.nextRetryAt || '',
    lastAttemptAt: slot.lastAttemptAt || ''
  };
}

function normalizeRendererState(state = {}) {
  const {
    __deleteQueueItemIds,
    __deleteScheduleSlotIds,
    __deleteCategoryIds,
    ...persistableState
  } = state || {};
  return {
    ...persistableState,
    settings: sanitizeRendererSettings(persistableState.settings || {}),
    categories: Array.isArray(persistableState.categories) ? persistableState.categories : [],
    queueItems: Array.isArray(persistableState.queueItems) ? persistableState.queueItems.map(normalizeQueueItem) : [],
    scheduleSlots: Array.isArray(persistableState.scheduleSlots) ? persistableState.scheduleSlots.map(normalizeScheduleSlot) : []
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
    pages: sanitizePagesForRenderer(settings.pages)
  };
}

function sanitizePagesForRenderer(pages = []) {
  return (Array.isArray(pages) ? pages : [])
    .map((page) => ({
      id: String(page?.id || '').trim(),
      name: String(page?.name || '').trim() || 'Untitled Page',
      isEnabled: page?.isEnabled !== false,
      source: String(page?.source || '').trim()
    }))
    .filter((page) => page.id);
}

function sanitizeOnboardingConfigForRenderer(config = {}) {
  const diagnostics = {};
  if (config && typeof config === 'object') {
    diagnostics.appConfigured = Boolean(config.appId);
    diagnostics.redirectUri = config.redirectUri || '';
    diagnostics.grantedScopes = Array.isArray(config.grantedScopes) ? config.grantedScopes.slice() : [];
    diagnostics.pageCount = sanitizePagesForRenderer(config.pages).length;
    diagnostics.defaultPageId = config.pageId || '';
  }
  return {
    appId: String(config?.appId || ''),
    redirectUri: String(config?.redirectUri || ''),
    scopes: Array.isArray(config?.scopes) ? config.scopes.slice() : [],
    pages: sanitizePagesForRenderer(config?.pages),
    defaultPageId: String(config?.pageId || ''),
    diagnostics
  };
}

function queueItemHasPublishedResult(item) {
  return item?.status === 'published' && Boolean(item.publishedPostId || item.publishedObjectId);
}

function getSlotPublishTimestamp(slot) {
  const candidate = Date.parse(slot?.publishAt || slot?.scheduledAt || '');
  if (Number.isFinite(candidate)) {
    return candidate;
  }
  return Date.now();
}

function scheduleSlotDedupKey(slot = {}) {
  return `${slot.pageId || ''}::${slot.categoryId || ''}::${slot.scheduledAt || slot.publishAt || ''}`;
}

function scheduleSlotStatusPriority(slot = {}) {
  const rank = {
    published: 5,
    'facebook-scheduled': 4,
    retrying: 3,
    scheduled: 2,
    'awaiting-content': 1,
    failed: 0
  };
  return rank[slot.status] ?? 0;
}

function scheduleSlotRecencyTimestamp(slot = {}) {
  const candidate = Date.parse(slot.lastAttemptAt || slot.facebookScheduledAt || slot.publishAt || slot.scheduledAt || '');
  return Number.isFinite(candidate) ? candidate : 0;
}

function shouldReplaceScheduleSlot(existing, candidate) {
  const existingPriority = scheduleSlotStatusPriority(existing);
  const candidatePriority = scheduleSlotStatusPriority(candidate);
  if (candidatePriority !== existingPriority) {
    return candidatePriority > existingPriority;
  }
  const existingAssigned = Boolean(existing.assignedQueueItemId);
  const candidateAssigned = Boolean(candidate.assignedQueueItemId);
  if (existingAssigned !== candidateAssigned) {
    return candidateAssigned;
  }
  return scheduleSlotRecencyTimestamp(candidate) > scheduleSlotRecencyTimestamp(existing);
}

function dedupeScheduleSlots(scheduleSlots = []) {
  const deduped = [];
  const keyToIndex = new Map();
  let changed = false;

  for (const slot of scheduleSlots) {
    const key = scheduleSlotDedupKey(slot);
    const existingIndex = keyToIndex.get(key);
    if (existingIndex === undefined) {
      keyToIndex.set(key, deduped.length);
      deduped.push(slot);
      continue;
    }
    changed = true;
    const existing = deduped[existingIndex];
    if (shouldReplaceScheduleSlot(existing, slot)) {
      deduped[existingIndex] = slot;
    }
  }

  return {
    scheduleSlots: deduped,
    changed: changed || deduped.length !== scheduleSlots.length
  };
}

function pruneNoContentFailureSlots(scheduleSlots = [], queueItems = []) {
  const nowMs = Date.now();
  const queueBuckets = new Set(
    (Array.isArray(queueItems) ? queueItems : [])
      .filter((item) => ['queued', 'retrying'].includes(item.status))
      .map((item) => `${item.pageId || ''}::${item.categoryId || ''}`)
  );
  const filtered = scheduleSlots.filter((slot) => {
    const publishAtMs = Date.parse(slot.publishAt || slot.scheduledAt || '');
    const isPastDue = Number.isFinite(publishAtMs) && publishAtMs <= nowMs;
    const hasPublishedData = Boolean(slot.publishedPostId || slot.publishedObjectId);
    const hasFacebookScheduledData = Boolean(slot.facebookScheduledPostId || slot.facebookScheduledObjectId);
    const bucketKey = `${slot.pageId || ''}::${slot.categoryId || ''}`;
    const hasPendingQueueForBucket = queueBuckets.has(bucketKey);

    if (isPastDue && ['scheduled', 'awaiting-content', 'retrying'].includes(slot.status) && !slot.assignedQueueItemId && !hasPendingQueueForBucket) {
      return false;
    }

    if (slot.status !== 'failed') {
      return true;
    }
    const message = String(slot.errorMessage || '').trim();
    const noContentFailure = message === NO_QUEUED_CONTENT_MESSAGE || message.toLowerCase().includes('no queued content');
    if (!noContentFailure) {
      return true;
    }
    if (slot.assignedQueueItemId || hasPublishedData || hasFacebookScheduledData) {
      return true;
    }
    return false;
  });
  return {
    scheduleSlots: filtered,
    changed: filtered.length !== scheduleSlots.length
  };
}

function classifyPublishError(error) {
  const message = String(error?.message || error || 'Publish failed.').trim();
  const normalized = message.toLowerCase();
  const retryable = [
    'fetch failed',
    'network',
    'timeout',
    'temporarily unavailable',
    'temporary',
    'try again',
    'rate limit',
    'service unavailable',
    'internal error'
  ].some((pattern) => normalized.includes(pattern));
  return { message, retryable };
}

async function fileToDataUrl(filePath) {
  const raw = await fs.promises.readFile(filePath);
  return `data:${mimeTypeForPath(filePath)};base64,${raw.toString('base64')}`;
}

function safeOutputBaseName(filePath) {
  const raw = path.basename(filePath || '', path.extname(filePath || '')) || 'frame';
  const cleaned = raw.replace(/[^a-z0-9-_]+/gi, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'frame';
}

function resolveSourceImageSize(inputPath) {
  try {
    const image = nativeImage.createFromPath(inputPath);
    const size = image.getSize();
    if (size.width > 0 && size.height > 0) {
      return size;
    }
  } catch {}
  return { width: DEFAULT_FRAME_OUTPUT.width, height: DEFAULT_FRAME_OUTPUT.height };
}

class BackendService {
  constructor(options = {}) {
    this.onboarding = new OnboardingManager();
    this.frameMaker = new FrameMakerSettings();
    this.commentGenerator = new CommentGenerator();
    this.pageTokens = new Map();
    this.publisherTimer = null;
    this.publisherTaskChain = Promise.resolve();
    this.replyManager = createReplyManagerService({
      dataDir: resolveOmeletteDataDir(),
      getSchedulerState: () => this.rendererState,
      getPageAccessToken: (pageId) => this.pageTokens.get(pageId) || '',
      graphClient: oauthClient,
      logAction: () => {}
    });
    this.ready = this.initialize();
    this.autoStartPublisherLoop = options.startPublisherLoop !== false;
    if (this.autoStartPublisherLoop) {
      this.startPublisherLoop();
    }
  }

  async initialize() {
    const rendererState = await stateStore.loadRendererState();
    const frameState = await stateStore.loadFrameMakerState();
    const commentState = await stateStore.loadCommentState();
    this.rendererState = normalizeRendererState(rendererState);
    if (this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
    }
    this.frameMaker.hydrate(frameState);
    this.commentGenerator.hydrate(commentState.fields || commentState);
    this.frameMakerState = frameState;
    this.commentState = commentState;
    const pages = await this._refreshPageTokens().catch(() => []);
    await this._syncRendererPages(pages).catch(() => {});
    await this.replyManager.start().catch(() => {});
  }

  async ensureReady() {
    await this.ready;
  }

  async reload() {
    this.ready = this.initialize();
    await this.ready;
  }

  startPublisherLoop() {
    if (this.publisherTimer) {
      clearInterval(this.publisherTimer);
    }
    this.publisherTimer = setInterval(() => {
      this.runPublisherNow().catch(() => {});
    }, PUBLISH_INTERVAL_MS);
    if (typeof this.publisherTimer.unref === 'function') {
      this.publisherTimer.unref();
    }
  }

  stopPublisherLoop() {
    if (!this.publisherTimer) {
      return;
    }
    clearInterval(this.publisherTimer);
    this.publisherTimer = null;
  }

  _runPublisherTask(task) {
    const run = this.publisherTaskChain.catch(() => {}).then(() => task());
    this.publisherTaskChain = run.catch(() => {});
    return run;
  }

  _mergeRendererStateForSave(currentState, incomingState) {
    const current = normalizeRendererState(currentState);
    const incoming = normalizeRendererState(incomingState);
    const deletedQueueItemIds = new Set(Array.isArray(incomingState?.__deleteQueueItemIds) ? incomingState.__deleteQueueItemIds : []);
    const deletedScheduleSlotIds = new Set(Array.isArray(incomingState?.__deleteScheduleSlotIds) ? incomingState.__deleteScheduleSlotIds : []);
    const deletedCategoryIds = new Set(Array.isArray(incomingState?.__deleteCategoryIds) ? incomingState.__deleteCategoryIds : []);
    const currentItems = new Map(current.queueItems.map((item) => [item.id, item]));
    const currentSlots = new Map(current.scheduleSlots.map((slot) => [slot.id, slot]));
    const incomingItemIds = new Set(incoming.queueItems.map((item) => item.id));
    const incomingSlotIds = new Set(incoming.scheduleSlots.map((slot) => slot.id));

    const queueItems = incoming.queueItems.map((item) => {
      const existing = currentItems.get(item.id);
      if (!existing || existing.status !== 'scheduled' || item.status === 'published') {
        return item;
      }
      return {
        ...item,
        type: existing.type,
        text: existing.text,
        mediaPath: existing.mediaPath,
        finalMediaPath: existing.finalMediaPath,
        useFrame: existing.useFrame,
        frameSettings: existing.frameSettings,
        status: 'scheduled',
        facebookScheduledObjectId: existing.facebookScheduledObjectId,
        facebookScheduledPostId: existing.facebookScheduledPostId,
        facebookScheduledAt: existing.facebookScheduledAt,
        facebookScheduledPublishTime: existing.facebookScheduledPublishTime,
        livePostResolvedAt: existing.livePostResolvedAt,
        firstCommentStatus: existing.firstCommentStatus || item.firstCommentStatus,
        errorMessage: existing.errorMessage,
        retryCount: existing.retryCount,
        nextRetryAt: existing.nextRetryAt,
        lastAttemptAt: existing.lastAttemptAt
      };
    });
    for (const item of current.queueItems) {
      const explicitlyDeleted = deletedQueueItemIds.has(item.id) || deletedCategoryIds.has(item.categoryId);
      if (item.status === 'scheduled' && !incomingItemIds.has(item.id) && !explicitlyDeleted) {
        queueItems.push(item);
      }
    }

    const scheduleSlots = incoming.scheduleSlots.map((slot) => {
      const existing = currentSlots.get(slot.id);
      if (!existing || existing.status !== 'facebook-scheduled' || slot.status === 'published') {
        return slot;
      }
      return {
        ...slot,
        status: 'facebook-scheduled',
        assignedQueueItemId: existing.assignedQueueItemId,
        facebookScheduledObjectId: existing.facebookScheduledObjectId,
        facebookScheduledPostId: existing.facebookScheduledPostId,
        facebookScheduledAt: existing.facebookScheduledAt,
        facebookScheduledPublishTime: existing.facebookScheduledPublishTime,
        livePostResolvedAt: existing.livePostResolvedAt,
        errorMessage: existing.errorMessage,
        retryCount: existing.retryCount,
        nextRetryAt: existing.nextRetryAt,
        lastAttemptAt: existing.lastAttemptAt
      };
    });
    for (const slot of current.scheduleSlots) {
      const explicitlyDeleted = deletedScheduleSlotIds.has(slot.id) || deletedCategoryIds.has(slot.categoryId) || deletedQueueItemIds.has(slot.assignedQueueItemId);
      if (slot.status === 'facebook-scheduled' && !incomingSlotIds.has(slot.id) && !explicitlyDeleted) {
        scheduleSlots.push(slot);
      }
    }

    return normalizeRendererState({
      ...current,
      ...incoming,
      settings: {
        ...current.settings,
        ...incoming.settings
      },
      queueItems,
      scheduleSlots
    });
  }

  _dedupeScheduleSlots() {
    const { scheduleSlots, changed } = dedupeScheduleSlots(this.rendererState.scheduleSlots);
    if (changed) {
      this.rendererState.scheduleSlots = scheduleSlots;
    }
    return changed;
  }

  _pruneNoContentFailureSlots() {
    const { scheduleSlots, changed } = pruneNoContentFailureSlots(this.rendererState.scheduleSlots, this.rendererState.queueItems);
    if (changed) {
      this.rendererState.scheduleSlots = scheduleSlots;
    }
    return changed;
  }

  async loadState() {
    await this.ensureReady();
    this.rendererState = normalizeRendererState(await stateStore.loadRendererState());
    if (this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
    }
    return this.rendererState;
  }

  async saveState(state) {
    await this.ensureReady();
    const incoming = state && typeof state === 'object' ? state : {};
    this.rendererState = this._mergeRendererStateForSave(this.rendererState, incoming);
    this._dedupeScheduleSlots();
    this._pruneNoContentFailureSlots();
    this.rendererState = await stateStore.saveRendererState(this.rendererState);
    return this.rendererState;
  }

  async exportBackup() {
    await this.ensureReady();
    return stateStore.exportBackup();
  }

  async importBackup(backupPath) {
    const result = await stateStore.importBackup(backupPath);
    if (!result.canceled) {
      await this.reload();
    }
    return result;
  }

  async getCommentsState() {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    return this.replyManager.buildRendererState();
  }

  async refreshCommentsNow() {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    return this.replyManager.refreshNow();
  }

  async saveCommentsSettings(settings) {
    await this.ensureReady();
    return this.replyManager.saveSettings(settings);
  }

  async sendCommentReply(commentId, message) {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    return this.replyManager.sendReply(commentId, message);
  }

  async updateCommentStatus(commentId, status) {
    await this.ensureReady();
    return this.replyManager.updateItemStatus(commentId, status);
  }

  async dismissAllOpenComments() {
    await this.ensureReady();
    return this.replyManager.dismissAllOpenItems();
  }

  async moderateComment(commentId, action, options) {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    return this.replyManager.moderateComment(commentId, action, options);
  }

  async configureOnboarding(payload) {
    await this.ensureReady();
    const config = await this.onboarding.configureApp(payload);
    return sanitizeOnboardingConfigForRenderer(config);
  }

  async getOnboardingConfig() {
    await this.ensureReady();
    const config = await this.onboarding.getConfig();
    return sanitizeOnboardingConfigForRenderer(config);
  }

  async getOnboardingDiagnostics() {
    await this.ensureReady();
    return this.onboarding.getDiagnostics();
  }

  async startOnboardingWizard(payload) {
    await this.ensureReady();
    const result = await this.onboarding.startWizard(payload);
    const statusSnapshot = await this.testAllConnections();
    return {
      ...result,
      pages: statusSnapshot.pages,
      statuses: statusSnapshot.results
    };
  }

  async fetchPageList() {
    await this.ensureReady();
    const pages = await this.onboarding.fetchPageList();
    return sanitizePagesForRenderer(pages);
  }

  async saveOnboardingPageSelection(payload) {
    await this.ensureReady();
    const result = await this.onboarding.selectPages(payload);
    const statusSnapshot = await this.testAllConnections();
    return {
      ...result,
      pages: statusSnapshot.pages,
      statuses: statusSnapshot.results
    };
  }

  async testConnection() {
    await this.ensureReady();
    return this.onboarding.testConnection();
  }

  async _syncRendererPages(pages = []) {
    const sanitized = pages.map((page) => ({ id: page.id, name: page.name }));
    this.rendererState.settings.pages = sanitized;
    if (!sanitized.length) {
      this.rendererState.settings.defaultPageId = '';
    } else if (!this.rendererState.settings.defaultPageId || !sanitized.some((page) => page.id === this.rendererState.settings.defaultPageId)) {
      this.rendererState.settings.defaultPageId = sanitized[0].id;
    }
    this.rendererState = await stateStore.saveRendererState(this.rendererState);
    return sanitized;
  }

  async testAllConnections() {
    await this.ensureReady();
    const pages = await this._refreshPageTokens();
    const sanitized = await this._syncRendererPages(pages);
    if (!pages.length) {
      return {
        mode: 'live',
        results: [],
        pages: sanitized
      };
    }
    const results = await Promise.all(pages.map((page) => this._testPage(page)));
    return { mode: 'live', results, pages: sanitized };
  }

  async _refreshPageTokens() {
    let pages = [];
    try {
      pages = await this.onboarding.fetchPageList();
    } catch {
      return [];
    }
    this.pageTokens.clear();
    pages.forEach((page) => {
      if (page.id && page.access_token) {
        this.pageTokens.set(page.id, page.access_token);
      }
    });
    return pages;
  }

  async _testPage(page) {
    const target = new URL(`https://graph.facebook.com/${page.id}`);
    target.searchParams.set('fields', 'id,name');
    target.searchParams.set('access_token', page.access_token || '');
    try {
      await oauthClient.fetchJson(target.toString());
      return { pageId: page.id, ok: true, message: 'Page token validated.', pageName: page.name };
    } catch (error) {
      const isOAuthError = Number(error?.payload?.error?.code) === 190;
      const message = isOAuthError
        ? 'Meta rejected this token. Reconnect Meta to refresh Page access.'
        : (error.message || 'Validation failed.');
      return { pageId: page.id, ok: false, message, pageName: page.name };
    }
  }

  async fetchMetricsOverview(payload) {
    await this.ensureReady();
    const pageId = payload?.pageId || this.rendererState.settings?.defaultPageId || '';
    const page = (this.rendererState.settings?.pages || []).find((entry) => entry.id === pageId) || null;
    const days = Math.max(1, Number(payload?.days) || 28);
    const postLimit = Math.max(1, Number(payload?.postLimit) || 12);
    const today = new Date();
    const publishedItems = this.rendererState.queueItems
      .filter((item) => item.pageId === pageId && item.status === 'published')
      .sort((a, b) => new Date(b.publishedAt || b.createdAt || 0).getTime() - new Date(a.publishedAt || a.createdAt || 0).getTime());

    const daily = Array.from({ length: days }, (_, index) => {
      const date = new Date(today);
      date.setDate(today.getDate() - (days - index - 1));
      const dateKey = date.toISOString().slice(0, 10);
      const publishedThatDay = publishedItems.filter((item) => (item.publishedAt || '').slice(0, 10) === dateKey);
      const queuedThatDay = this.rendererState.scheduleSlots.filter((slot) => (slot.scheduledAt || '').slice(0, 10) === dateKey).length;
      const publishedCount = publishedThatDay.length;
      return {
        date: date.toISOString(),
        page_impressions: publishedCount * 180 + queuedThatDay * 35,
        page_impressions_unique: publishedCount * 120 + queuedThatDay * 20,
        page_post_engagements: publishedCount * 24 + queuedThatDay * 6
      };
    });

    const totals = daily.reduce((accumulator, row) => ({
      page_impressions: accumulator.page_impressions + row.page_impressions,
      page_impressions_unique: accumulator.page_impressions_unique + row.page_impressions_unique,
      page_post_engagements: accumulator.page_post_engagements + row.page_post_engagements
    }), {
      page_impressions: 0,
      page_impressions_unique: 0,
      page_post_engagements: 0
    });

    const latest = daily[daily.length - 1] || {
      page_impressions: 0,
      page_impressions_unique: 0,
      page_post_engagements: 0
    };

    const posts = publishedItems.slice(0, postLimit).map((item, index) => ({
      createdTime: item.publishedAt || item.createdAt || new Date().toISOString(),
      messagePreview: String(item.text || '').slice(0, 160),
      permalinkUrl: '',
      reactions: 18 + index * 3,
      comments: item.firstComment ? 1 : 0,
      shares: index % 3,
      insights: {
        post_impressions: 140 + index * 25,
        post_impressions_unique: 95 + index * 18,
        post_engaged_users: 22 + index * 4
      }
    }));

    const summary = {
      pageId,
      pageName: page?.name || 'Selected Page',
      followersCount: page ? 100 + publishedItems.length * 5 : 0,
      fanCount: page ? 100 + publishedItems.length * 5 : 0,
      totals,
      latest
    };

    return {
      summary,
      daily,
      posts
    };
  }

  async pickMedia() {
    return { canceled: true };
  }

  async generateComment() {
    await this.ensureReady();
    await this._ensureCommentFields();
    const comment = this.commentGenerator.randomComment();
    await this.persistCommentState();
    return { comment: comment || "" };
  }

  async publishQueueItemNow(queueItemId) {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      await this._refreshPageTokens().catch(() => {});
      const item = this.rendererState.queueItems.find((entry) => entry.id === queueItemId);
      if (!item) {
        throw new Error('Queue item not found.');
      }
      if (item.status === 'scheduled') {
        throw new Error('This item is already scheduled inside Facebook.');
      }
      if (queueItemHasPublishedResult(item)) {
        return { ok: true, postId: item.publishedPostId || item.publishedObjectId };
      }
      const existingPublish = findCategoryPublishForDay(this.rendererState.queueItems, {
        pageId: item.pageId,
        categoryId: item.categoryId,
        excludeQueueItemId: item.id
      });
      if (existingPublish) {
        item.errorMessage = buildCategoryPublishConflictMessage(existingPublish);
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
        throw new Error(item.errorMessage);
      }

      try {
        const postResult = await this._publishQueueItemLive(item);
        this._applyPublishedResult(item, null, postResult, new Date().toISOString());
        await this._processPendingFirstComments();
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
        return { ok: true, postId: item.publishedPostId };
      } catch (error) {
        item.status = 'failed';
        item.errorMessage = error.message || 'Publish failed.';
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
        throw error;
      }
    });
  }

  async runPublisherNow() {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      if (this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
      }
      await this._refreshPageTokens().catch(() => {});
      const nowMs = Date.now();
      let scheduled = 0;
      let resolved = 0;
      let failed = 0;
      let waiting = 0;
      let skippedNoContent = 0;

      const dueFacebookSlots = this.rendererState.scheduleSlots.filter((slot) => this._isFacebookScheduledSlotDue(slot, nowMs));
      for (const slot of dueFacebookSlots) {
        const result = await this._resolveFacebookScheduledSlot(slot);
        if (result.resolved) {
          resolved += 1;
        } else if (result.failed) {
          failed += 1;
        } else {
          waiting += 1;
        }
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
      }

      const slotsToSchedule = this.rendererState.scheduleSlots
        .filter((slot) => this._isSlotInFacebookSchedulingWindow(slot, nowMs))
        .sort((a, b) => getSlotPublishTimestamp(a) - getSlotPublishTimestamp(b));
      for (const slot of slotsToSchedule) {
        const result = await this._scheduleSlotOnFacebook(slot, nowMs);
        if (result.scheduled) {
          scheduled += 1;
        } else if (result.published) {
          resolved += 1;
        } else if (result.skippedNoContent) {
          skippedNoContent += 1;
          this.rendererState.scheduleSlots = this.rendererState.scheduleSlots.filter((entry) => entry.id !== slot.id);
        } else if (result.failed) {
          failed += 1;
        } else {
          waiting += 1;
        }
        if (result.changed) {
          this.rendererState = await stateStore.saveRendererState(this.rendererState);
        }
      }

      const commentRetried = await this._processPendingFirstComments();
      if (commentRetried > 0) {
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
      }

      return { ok: true, facebookScheduled: scheduled, published: resolved, failed, waiting, skippedNoContent, commentRetried };
    });
  }

  _isFacebookScheduledSlotDue(slot, nowMs = Date.now()) {
    return slot.status === 'facebook-scheduled' &&
      (!slot.nextRetryAt || Date.parse(slot.nextRetryAt) <= nowMs) &&
      getSlotPublishTimestamp(slot) <= nowMs;
  }

  _isSlotInFacebookSchedulingWindow(slot, nowMs = Date.now()) {
    if (!['scheduled', 'awaiting-content', 'retrying'].includes(slot.status)) {
      return false;
    }
    if (slot.nextRetryAt && Date.parse(slot.nextRetryAt) > nowMs) {
      return false;
    }
    const publishAtMs = getSlotPublishTimestamp(slot);
    if (this._shouldUseLivePublishForPage(slot.pageId)) {
      return publishAtMs <= nowMs + FACEBOOK_SCHEDULE_AHEAD_MS;
    }
    return publishAtMs <= nowMs;
  }

  _shouldUseLivePublishForPage(pageId) {
    return shouldUseLivePublish({ token: this.pageTokens.get(pageId) });
  }

  _findNextQueuedItem(pageId, categoryId) {
    return this.rendererState.queueItems
      .filter((item) => ['queued', 'retrying'].includes(item.status) && item.pageId === pageId && item.categoryId === categoryId)
      .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()))[0] || null;
  }

  _resolveQueueItemForSlot(slot) {
    if (slot.assignedQueueItemId) {
      const assigned = this.rendererState.queueItems.find((item) => item.id === slot.assignedQueueItemId);
      if (assigned && assigned.status !== 'published') {
        return assigned;
      }
    }
    return this._findNextQueuedItem(slot.pageId, slot.categoryId);
  }

  async _scheduleSlotOnFacebook(slot, nowMs = Date.now()) {
    const publishAtMs = getSlotPublishTimestamp(slot);
    const queueItem = this._resolveQueueItemForSlot(slot);
    if (!queueItem) {
      if (publishAtMs <= nowMs) {
        return { changed: true, skippedNoContent: true };
      }
      return { changed: false, waiting: true };
    }
    slot.assignedQueueItemId = queueItem.id;

    if (!this._shouldUseLivePublishForPage(slot.pageId)) {
      const message = 'No live Page token available. Run Meta onboarding before Omelette can schedule posts.';
      slot.status = 'failed';
      slot.errorMessage = message;
      slot.lastAttemptAt = new Date().toISOString();
      queueItem.status = 'failed';
      queueItem.errorMessage = message;
      queueItem.lastAttemptAt = slot.lastAttemptAt;
      return { changed: true, failed: true };
    }

    if (publishAtMs < nowMs + FACEBOOK_MIN_SCHEDULE_LEAD_MS) {
      const message = 'Facebook scheduled posts need at least 20 minutes of lead time. Move this slot later so Omelette can hand it to Facebook before it goes live.';
      slot.status = 'failed';
      slot.errorMessage = message;
      slot.lastAttemptAt = new Date().toISOString();
      queueItem.status = 'queued';
      queueItem.errorMessage = message;
      queueItem.lastAttemptAt = slot.lastAttemptAt;
      return { changed: true, failed: true };
    }

    try {
      const attemptAt = new Date().toISOString();
      const scheduleResult = await this._scheduleQueueItemOnFacebook(queueItem, slot);
      this._applyFacebookScheduledResult(queueItem, slot, scheduleResult, publishAtMs, attemptAt);
      await this._cleanupScheduledDerivative(queueItem, slot);
      return { changed: true, scheduled: true };
    } catch (error) {
      const diagnosis = classifyPublishError(error);
      const attemptAt = new Date().toISOString();
      const retryCount = (slot.retryCount || 0) + 1;
      const retryMinutes = diagnosis.retryable ? (RETRY_BACKOFF_MINUTES[retryCount - 1] ?? null) : null;
      slot.lastAttemptAt = attemptAt;
      queueItem.lastAttemptAt = attemptAt;
      if (retryMinutes) {
        const retryAt = new Date(Date.now() + retryMinutes * 60_000).toISOString();
        slot.status = 'retrying';
        slot.errorMessage = `${diagnosis.message} Retrying Facebook scheduling in ${retryMinutes} minute${retryMinutes === 1 ? '' : 's'}.`;
        slot.retryCount = retryCount;
        slot.nextRetryAt = retryAt;
        queueItem.status = 'retrying';
        queueItem.errorMessage = slot.errorMessage;
        queueItem.retryCount = retryCount;
        queueItem.nextRetryAt = retryAt;
        return { changed: true, waiting: true };
      }
      if (queueItem.type === 'video') {
        const fallback = await this._promptRegularVideoFallback(queueItem, slot, error, {
          mode: 'schedule',
          scheduledPublishTime: Math.floor(publishAtMs / 1000)
        }).catch((fallbackError) => ({ ok: false, error: fallbackError }));
        if (fallback?.ok && fallback.payload) {
          this._applyFacebookScheduledResult(queueItem, slot, fallback.payload, publishAtMs, attemptAt);
          queueItem.errorMessage = 'Reel scheduling failed, so this was scheduled as a regular Facebook video after confirmation.';
          slot.errorMessage = queueItem.errorMessage;
          return { changed: true, scheduled: true };
        }
      }
      slot.status = 'failed';
      slot.errorMessage = diagnosis.message;
      slot.retryCount = retryCount;
      slot.nextRetryAt = '';
      queueItem.status = 'failed';
      queueItem.errorMessage = diagnosis.message;
      queueItem.retryCount = retryCount;
      queueItem.nextRetryAt = '';
      return { changed: true, failed: true };
    }
  }

  _applyFacebookScheduledResult(queueItem, slot, scheduleResult, publishAtMs, attemptAt) {
    const scheduledPublishTime = String(Math.floor(publishAtMs / 1000));
    queueItem.status = 'scheduled';
    queueItem.facebookScheduledObjectId = scheduleResult.id || scheduleResult.objectId || scheduleResult.post_id || '';
    queueItem.facebookScheduledPostId = scheduleResult.post_id || scheduleResult.postId || '';
    queueItem.facebookScheduledAt = attemptAt;
    queueItem.facebookScheduledPublishTime = scheduledPublishTime;
    queueItem.firstCommentStatus = queueItem.firstComment ? 'waiting-for-post' : 'none';
    queueItem.errorMessage = '';
    queueItem.retryCount = 0;
    queueItem.nextRetryAt = '';
    queueItem.lastAttemptAt = attemptAt;

    slot.status = 'facebook-scheduled';
    slot.facebookScheduledObjectId = queueItem.facebookScheduledObjectId;
    slot.facebookScheduledPostId = queueItem.facebookScheduledPostId;
    slot.facebookScheduledAt = attemptAt;
    slot.facebookScheduledPublishTime = scheduledPublishTime;
    slot.errorMessage = '';
    slot.retryCount = 0;
    slot.nextRetryAt = '';
    slot.lastAttemptAt = attemptAt;
  }

  _applyPublishedResult(queueItem, slot, postResult, publishedAt, options = {}) {
    queueItem.status = 'published';
    queueItem.publishedAt = publishedAt;
    queueItem.publishedObjectId = postResult.id || postResult.objectId || postResult.post_id || queueItem.publishedObjectId || '';
    queueItem.publishedPostId = postResult.post_id || postResult.postId || postResult.id || queueItem.publishedPostId || '';
    queueItem.errorMessage = options.errorMessage || '';
    queueItem.retryCount = 0;
    queueItem.nextRetryAt = '';
    queueItem.lastAttemptAt = publishedAt;
    queueItem.firstCommentStatus = queueItem.firstComment ? 'retrying' : 'none';
    if (slot) {
      slot.status = 'published';
      slot.assignedQueueItemId = queueItem.id;
      slot.publishedObjectId = queueItem.publishedObjectId;
      slot.publishedPostId = queueItem.publishedPostId;
      slot.errorMessage = options.errorMessage || '';
      slot.retryCount = 0;
      slot.nextRetryAt = '';
      slot.lastAttemptAt = publishedAt;
    }
  }

  async _scheduleQueueItemOnFacebook(queueItem, slot) {
    const token = this.pageTokens.get(slot.pageId || queueItem.pageId);
    const pageId = slot.pageId || queueItem.pageId;
    const graphVersion = this.rendererState.settings?.graphVersion || 'v22.0';
    const scheduledPublishTime = Math.floor(getSlotPublishTimestamp(slot) / 1000);
    const message = queueItem.text || 'Omelette post';
    const mediaPath = queueItem.finalMediaPath || queueItem.mediaPath || '';
    if (queueItem.type === 'text') {
      return oauthClient.scheduleFeed({ pageId, accessToken: token, message, scheduledPublishTime, graphVersion });
    }
    if (queueItem.type === 'image') {
      if (!mediaPath) {
        throw new Error('Image queue items require a media file.');
      }
      return oauthClient.schedulePhoto({ pageId, accessToken: token, caption: message, filePath: mediaPath, scheduledPublishTime, graphVersion });
    }
    if (queueItem.type === 'video') {
      if (!mediaPath) {
        throw new Error('Video queue items require a media file.');
      }
      return this._scheduleVideoAsReel({ pageId, token, message, mediaPath, scheduledPublishTime, graphVersion });
    }
    throw new Error(`Unsupported queue item type: ${queueItem.type}`);
  }

  async _publishQueueItemLive(queueItem) {
    const token = this.pageTokens.get(queueItem.pageId);
    const graphVersion = this.rendererState.settings?.graphVersion || 'v22.0';
    const message = queueItem.text || 'Omelette post';
    const mediaPath = queueItem.finalMediaPath || queueItem.mediaPath || '';
    if (!shouldUseLivePublish({ token })) {
      throw new Error('No live Page token available. Run Meta onboarding before Omelette can publish posts.');
    }
    if (queueItem.type === 'image' && mediaPath) {
      return oauthClient.publishPhoto({ pageId: queueItem.pageId, accessToken: token, caption: message, filePath: mediaPath, graphVersion });
    }
    if (queueItem.type === 'video') {
      try {
        return await this._publishVideoAsReel({ pageId: queueItem.pageId, token, message, mediaPath, graphVersion });
      } catch (error) {
        const fallback = await this._promptRegularVideoFallback(queueItem, {}, error, { mode: 'publish' });
        if (fallback?.ok && fallback.payload) {
          return fallback.payload;
        }
        throw error;
      }
    }
    return oauthClient.publishFeed({ pageId: queueItem.pageId, accessToken: token, message, graphVersion });
  }

  async _publishVideoAsReel({ pageId, token, message, mediaPath, graphVersion }) {
    if (!mediaPath) {
      throw new Error('Video queue items require a media file.');
    }
    const session = await oauthClient.startReelUpload({ pageId, accessToken: token, graphVersion });
    await oauthClient.uploadReelVideo({ uploadUrl: session.uploadUrl, accessToken: token, filePath: mediaPath });
    return oauthClient.finishReelUpload({
      pageId,
      accessToken: token,
      videoId: session.videoId,
      description: message,
      videoState: 'PUBLISHED',
      graphVersion
    });
  }

  async _scheduleVideoAsReel({ pageId, token, message, mediaPath, scheduledPublishTime, graphVersion }) {
    const session = await oauthClient.startReelUpload({ pageId, accessToken: token, graphVersion });
    await oauthClient.uploadReelVideo({ uploadUrl: session.uploadUrl, accessToken: token, filePath: mediaPath });
    return oauthClient.finishReelUpload({
      pageId,
      accessToken: token,
      videoId: session.videoId,
      description: message,
      videoState: 'SCHEDULED',
      scheduledPublishTime,
      graphVersion
    });
  }

  async _promptRegularVideoFallback(queueItem, slot, reelError, options = {}) {
    if (queueItem.type !== 'video') {
      return { ok: false };
    }
    const action = options.mode === 'schedule' ? 'schedule' : 'post';
    const confirmed = typeof globalThis.confirm === 'function'
      ? globalThis.confirm(`Reel ${action} failed:\n\n${reelError?.message || reelError}\n\nSubmit this video as a regular Facebook video instead?`)
      : false;
    if (!confirmed) {
      return { ok: false, declined: true };
    }
    const pageId = slot.pageId || queueItem.pageId;
    const token = this.pageTokens.get(pageId);
    const graphVersion = this.rendererState.settings?.graphVersion || 'v22.0';
    const mediaPath = queueItem.finalMediaPath || queueItem.mediaPath || '';
    const payload = await oauthClient.publishRegularVideo({
      pageId,
      accessToken: token,
      description: queueItem.text || 'Omelette post',
      filePath: mediaPath,
      scheduledPublishTime: options.mode === 'schedule' ? options.scheduledPublishTime : null,
      graphVersion
    });
    return { ok: true, payload };
  }

  async _resolveFacebookScheduledSlot(slot) {
    const queueItem = this.rendererState.queueItems.find((item) => item.id === slot.assignedQueueItemId);
    if (!queueItem) {
      slot.status = 'failed';
      slot.errorMessage = 'Facebook scheduled this slot, but Omelette can no longer find the queued post record.';
      slot.lastAttemptAt = new Date().toISOString();
      return { failed: true };
    }
    const pageId = slot.pageId || queueItem.pageId;
    const token = this.pageTokens.get(pageId);
    if (!shouldUseLivePublish({ token })) {
      return this._retryScheduledPostResolution(slot, queueItem, 'No live Page token available. Reconnect Meta before Omelette can check this scheduled post.');
    }
    const result = await this._resolveLiveFacebookPost(queueItem, slot, pageId, token);
    if (!result.ok) {
      return this._retryScheduledPostResolution(slot, queueItem, result.error);
    }
    const resolvedAt = new Date().toISOString();
    this._applyPublishedResult(queueItem, slot, result.payload, result.payload.created_time || resolvedAt);
    queueItem.livePostResolvedAt = resolvedAt;
    slot.livePostResolvedAt = resolvedAt;
    return { resolved: true };
  }

  async _resolveLiveFacebookPost(queueItem, slot, pageId, token) {
    const graphVersion = this.rendererState.settings?.graphVersion || 'v22.0';
    const candidates = [
      slot.facebookScheduledPostId,
      slot.facebookScheduledObjectId,
      queueItem.facebookScheduledPostId,
      queueItem.facebookScheduledObjectId
    ].filter(Boolean);
    for (const objectId of [...new Set(candidates)]) {
      const payload = await oauthClient.lookupObject({
        objectId,
        accessToken: token,
        fields: 'id,post_id,created_time,permalink_url,is_published,status',
        graphVersion
      }).catch(() => null);
      if (!payload?.id || payload.is_published === false) {
        continue;
      }
      return {
        ok: true,
        payload: {
          ...payload,
          post_id: payload.post_id || (String(payload.id).includes('_') ? payload.id : '')
        }
      };
    }

    const publishAtMs = getSlotPublishTimestamp(slot);
    const since = Math.max(0, Math.floor((publishAtMs - 30 * 60_000) / 1000));
    const recent = await oauthClient.fetchPagePosts({
      pageId,
      accessToken: token,
      fields: 'id,message,created_time,attachments{target{id}}',
      limit: 25,
      since,
      graphVersion
    }).catch(() => null);
    const posts = Array.isArray(recent?.data) ? recent.data : [];
    const message = String(queueItem.text || '').trim();
    const scheduledIds = new Set(candidates.map(String));
    const recentPosts = posts
      .filter((post) => {
        const createdAt = Date.parse(post.created_time || '');
        return Number.isFinite(createdAt) && createdAt >= publishAtMs - 30 * 60_000;
      })
      .sort((a, b) => Date.parse(b.created_time || 0) - Date.parse(a.created_time || 0));
    const attachmentMatch = recentPosts.find((post) =>
      Array.isArray(post?.attachments?.data) &&
      post.attachments.data.some((attachment) => scheduledIds.has(String(attachment?.target?.id || '')))
    );
    if (attachmentMatch?.id) {
      return { ok: true, payload: { ...attachmentMatch, post_id: attachmentMatch.id } };
    }
    const messageMatch = message ? recentPosts.find((post) => String(post.message || '').trim() === message) : null;
    if (messageMatch?.id) {
      return { ok: true, payload: { ...messageMatch, post_id: messageMatch.id } };
    }
    return { ok: false, error: 'Facebook has not exposed the scheduled post as a live Page post yet.' };
  }

  _retryScheduledPostResolution(slot, queueItem, errorMessage) {
    const retryCount = (slot.retryCount || 0) + 1;
    const retryMinutes = COMMENT_RETRY_BACKOFF_MINUTES[retryCount - 1] ?? 15;
    const retryAt = new Date(Date.now() + retryMinutes * 60_000).toISOString();
    const detail = `${errorMessage} Checking again in ${retryMinutes} minute${retryMinutes === 1 ? '' : 's'}.`;
    slot.status = 'facebook-scheduled';
    slot.errorMessage = detail;
    slot.retryCount = retryCount;
    slot.nextRetryAt = retryAt;
    slot.lastAttemptAt = new Date().toISOString();
    queueItem.status = 'scheduled';
    queueItem.firstCommentStatus = queueItem.firstComment ? 'waiting-for-post' : 'none';
    queueItem.errorMessage = detail;
    queueItem.retryCount = retryCount;
    queueItem.nextRetryAt = retryAt;
    queueItem.lastAttemptAt = slot.lastAttemptAt;
    return { waiting: true };
  }

  async _processPendingFirstComments() {
    let processed = 0;
    for (const item of this.rendererState.queueItems) {
      if (!this._shouldRetryFirstComment(item)) {
        continue;
      }
      const token = this.pageTokens.get(item.pageId);
      if (!shouldUseLivePublish({ token })) {
        item.firstCommentStatus = 'retrying';
        item.firstCommentLastError = 'No live Page token available. Reconnect Meta before Omelette can add the promo comment.';
        item.nextFirstCommentRetryAt = new Date(Date.now() + 30 * 60_000).toISOString();
        processed += 1;
        continue;
      }
      try {
        const target = item.publishedPostId || item.publishedObjectId;
        const commentResult = await oauthClient.createComment({
          objectId: target,
          accessToken: token,
          message: item.firstComment
        });
        item.publishedCommentId = commentResult.id || item.publishedCommentId || '';
        item.firstCommentStatus = 'published';
        item.firstCommentRetryCount = 0;
        item.nextFirstCommentRetryAt = '';
        item.lastFirstCommentAttemptAt = new Date().toISOString();
        item.firstCommentLastTargets = [target];
        item.firstCommentLastError = '';
      } catch (error) {
        const retryCount = (item.firstCommentRetryCount || 0) + 1;
        const retryMinutes = COMMENT_RETRY_BACKOFF_MINUTES[retryCount - 1] ?? 30;
        item.firstCommentStatus = 'retrying';
        item.firstCommentRetryCount = retryCount;
        item.nextFirstCommentRetryAt = new Date(Date.now() + retryMinutes * 60_000).toISOString();
        item.lastFirstCommentAttemptAt = new Date().toISOString();
        item.firstCommentLastError = error.message || String(error);
        item.errorMessage = `First comment failed. Retrying in ${retryMinutes} minute${retryMinutes === 1 ? '' : 's'}.`;
      }
      processed += 1;
    }
    return processed;
  }

  _shouldRetryFirstComment(item) {
    if (item.status !== 'published') {
      return false;
    }
    if (!item.firstComment || item.publishedCommentId) {
      return false;
    }
    if (item.firstCommentStatus === 'published' || item.firstCommentStatus === 'none') {
      return false;
    }
    if (!item.nextFirstCommentRetryAt) {
      return true;
    }
    return Date.parse(item.nextFirstCommentRetryAt) <= Date.now();
  }

  async _cleanupScheduledDerivative(queueItem, slot) {
    if (queueItem.type !== 'image') {
      return;
    }
    if (!(queueItem.facebookScheduledObjectId || queueItem.facebookScheduledPostId || slot.facebookScheduledObjectId || slot.facebookScheduledPostId)) {
      return;
    }
    const derivativePath = String(queueItem.finalMediaPath || '').trim();
    const originalPath = String(queueItem.mediaPath || '').trim();
    if (!derivativePath || !originalPath || normalizePathForComparison(derivativePath) === normalizePathForComparison(originalPath)) {
      return;
    }
    const managedDir = normalizePathForComparison(FRAME_RENDER_DIR);
    const normalizedDerivative = normalizePathForComparison(derivativePath);
    if (normalizedDerivative !== managedDir && !normalizedDerivative.startsWith(`${managedDir}${path.sep}`)) {
      return;
    }
    await fs.promises.rm(derivativePath, { force: true });
    queueItem.finalMediaPath = originalPath;
  }

  async _renderFrameToSvg(payload = {}, mode = 'preview') {
    await this.ensureReady();
    const inputPath = String(payload.inputPath || '').trim();
    if (!inputPath) {
      throw new Error('Choose an image before generating a frame.');
    }
    await fs.promises.access(inputPath, fs.constants.R_OK);
    await fs.promises.mkdir(FRAME_RENDER_DIR, { recursive: true });

    const settings = sanitizeFrameSettings(payload.settings || {});
    const sourceSize = resolveSourceImageSize(inputPath);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const baseName = safeOutputBaseName(inputPath);
    const executionSeed = mode === 'preview'
      ? (settings.recipeShuffleSeed || `${inputPath}:${settings.pattern_mode}:${settings.selectedPatternNames?.join(',')}:${settings.borderColors?.join(',')}:${settings.backgroundColors?.join(',')}:${settings.patternColors?.join(',')}`)
      : (settings.recipeShuffleSeed || `${inputPath}:${timestamp}:${mode}:${Math.random()}`);
    const recipeColors = resolveRecipeColors(settings, executionSeed);
    const executionPatterns = resolveExecutionPatterns(settings, executionSeed);
    const renderSettings = {
      ...settings,
      backgroundColor: recipeColors.backgroundColor,
      borderColor: recipeColors.borderColor,
      patternColor: recipeColors.patternColor,
      patternColorSecondary: recipeColors.patternGradientColor
    };
    const renderGeometry = buildFrameGeometry(sourceSize, renderSettings);

    const sourceDataUrl = await fileToDataUrl(inputPath);
    const defs = [];
    const body = [];
    const usedPatternLabel = executionPatterns[0] || renderSettings.pattern_mode || 'circles';

    body.push(`<rect width="${DEFAULT_FRAME_OUTPUT.width}" height="${DEFAULT_FRAME_OUTPUT.height}" fill="#FFFFFF" />`);

    if (renderGeometry.backgroundBand > 0) {
      defs.push(buildPatternMarkup(
        usedPatternLabel,
        DEFAULT_FRAME_OUTPUT.width,
        DEFAULT_FRAME_OUTPUT.height,
        renderSettings.patternColor,
        renderSettings.patternDensity,
        renderSettings.patternColorSecondary
      ));
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="${escapeXml(renderSettings.backgroundColor)}" />`);
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="url(#${usedPatternLabel})" />`);
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="#FFFFFF" />`);
    }

    if (renderGeometry.borderThickness > 0) {
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="${escapeXml(renderSettings.borderColor)}" />`);
    }

    const imageClipId = `image-clip-${timestamp}`;
    defs.push(`<clipPath id="${imageClipId}"><rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" rx="4" ry="4" /></clipPath>`);
    body.push(`<rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" fill="#FFFFFF" />`);
    body.push(`<image href="${sourceDataUrl}" x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${imageClipId})" />`);

    const cornerAsset = this.frameMaker.cornerIcons.find((entry) => entry.id === renderSettings.cornerAssetId);
    if (cornerAsset?.path) {
      try {
        const cornerDataUrl = await fileToDataUrl(cornerAsset.path);
        const baseUnit = Math.min(renderGeometry.imageWidth, renderGeometry.imageHeight);
        let iconSize = Math.max(28, baseUnit * (renderSettings.iconScalePercent / 100));
        if (renderSettings.iconPlacement === 'all-out' && renderGeometry.backgroundBand > 0) {
          iconSize = Math.min(iconSize, Math.max(24, renderGeometry.backgroundBand * 1.35));
        }
        const imageRight = renderGeometry.imageX + renderGeometry.imageWidth;
        const imageBottom = renderGeometry.imageY + renderGeometry.imageHeight;
        const outerRight = renderGeometry.outerX + renderGeometry.outerWidth;
        const outerBottom = renderGeometry.outerY + renderGeometry.outerHeight;
        let iconX = renderGeometry.imageX;
        let iconY = renderGeometry.imageY;
        const placement = renderGeometry.backgroundBand === 0 && renderSettings.iconPlacement !== 'all-in'
          ? 'all-in'
          : renderSettings.iconPlacement;

        if (placement === 'half-overlap') {
          iconX = renderSettings.iconCorner.includes('right') ? imageRight - iconSize / 2 : renderGeometry.imageX - iconSize / 2;
          iconY = renderSettings.iconCorner.includes('bottom') ? imageBottom - iconSize / 2 : renderGeometry.imageY - iconSize / 2;
        } else if (placement === 'all-out') {
          iconX = renderSettings.iconCorner.includes('right') ? outerRight - iconSize : renderGeometry.outerX;
          iconY = renderSettings.iconCorner.includes('bottom') ? outerBottom - iconSize : renderGeometry.outerY;
        } else {
          iconX = renderSettings.iconCorner.includes('right') ? imageRight - iconSize : renderGeometry.imageX;
          iconY = renderSettings.iconCorner.includes('bottom') ? imageBottom - iconSize : renderGeometry.imageY;
        }

        body.push(
          `<image href="${cornerDataUrl}" x="${iconX.toFixed(2)}" y="${iconY.toFixed(2)}" width="${iconSize.toFixed(2)}" height="${iconSize.toFixed(2)}" preserveAspectRatio="xMidYMid meet" opacity="${(renderSettings.iconOpacityPercent / 100).toFixed(3)}" />`
        );
      } catch {}
    }

    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${DEFAULT_FRAME_OUTPUT.width}" height="${DEFAULT_FRAME_OUTPUT.height}" viewBox="0 0 ${DEFAULT_FRAME_OUTPUT.width} ${DEFAULT_FRAME_OUTPUT.height}">`,
      defs.length ? `<defs>${defs.join('')}</defs>` : '',
      body.join(''),
      '</svg>'
    ].join('');

    const suffix = mode === 'preview' ? 'preview' : 'saved';
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    const renderedImage = nativeImage.createFromDataURL(svgDataUrl);
    let outputPath = path.join(FRAME_RENDER_DIR, `${baseName}-${suffix}-${timestamp}.png`);
    let outputFormat = 'png';
    if (!renderedImage.isEmpty()) {
      await fs.promises.writeFile(outputPath, renderedImage.toPNG());
    } else {
      outputPath = path.join(FRAME_RENDER_DIR, `${baseName}-${suffix}-${timestamp}.svg`);
      outputFormat = 'svg';
      await fs.promises.writeFile(outputPath, svg, 'utf8');
    }
    return {
      outputPath,
      outputFormat,
      usedPattern: usedPatternLabel,
      saved: mode !== 'preview',
      settings: renderSettings
    };
  }

  async previewFrame(payload) {
    const result = await this._renderFrameToSvg(payload, 'preview');
    await this.setFrameWorkingSettings(payload?.settings || {});
    return result;
  }

  async processFrame(payload) {
    const result = await this._renderFrameToSvg(payload, 'saved');
    await this.setFrameWorkingSettings(payload?.settings || {});
    return result;
  }

  async getFramePatterns() {
    await this.ensureReady();
    return this.frameMaker.patterns.map((pattern) => ({ ...pattern }));
  }

  async getFramePalettes() {
    await this.ensureReady();
    return this.frameMaker.palettes.map((palette) => ({ ...palette, colors: palette.colors.slice() }));
  }

  async getFrameGraphics(type) {
    await this.ensureReady();
    return this.frameMaker.listGraphics(type).map((entry) => ({ ...entry }));
  }

  async getFrameProfiles() {
    await this.ensureReady();
    return this.frameMaker.listProfiles().map((entry) => ({
      ...entry,
      settings: { ...entry.settings }
    }));
  }

  async getFrameConfig() {
    await this.ensureReady();
    return this.frameMaker.snapshot();
  }

  async addFramePalette(name, colors) {
    const palette = this.frameMaker.addPalette(name, colors);
    await this.persistFrameState();
    return palette;
  }

  async lockFramePalette(name) {
    const palette = this.frameMaker.lockPalette(name);
    await this.persistFrameState();
    return palette;
  }

  async addFramePattern(name, description) {
    const pattern = this.frameMaker.addPattern(name, description);
    await this.persistFrameState();
    return pattern;
  }

  async lockFramePattern(name) {
    const pattern = this.frameMaker.lockPattern(name);
    await this.persistFrameState();
    return pattern;
  }

  async setSelectedFramePalette(name) {
    const selected = this.frameMaker.setSelectedPalette(name);
    await this.persistFrameState();
    return selected;
  }

  async setSelectedFramePattern(name) {
    const selected = this.frameMaker.setSelectedPattern(name);
    await this.persistFrameState();
    return selected;
  }

  async importFrameGraphics(type, assets) {
    await this.ensureReady();
    const imported = Array.isArray(assets)
      ? assets.map((entry) => this.frameMaker.importGraphic(type, entry))
      : [];
    await this.persistFrameState();
    return imported;
  }

  async setSelectedFrameGraphic(type, id) {
    await this.ensureReady();
    const selected = this.frameMaker.setSelectedGraphic(type, id);
    await this.persistFrameState();
    return selected;
  }

  async saveFrameProfile(name, settings) {
    await this.ensureReady();
    const profile = this.frameMaker.saveProfile(name, settings);
    await this.persistFrameState();
    return profile;
  }

  async setSelectedFrameProfile(id) {
    await this.ensureReady();
    const profile = this.frameMaker.setSelectedProfile(id);
    await this.persistFrameState();
    return profile;
  }

  async setFrameBuilderMode(mode) {
    await this.ensureReady();
    const builderMode = this.frameMaker.setBuilderMode(mode);
    await this.persistFrameState();
    return builderMode;
  }

  async setFrameWorkingSettings(settings) {
    await this.ensureReady();
    const nextSettings = this.frameMaker.setWorkingSettings(settings);
    await this.persistFrameState();
    return nextSettings;
  }

  async lockFrameProfile(id) {
    await this.ensureReady();
    const profile = this.frameMaker.lockProfile(id);
    await this.persistFrameState();
    return profile;
  }

  async persistFrameState() {
    const snapshot = this.frameMaker.snapshot();
    this.frameMakerState = snapshot;
    await stateStore.saveFrameMakerState(snapshot);
    return snapshot;
  }

  async persistCommentState() {
    const snapshot = { fields: this.commentGenerator.snapshot() };
    this.commentState = snapshot;
    await stateStore.saveCommentState(snapshot);
    return snapshot;
  }

  async _ensureCommentFields() {
    if ((this.commentGenerator.snapshot?.() || []).length === 0) {
      const defaultState = await stateStore.loadCommentState();
      this.commentGenerator.hydrate(defaultState.fields || defaultState);
    }
  }

  async getCommentFields() {
    await this.ensureReady();
    await this._ensureCommentFields();
    return this.commentGenerator.snapshot();
  }

  async addCommentField(name, entries = []) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const field = this.commentGenerator.addBucket(name, { alwaysInclude: true });
    if (Array.isArray(entries)) {
      entries.forEach((entry) => {
        this.commentGenerator.addEntry(field.id, entry);
      });
    }
    await this.persistCommentState();
    return field;
  }

  async addCommentEntry(fieldId, entry) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.addEntry(fieldId, entry);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async updateCommentField(fieldId, updates) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.updateBucket(fieldId, updates);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async removeCommentField(fieldId) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const removed = this.commentGenerator.removeBucket(fieldId);
    if (removed) {
      await this.persistCommentState();
    }
    return removed;
  }

  async updateCommentEntry(fieldId, entryId, updates) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.updateEntry(fieldId, entryId, updates);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async removeCommentEntry(fieldId, entryId) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const removed = this.commentGenerator.removeEntry(fieldId, entryId);
    if (removed) {
      await this.persistCommentState();
    }
    return removed;
  }
}

module.exports = BackendService;
