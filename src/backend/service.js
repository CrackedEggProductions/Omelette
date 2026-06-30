const fs = require('fs');
const os = require('os');
const path = require('path');
const { URL } = require('url');

const OnboardingManager = require('../../modules/onboarding/token-manager');
const oauthClient = require('../../modules/onboarding/oauth-client');
const CommentGenerator = require('../../modules/comment-generator/comment-schema');
const { createReplyManagerService } = require('./reply-manager-service');
const {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  localDateKeyForTimestamp,
  shouldUseLivePublish
} = require('./publish-policy');
const { resolveOmeletteDataDir } = require('../shared/data-paths');
const stateStore = require('./state-store');
const PUBLISH_INTERVAL_MS = 60_000;
const FACEBOOK_MIN_SCHEDULE_LEAD_MS = 20 * 60_000;
const FACEBOOK_SCHEDULE_AHEAD_DAYS = 29;
const FACEBOOK_SCHEDULE_AHEAD_MS = FACEBOOK_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000;
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60];
const COMMENT_RETRY_BACKOFF_MINUTES = [1, 2, 5, 10, 15, 30];
const NO_QUEUED_CONTENT_MESSAGE = 'This slot came due with no queued content.';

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

function normalizeMediaPathList(paths) {
  return Array.from(new Set(
    (Array.isArray(paths) ? paths : [paths])
      .map((entry) => String(entry || '').trim())
      .filter(Boolean)
  ));
}

function getSourceMediaPaths(item = {}) {
  const mediaPaths = normalizeMediaPathList(item.mediaPaths);
  return mediaPaths.length ? mediaPaths : normalizeMediaPathList([item.mediaPath]);
}

function getFinalMediaPaths(item = {}) {
  const finalMediaPaths = normalizeMediaPathList(item.finalMediaPaths);
  if (finalMediaPaths.length) {
    return finalMediaPaths;
  }
  const sourceMediaPaths = getSourceMediaPaths(item);
  if (sourceMediaPaths.length) {
    return sourceMediaPaths;
  }
  return normalizeMediaPathList([item.finalMediaPath || item.mediaPath]);
}

function getPrimarySourceMediaPath(item = {}) {
  return getSourceMediaPaths(item)[0] || '';
}

function getPrimaryFinalMediaPath(item = {}) {
  return getFinalMediaPaths(item)[0] || '';
}

function buildSyntheticFacebookPostId(pageId, objectId) {
  const normalizedPageId = String(pageId || '').trim();
  const normalizedObjectId = String(objectId || '').trim();
  if (!normalizedPageId || !normalizedObjectId || normalizedObjectId.includes('_')) {
    return '';
  }
  return `${normalizedPageId}_${normalizedObjectId}`;
}

function parseTimestampMs(value) {
  const parsed = Date.parse(String(value || '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

function maxTimestampMs(...values) {
  return values.reduce((latest, value) => Math.max(latest, parseTimestampMs(value)), 0);
}

function hasNewerQueueOperationalState(existing = {}, incoming = {}) {
  return maxTimestampMs(
    existing.facebookScheduledAt,
    existing.publishedAt,
    existing.livePostResolvedAt,
    existing.lastAttemptAt
  ) > maxTimestampMs(
    incoming.facebookScheduledAt,
    incoming.publishedAt,
    incoming.livePostResolvedAt,
    incoming.lastAttemptAt
  );
}

function hasNewerStoryState(existing = {}, incoming = {}) {
  return false;
}

function hasNewerFirstCommentState(existing = {}, incoming = {}) {
  if (!existing.firstComment || !incoming.firstComment) {
    return false;
  }
  return maxTimestampMs(existing.lastFirstCommentAttemptAt) >
    maxTimestampMs(incoming.lastFirstCommentAttemptAt);
}

function hasNewerScheduleSlotOperationalState(existing = {}, incoming = {}) {
  return maxTimestampMs(
    existing.facebookScheduledAt,
    existing.livePostResolvedAt,
    existing.lastAttemptAt
  ) > maxTimestampMs(
    incoming.facebookScheduledAt,
    incoming.livePostResolvedAt,
    incoming.lastAttemptAt
  );
}

function mergeQueueItemOperationalState(existing = {}, incoming = {}) {
  let merged = { ...incoming };
  if (hasNewerQueueOperationalState(existing, incoming)) {
    merged = {
      ...merged,
      status: existing.status,
      publishedAt: existing.publishedAt,
      publishedObjectId: existing.publishedObjectId,
      publishedPostId: existing.publishedPostId,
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
  }
  if (hasNewerFirstCommentState(existing, incoming)) {
    merged = {
      ...merged,
      publishedCommentId: existing.publishedCommentId,
      firstCommentStatus: existing.firstCommentStatus,
      firstCommentRetryCount: existing.firstCommentRetryCount,
      nextFirstCommentRetryAt: existing.nextFirstCommentRetryAt,
      lastFirstCommentAttemptAt: existing.lastFirstCommentAttemptAt,
      firstCommentLastTargets: existing.firstCommentLastTargets,
      firstCommentLastError: existing.firstCommentLastError
    };
  }
  if (hasNewerStoryState(existing, incoming)) {
    merged = {
      ...merged,
      storyStatus: existing.storyStatus,
      storyPublishedAt: existing.storyPublishedAt,
      storyPostId: existing.storyPostId,
      storyRetryCount: existing.storyRetryCount,
      nextStoryRetryAt: existing.nextStoryRetryAt,
      lastStoryAttemptAt: existing.lastStoryAttemptAt,
      storyLastError: existing.storyLastError
    };
  }
  return merged;
}

function mergeScheduleSlotOperationalState(existing = {}, incoming = {}) {
  if (!hasNewerScheduleSlotOperationalState(existing, incoming)) {
    return incoming;
  }
  return {
    ...incoming,
    status: existing.status,
    assignedQueueItemId: existing.assignedQueueItemId,
    publishedObjectId: existing.publishedObjectId,
    publishedPostId: existing.publishedPostId,
    publishedCommentId: existing.publishedCommentId,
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
}

function queueItemSupportsStory(item = {}) {
  return false;
}

function defaultStoryStatusForQueueItem(item = {}) {
  return 'none';
}

function normalizeQueueItem(item = {}) {
  const mediaPaths = getSourceMediaPaths(item);
  const finalMediaPaths = getFinalMediaPaths(item);
  const primarySourceMediaPath = mediaPaths[0] || '';
  const primaryFinalMediaPath = finalMediaPaths[0] || '';
  const normalizedType = item.type || 'text';
  const hasMedia = Boolean(primaryFinalMediaPath || primarySourceMediaPath);
  const publishToStory = false;
  return {
    ...item,
    id: item.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    pageId: item.pageId || '',
    categoryId: item.categoryId || '',
    type: hasMedia && normalizedType === 'text'
      ? (isVideoPath(primaryFinalMediaPath) ? 'video' : 'image')
      : normalizedType,
    text: item.text || '',
    mediaPaths,
    mediaPath: primarySourceMediaPath,
    finalMediaPaths,
    finalMediaPath: primaryFinalMediaPath,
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
    publishToStory,
    storyStatus: 'none',
    storyPublishedAt: '',
    storyPostId: '',
    storyRetryCount: 0,
    nextStoryRetryAt: '',
    lastStoryAttemptAt: '',
    storyLastError: '',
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
    'no-content': 3.5,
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

    if (slot.status === 'no-content') {
      return true;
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
  const payloadError = error?.payload?.error || {};
  const message = String(
    payloadError.error_user_msg
    || payloadError.message
    || error?.message
    || error
    || 'Publish failed.'
  ).trim();
  const normalized = message.toLowerCase();
  const retryableByMessage = [
    'fetch failed',
    'network',
    'timeout',
    'temporarily unavailable',
    'temporary',
    'try again',
    'rate limit',
    'request limit',
    'service unavailable',
    'internal error'
  ].some((pattern) => normalized.includes(pattern));
  const retryable = typeof payloadError.is_transient === 'boolean'
    ? payloadError.is_transient
    : retryableByMessage;
  return { message, retryable };
}

class BackendService {
  constructor(options = {}) {
    this.onboarding = new OnboardingManager();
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
    const commentState = await stateStore.loadCommentState();
    this.rendererState = normalizeRendererState(rendererState);
    if (this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
    }
    this.commentGenerator.hydrate(commentState.fields || commentState);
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
      if (!existing) {
        return item;
      }
      if (existing.status === 'scheduled' && item.status !== 'published') {
        return {
          ...item,
          type: existing.type,
          text: existing.text,
          mediaPaths: existing.mediaPaths,
          mediaPath: existing.mediaPath,
          finalMediaPaths: existing.finalMediaPaths,
          finalMediaPath: existing.finalMediaPath,
          status: 'scheduled',
          facebookScheduledObjectId: existing.facebookScheduledObjectId,
          facebookScheduledPostId: existing.facebookScheduledPostId,
          facebookScheduledAt: existing.facebookScheduledAt,
          facebookScheduledPublishTime: existing.facebookScheduledPublishTime,
          livePostResolvedAt: existing.livePostResolvedAt,
          publishToStory: existing.publishToStory,
          storyStatus: existing.storyStatus,
          storyPublishedAt: existing.storyPublishedAt,
          storyPostId: existing.storyPostId,
          storyRetryCount: existing.storyRetryCount,
          nextStoryRetryAt: existing.nextStoryRetryAt,
          lastStoryAttemptAt: existing.lastStoryAttemptAt,
          storyLastError: existing.storyLastError,
          firstCommentStatus: existing.firstCommentStatus || item.firstCommentStatus,
          errorMessage: existing.errorMessage,
          retryCount: existing.retryCount,
          nextRetryAt: existing.nextRetryAt,
          lastAttemptAt: existing.lastAttemptAt
        };
      }
      return mergeQueueItemOperationalState(existing, item);
    });
    for (const item of current.queueItems) {
      const explicitlyDeleted = deletedQueueItemIds.has(item.id) || deletedCategoryIds.has(item.categoryId);
      if (item.status === 'scheduled' && !incomingItemIds.has(item.id) && !explicitlyDeleted) {
        queueItems.push(item);
      }
    }

    const scheduleSlots = incoming.scheduleSlots.map((slot) => {
      const existing = currentSlots.get(slot.id);
      if (!existing) {
        return slot;
      }
      if (existing.status === 'facebook-scheduled' && slot.status !== 'published') {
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
      }
      return mergeScheduleSlotOperationalState(existing, slot);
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

  _repairScheduledSlotAssignments() {
    let changed = false;
    for (const item of this.rendererState.queueItems) {
      if (item.status !== 'scheduled') {
        continue;
      }
      if (!(item.facebookScheduledObjectId || item.facebookScheduledPostId || item.facebookScheduledPublishTime)) {
        continue;
      }
      const scheduledPublishTime = String(item.facebookScheduledPublishTime || '').trim();
      const existing = this.rendererState.scheduleSlots.find((slot) => slot.assignedQueueItemId === item.id);
      const candidate = existing || this.rendererState.scheduleSlots.find((slot) =>
        slot.status !== 'published' &&
        !slot.assignedQueueItemId &&
        slot.pageId === item.pageId &&
        slot.categoryId === item.categoryId &&
        (
          (item.facebookScheduledObjectId && slot.facebookScheduledObjectId === item.facebookScheduledObjectId) ||
          (item.facebookScheduledPostId && slot.facebookScheduledPostId === item.facebookScheduledPostId) ||
          (scheduledPublishTime && String(Math.floor(getSlotPublishTimestamp(slot) / 1000)) === scheduledPublishTime)
        )
      );
      if (!candidate) {
        continue;
      }
      if (candidate.assignedQueueItemId !== item.id) {
        candidate.assignedQueueItemId = item.id;
        changed = true;
      }
      if (candidate.status !== 'facebook-scheduled') {
        candidate.status = 'facebook-scheduled';
        changed = true;
      }
      if ((candidate.facebookScheduledObjectId || '') !== (item.facebookScheduledObjectId || '')) {
        candidate.facebookScheduledObjectId = item.facebookScheduledObjectId || '';
        changed = true;
      }
      if ((candidate.facebookScheduledPostId || '') !== (item.facebookScheduledPostId || '')) {
        candidate.facebookScheduledPostId = item.facebookScheduledPostId || '';
        changed = true;
      }
      if ((candidate.facebookScheduledAt || '') !== (item.facebookScheduledAt || '')) {
        candidate.facebookScheduledAt = item.facebookScheduledAt || '';
        changed = true;
      }
      if ((candidate.facebookScheduledPublishTime || '') !== scheduledPublishTime) {
        candidate.facebookScheduledPublishTime = scheduledPublishTime;
        changed = true;
      }
      if ((candidate.livePostResolvedAt || '') !== (item.livePostResolvedAt || '')) {
        candidate.livePostResolvedAt = item.livePostResolvedAt || '';
        changed = true;
      }
      if ((candidate.errorMessage || '') !== (item.errorMessage || '')) {
        candidate.errorMessage = item.errorMessage || '';
        changed = true;
      }
      if ((candidate.retryCount || 0) !== (item.retryCount || 0)) {
        candidate.retryCount = item.retryCount || 0;
        changed = true;
      }
      if ((candidate.nextRetryAt || '') !== (item.nextRetryAt || '')) {
        candidate.nextRetryAt = item.nextRetryAt || '';
        changed = true;
      }
      if ((candidate.lastAttemptAt || '') !== (item.lastAttemptAt || '')) {
        candidate.lastAttemptAt = item.lastAttemptAt || '';
        changed = true;
      }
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
    if (this._repairScheduledSlotAssignments() || this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
    }
    return this.rendererState;
  }

  async saveState(state) {
    await this.ensureReady();
    const incoming = state && typeof state === 'object' ? state : {};
    this.rendererState = this._mergeRendererStateForSave(this.rendererState, incoming);
    this._repairScheduledSlotAssignments();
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
        await this._processPendingStories();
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
      let storyRetried = 0;
      const eligibleQueueItemIds = new Set(
        this.rendererState.queueItems
          .filter((item) => ['queued', 'retrying'].includes(item.status))
          .map((item) => item.id)
      );

      const dueFacebookSlotIds = this.rendererState.scheduleSlots
        .filter((slot) => this._isFacebookScheduledSlotDue(slot, nowMs))
        .map((slot) => slot.id);
      for (const slotId of dueFacebookSlotIds) {
        const result = await this._resolveFacebookScheduledSlot(slotId);
        if (result.resolved) {
          resolved += 1;
        } else if (result.failed) {
          failed += 1;
        } else {
          waiting += 1;
        }
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
      }

      const slotIdsToSchedule = this.rendererState.scheduleSlots
        .filter((slot) => this._isSlotInFacebookSchedulingWindow(slot, nowMs))
        .sort((a, b) => getSlotPublishTimestamp(a) - getSlotPublishTimestamp(b));
      for (const slot of slotIdsToSchedule) {
        const result = await this._scheduleSlotOnFacebook(slot.id, nowMs, { eligibleQueueItemIds });
        if (result.scheduled) {
          scheduled += 1;
        } else if (result.published) {
          resolved += 1;
        } else if (result.skippedNoContent) {
          skippedNoContent += 1;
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

      storyRetried = await this._processPendingStories();
      if (storyRetried > 0) {
        this.rendererState = await stateStore.saveRendererState(this.rendererState);
      }

      return { ok: true, facebookScheduled: scheduled, published: resolved, failed, waiting, skippedNoContent, commentRetried, storyRetried };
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
    const queueItem = this._resolveQueueItemForSlot(slot);
    if (queueItem && !this._shouldScheduleQueueItemOnFacebook(queueItem)) {
      return publishAtMs <= nowMs;
    }
    if (this._shouldUseLivePublishForPage(slot.pageId)) {
      return publishAtMs <= nowMs + FACEBOOK_SCHEDULE_AHEAD_MS;
    }
    return publishAtMs <= nowMs;
  }

  _shouldUseLivePublishForPage(pageId) {
    return shouldUseLivePublish({ token: this.pageTokens.get(pageId) });
  }

  _shouldScheduleQueueItemOnFacebook(queueItem) {
    if (!queueItem) {
      return true;
    }
    // Facebook is currently leaving scheduled photo posts hidden, so image posts stay local until due.
    return queueItem.type !== 'image';
  }

  _getQueueItemById(queueItemId) {
    return this.rendererState.queueItems.find((item) => item.id === queueItemId) || null;
  }

  _getScheduleSlotById(slotId) {
    return this.rendererState.scheduleSlots.find((slot) => slot.id === slotId) || null;
  }

  _findNextQueuedItem(pageId, categoryId, options = {}) {
    const eligibleQueueItemIds = options.eligibleQueueItemIds instanceof Set
      ? options.eligibleQueueItemIds
      : null;
    return this.rendererState.queueItems
      .filter((item) =>
        ['queued', 'retrying'].includes(item.status) &&
        item.pageId === pageId &&
        item.categoryId === categoryId &&
        (!eligibleQueueItemIds || eligibleQueueItemIds.has(item.id))
      )
      .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()))[0] || null;
  }

  _resolveQueueItemForSlot(slot, options = {}) {
    if (slot.assignedQueueItemId) {
      const assigned = this._getQueueItemById(slot.assignedQueueItemId);
      if (assigned && assigned.status !== 'published') {
        return assigned;
      }
    }
    return this._findNextQueuedItem(slot.pageId, slot.categoryId, options);
  }

  async _scheduleSlotOnFacebook(slotId, nowMs = Date.now(), options = {}) {
    let slot = this._getScheduleSlotById(slotId);
    if (!slot || !this._isSlotInFacebookSchedulingWindow(slot, nowMs)) {
      return { changed: false, waiting: true };
    }
    const publishAtMs = getSlotPublishTimestamp(slot);
    let queueItem = this._resolveQueueItemForSlot(slot, options);
    if (!queueItem) {
      if (publishAtMs <= nowMs) {
        slot.status = 'no-content';
        slot.errorMessage = '';
        slot.retryCount = 0;
        slot.nextRetryAt = '';
        slot.lastAttemptAt = new Date().toISOString();
        slot.assignedQueueItemId = '';
        return { changed: true, skippedNoContent: true };
      }
      return { changed: false, waiting: true };
    }
    slot.assignedQueueItemId = queueItem.id;
    const queueItemId = queueItem.id;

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

    if (!this._shouldScheduleQueueItemOnFacebook(queueItem)) {
      if (publishAtMs > nowMs) {
        return { changed: false, waiting: true };
      }
      try {
        const publishedAt = new Date().toISOString();
        const postResult = await this._publishQueueItemLive(queueItem);
        slot = this._getScheduleSlotById(slotId);
        queueItem = this._getQueueItemById(queueItemId);
        if (!slot || !queueItem) {
          return { changed: false, waiting: true };
        }
        this._applyPublishedResult(queueItem, slot, postResult, publishedAt);
        return { changed: true, published: true };
      } catch (error) {
        const diagnosis = classifyPublishError(error);
        const attemptAt = new Date().toISOString();
        slot = this._getScheduleSlotById(slotId);
        queueItem = this._getQueueItemById(queueItemId);
        if (!slot || !queueItem) {
          return { changed: false, waiting: true };
        }
        const retryCount = (slot.retryCount || 0) + 1;
        const retryMinutes = diagnosis.retryable ? (RETRY_BACKOFF_MINUTES[retryCount - 1] ?? null) : null;
        slot.lastAttemptAt = attemptAt;
        queueItem.lastAttemptAt = attemptAt;
        if (retryMinutes) {
          const retryAt = new Date(Date.now() + retryMinutes * 60_000).toISOString();
          slot.status = 'retrying';
          slot.errorMessage = `${diagnosis.message} Retrying live publish in ${retryMinutes} minute${retryMinutes === 1 ? '' : 's'}.`;
          slot.retryCount = retryCount;
          slot.nextRetryAt = retryAt;
          queueItem.status = 'retrying';
          queueItem.errorMessage = slot.errorMessage;
          queueItem.retryCount = retryCount;
          queueItem.nextRetryAt = retryAt;
          return { changed: true, waiting: true };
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
      slot = this._getScheduleSlotById(slotId);
      queueItem = this._getQueueItemById(queueItemId);
      if (!slot || !queueItem) {
        return { changed: false, waiting: true };
      }
      this._applyFacebookScheduledResult(queueItem, slot, scheduleResult, publishAtMs, attemptAt);
      return { changed: true, scheduled: true };
    } catch (error) {
      const diagnosis = classifyPublishError(error);
      const attemptAt = new Date().toISOString();
      slot = this._getScheduleSlotById(slotId);
      queueItem = this._getQueueItemById(queueItemId);
      if (!slot || !queueItem) {
        return { changed: false, waiting: true };
      }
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
    const pageId = slot.pageId || queueItem.pageId;
    const scheduledObjectId = scheduleResult.id || scheduleResult.objectId || scheduleResult.post_id || '';
    const scheduledPostId = scheduleResult.post_id
      || scheduleResult.postId
      || buildSyntheticFacebookPostId(pageId, scheduledObjectId);
    queueItem.status = 'scheduled';
    queueItem.facebookScheduledObjectId = scheduledObjectId;
    queueItem.facebookScheduledPostId = scheduledPostId;
    queueItem.facebookScheduledAt = attemptAt;
    queueItem.facebookScheduledPublishTime = scheduledPublishTime;
    queueItem.firstCommentStatus = queueItem.firstComment ? 'waiting-for-post' : 'none';
    queueItem.storyStatus = queueItemSupportsStory(queueItem) ? 'waiting-for-post' : 'none';
    queueItem.errorMessage = '';
    queueItem.retryCount = 0;
    queueItem.nextRetryAt = '';
    queueItem.lastAttemptAt = attemptAt;

    slot.assignedQueueItemId = queueItem.id;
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
    if (queueItemSupportsStory(queueItem) && queueItem.storyStatus !== 'published') {
      queueItem.storyStatus = 'pending';
      queueItem.storyRetryCount = 0;
      queueItem.nextStoryRetryAt = '';
      queueItem.storyLastError = '';
    } else if (!queueItemSupportsStory(queueItem)) {
      queueItem.storyStatus = 'none';
    }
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
    const mediaPaths = getFinalMediaPaths(queueItem);
    const mediaPath = mediaPaths[0] || '';
    if (queueItem.type === 'text') {
      return oauthClient.scheduleFeed({ pageId, accessToken: token, message, scheduledPublishTime, graphVersion });
    }
    if (queueItem.type === 'image') {
      if (!mediaPath) {
        throw new Error('Image queue items require a media file.');
      }
      if (mediaPaths.length > 1) {
        const uploadedPhotos = await Promise.all(
          mediaPaths.map((filePath) => oauthClient.uploadPhotoAttachment({ pageId, accessToken: token, filePath, graphVersion }))
        );
        const photoIds = uploadedPhotos
          .map((payload) => String(payload?.id || payload?.post_id || '').trim())
          .filter(Boolean);
        if (photoIds.length !== mediaPaths.length) {
          throw new Error('Facebook did not return attachment IDs for every selected image.');
        }
        return oauthClient.scheduleMultiPhotoFeed({
          pageId,
          accessToken: token,
          message,
          photoIds,
          scheduledPublishTime,
          graphVersion
        });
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
    const mediaPaths = getFinalMediaPaths(queueItem);
    const mediaPath = mediaPaths[0] || '';
    if (!shouldUseLivePublish({ token })) {
      throw new Error('No live Page token available. Run Meta onboarding before Omelette can publish posts.');
    }
    if (queueItem.type === 'image' && mediaPath) {
      if (mediaPaths.length > 1) {
        const uploadedPhotos = await Promise.all(
          mediaPaths.map((filePath) => oauthClient.uploadPhotoAttachment({
            pageId: queueItem.pageId,
            accessToken: token,
            filePath,
            graphVersion
          }))
        );
        const photoIds = uploadedPhotos
          .map((payload) => String(payload?.id || payload?.post_id || '').trim())
          .filter(Boolean);
        if (photoIds.length !== mediaPaths.length) {
          throw new Error('Facebook did not return attachment IDs for every selected image.');
        }
        return oauthClient.publishMultiPhotoFeed({
          pageId: queueItem.pageId,
          accessToken: token,
          message,
          photoIds,
          graphVersion
        });
      }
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
    const mediaPath = getPrimaryFinalMediaPath(queueItem);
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

  async _resolveFacebookScheduledSlot(slotId) {
    let slot = this._getScheduleSlotById(slotId);
    if (!slot || !this._isFacebookScheduledSlotDue(slot)) {
      return { waiting: true };
    }
    let queueItem = this._getQueueItemById(slot.assignedQueueItemId);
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
    slot = this._getScheduleSlotById(slotId);
    queueItem = this._getQueueItemById(slot?.assignedQueueItemId || queueItem.id);
    if (!slot || !queueItem) {
      return { waiting: true };
    }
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
    const candidatePostIds = [...new Set(
      candidates.flatMap((candidate) => {
        const normalized = String(candidate || '').trim();
        const synthetic = buildSyntheticFacebookPostId(pageId, normalized);
        return [normalized, synthetic].filter(Boolean);
      })
    )];
    let hiddenPost = null;
    for (const objectId of candidatePostIds) {
      const payload = await oauthClient.lookupObject({
        objectId,
        accessToken: token,
        fields: 'id,created_time,permalink_url,message,is_hidden',
        graphVersion
      }).catch(() => null);
      if (!payload?.id) {
        continue;
      }
      if (payload.is_hidden === true) {
        hiddenPost = hiddenPost || payload;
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
    if (hiddenPost?.id) {
      return {
        ok: false,
        error: 'Facebook created the scheduled post, but it is still hidden on the Page timeline.'
      };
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

  async _processPendingStories() {
    return 0;
  }

  _shouldRetryStory(item) {
    if (item.status !== 'published' || !queueItemSupportsStory(item)) {
      return false;
    }
    if (!['pending', 'retrying', 'waiting-for-post'].includes(String(item.storyStatus || 'pending'))) {
      return false;
    }
    if (!item.nextStoryRetryAt) {
      return true;
    }
    return Date.parse(item.nextStoryRetryAt) <= Date.now();
  }

  async _publishStoryForQueueItem(item, accessToken) {
    const graphVersion = this.rendererState.settings?.graphVersion || 'v22.0';
    const mediaPath = getPrimaryFinalMediaPath(item);
    if (!mediaPath) {
      throw new Error('Story publishing requires image or video media.');
    }
    if (item.type === 'image') {
      const upload = await oauthClient.uploadPhotoAttachment({
        pageId: item.pageId,
        accessToken,
        filePath: mediaPath,
        graphVersion
      });
      const photoId = String(upload?.id || upload?.post_id || '').trim();
      if (!photoId) {
        throw new Error('Facebook did not return a photo ID for the Story upload.');
      }
      return oauthClient.publishPhotoStory({
        pageId: item.pageId,
        accessToken,
        photoId,
        graphVersion
      });
    }
    if (item.type === 'video') {
      const session = await oauthClient.startVideoStoryUpload({
        pageId: item.pageId,
        accessToken,
        graphVersion
      });
      await oauthClient.uploadReelVideo({
        uploadUrl: session.uploadUrl,
        accessToken,
        filePath: mediaPath
      });
      return oauthClient.finishVideoStoryUpload({
        pageId: item.pageId,
        accessToken,
        videoId: session.videoId,
        graphVersion
      });
    }
    throw new Error('Story publishing is only available for image or video posts.');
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

  async moveCommentField(fieldId, direction) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const moved = this.commentGenerator.moveBucket(fieldId, direction);
    if (moved) {
      await this.persistCommentState();
    }
    return moved;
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
