const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { URL } = require('url');

const OnboardingManager = require('../../modules/onboarding/token-manager');
const oauthClient = require('../../modules/onboarding/oauth-client');
const CommentGenerator = require('../../modules/comment-generator/comment-schema');
const { createHostedCommentClient } = require('./hosted-comment-client');
const { createHostedPostClient } = require('./hosted-post-client');
const {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  localDateKeyForTimestamp,
  shouldUseLivePublish
} = require('./publish-policy');
const stateStore = require('./state-store');
const PUBLISH_INTERVAL_MS = 60_000;
const HOSTED_POST_READ_RECOVERY_LIMIT = 10;
const HOSTED_POST_READ_RECOVERY_BUDGET_MS = 5_000;
const PAGE_TOKEN_REFRESH_INTERVAL_MS = 15 * 60_000;
const PAGE_TOKEN_REFRESH_RETRY_MS = 60_000;
const FACEBOOK_MIN_SCHEDULE_LEAD_MS = 20 * 60_000;
const FACEBOOK_SCHEDULE_AHEAD_DAYS = 29;
const FACEBOOK_SCHEDULE_AHEAD_MS = FACEBOOK_SCHEDULE_AHEAD_DAYS * 24 * 60 * 60_000;
const LIVE_PUBLISH_RETRY_INTERVAL_MS = 5 * 60_000;
const LIVE_PUBLISH_RETRY_WINDOW_MS = 60 * 60_000;
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60];
const COMMENT_RETRY_BACKOFF_MINUTES = [1, 2, 5, 10, 15, 30];
const NO_QUEUED_CONTENT_MESSAGE = 'This slot came due with no queued content.';
const COMMENT_LOOKUP_FIELDS = 'id,message,created_time,from{id,name},parent{id}';
const POST_LOOKUP_FIELDS = 'id,message,created_time,is_hidden,is_published,scheduled_publish_time,permalink_url,attachments{data{target{id}}}';
const HOSTED_COMMENT_SYNCABLE_STATUSES = new Set([
  'pending-registration',
  'waiting-for-publication',
  'reconciling',
  'commenting',
  'retrying',
  'failed-needs-attention',
  'reconnect-required'
]);
const HOSTED_POST_LOCAL_BLOCKING_STATUSES = new Set([
  'pending-upload', 'uploading', 'receiving', 'ready', 'armed', 'waiting',
  'publishing', 'reconciling', 'live', 'commenting', 'retrying', 'reconnect-required', 'failed-needs-attention', 'cancelled', 'superseded'
]);

function isImagePath(filePath) {
  return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(filePath || '');
}

function mediaMimeType(filePath) {
  const extension = path.extname(String(filePath || '')).toLowerCase();
  return ({
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp'
  })[extension] || '';
}

function localScheduleParts(timestamp, timezone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(timestamp))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value])
  );
  return {
    localDate: `${parts.year}-${parts.month}-${parts.day}`,
    localTime: `${parts.hour}:${parts.minute}`
  };
}

function hostedRevisionFingerprint(item = {}) {
  return JSON.stringify({
    pageId: item.pageId || '',
    categoryId: item.categoryId || '',
    assignedSlotId: item.assignedSlotId || '',
    assignedScheduledAt: item.assignedScheduledAt || '',
    type: item.type || 'text',
    text: item.text || '',
    firstComment: item.firstComment || '',
    mediaPaths: getFinalMediaPaths(item)
  });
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

function cloneScheduleLog(entries) {
  return Array.isArray(entries)
    ? entries
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({ ...entry }))
    : [];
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

function hasLiveReceipt(item = {}) {
  return Boolean(item.publishedPostId || item.publishedObjectId || item.status === 'published');
}

function hasRemoteOwnership(item = {}) {
  return hasLiveReceipt(item) || item.recoveryRequired === true || item.publishReconciliationRequired === true ||
    Boolean(item.facebookScheduledObjectId || item.facebookScheduledPostId) || item.status === 'scheduled' ||
    Boolean(item.postJobId && !['none', 'local-draft', 'pending-upload', 'cancelled', 'superseded'].includes(item.hostedPostStatus));
}

function isDefinitePublishRejection(error) {
  const status = Number(error?.statusCode) || 0;
  return error?.safeBeforePublish === true || ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED'].includes(String(error?.code || '')) || (status >= 400 && status < 500 && status !== 408 && status !== 429 &&
    error?.payload?.error && error.payload.error.is_transient !== true);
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

function hasNewerFirstCommentState(existing = {}, incoming = {}) {
  if (!existing.firstComment || !incoming.firstComment) {
    return false;
  }
  return maxTimestampMs(existing.lastFirstCommentAttemptAt, existing.hostedCommentUpdatedAt) >
    maxTimestampMs(incoming.lastFirstCommentAttemptAt, incoming.hostedCommentUpdatedAt);
}

function hasNewerHostedPostState(existing = {}, incoming = {}) {
  return parseTimestampMs(existing.hostedPostUpdatedAt) > parseTimestampMs(incoming.hostedPostUpdatedAt);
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
  if (hasLiveReceipt(existing) || hasRemoteOwnership(existing) || hasNewerQueueOperationalState(existing, incoming)) {
    merged = {
      ...merged,
      status: existing.status,
      publicationObservedAt: existing.publicationObservedAt,
      publicationAttemptId: existing.publicationAttemptId,
      submissionId: existing.submissionId,
      recoveryRequired: existing.recoveryRequired,
      publishedAt: existing.publishedAt,
      publishedObjectId: existing.publishedObjectId,
      publishedPostId: existing.publishedPostId,
      facebookScheduledObjectId: existing.facebookScheduledObjectId,
      facebookScheduledPostId: existing.facebookScheduledPostId,
      facebookScheduledAt: existing.facebookScheduledAt,
      facebookScheduledPublishTime: existing.facebookScheduledPublishTime,
      livePostResolvedAt: existing.livePostResolvedAt,
      assignedSlotId: existing.assignedSlotId,
      assignedScheduledAt: existing.assignedScheduledAt,
      scheduleLog: cloneScheduleLog(existing.scheduleLog),
      errorMessage: existing.errorMessage,
      retryCount: existing.retryCount,
      nextRetryAt: existing.nextRetryAt,
      retryWindowStartedAt: existing.retryWindowStartedAt,
      publishReconciliationRequired: existing.publishReconciliationRequired,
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
      firstCommentLastError: existing.firstCommentLastError,
      commentJobId: existing.commentJobId,
      hostedCommentStatus: existing.hostedCommentStatus,
      hostedCommentRegisteredAt: existing.hostedCommentRegisteredAt,
      hostedCommentUpdatedAt: existing.hostedCommentUpdatedAt,
      hostedCommentLastError: existing.hostedCommentLastError
    };
  }
  if (existing.postJobId || hasNewerHostedPostState(existing, incoming)) {
    merged = {
      ...merged,
      postJobId: existing.postJobId,
      scheduleRevision: existing.scheduleRevision,
      hostedPostStatus: existing.hostedPostStatus,
      hostedPostUploadedMedia: [...(existing.hostedPostUploadedMedia || [])],
      hostedPostWorkflowInstanceId: existing.hostedPostWorkflowInstanceId,
      hostedPostSafeToClose: existing.hostedPostSafeToClose,
      hostedPostArmedAt: existing.hostedPostArmedAt,
      hostedPostUpdatedAt: existing.hostedPostUpdatedAt,
      hostedPostLastError: existing.hostedPostLastError,
      hostedArmAttemptedAt: existing.hostedArmAttemptedAt,
      deliveryCheckedAt: existing.deliveryCheckedAt
    };
  }
  for (const key of ['submissionId', 'publicationAttemptId', 'cancellationUncertain', 'recoveryRequired', 'publicationObservedAt', 'deliveryCheckedAt']) {
    if (Object.hasOwn(existing, key)) merged[key] = existing[key];
  }
  return merged;
}

function mergeScheduleSlotOperationalState(existing = {}, incoming = {}) {
  if (!hasLiveReceipt(existing) && !existing.publishReconciliationRequired && !existing.recoveryRequired && !hasNewerScheduleSlotOperationalState(existing, incoming)) {
    return incoming;
  }
  return {
    ...incoming,
    status: existing.status,
    publicationObservedAt: existing.publicationObservedAt,
    publishedAt: existing.publishedAt,
    recoveryRequired: existing.recoveryRequired,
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
    retryWindowStartedAt: existing.retryWindowStartedAt,
    publishReconciliationRequired: existing.publishReconciliationRequired,
    lastAttemptAt: existing.lastAttemptAt
  };
}

const LEGACY_STORY_FIELDS = [
  'publishToStory',
  'storyStatus',
  'storyPublishedAt',
  'storyPostId',
  'storyRetryCount',
  'nextStoryRetryAt',
  'lastStoryAttemptAt',
  'storyLastError'
];

function stripLegacyStoryState(item = {}) {
  const normalized = { ...item };
  LEGACY_STORY_FIELDS.forEach((field) => delete normalized[field]);
  return normalized;
}

function normalizeQueueItem(item = {}) {
  const baseItem = stripLegacyStoryState(item);
  const id = item.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const mediaPaths = getSourceMediaPaths(item);
  const finalMediaPaths = getFinalMediaPaths(item);
  const primarySourceMediaPath = mediaPaths[0] || '';
  const primaryFinalMediaPath = finalMediaPaths[0] || '';
  const normalizedType = item.type || 'text';
  const hasMedia = Boolean(primaryFinalMediaPath || primarySourceMediaPath);
  return {
    ...baseItem,
    id,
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
    commentJobId: item.firstComment ? item.commentJobId || `comment-${id}` : '',
    hostedCommentStatus: item.firstComment ? item.hostedCommentStatus || 'pending-registration' : 'none',
    hostedCommentRegisteredAt: item.hostedCommentRegisteredAt || '',
    hostedCommentUpdatedAt: item.hostedCommentUpdatedAt || '',
    hostedCommentLastError: item.hostedCommentLastError || '',
    postJobId: item.postJobId || '',
    scheduleRevision: Math.max(0, Number(item.scheduleRevision) || 0),
    hostedPostStatus: item.hostedPostStatus || 'none',
    hostedPostUploadedMedia: Array.isArray(item.hostedPostUploadedMedia)
      ? [...new Set(item.hostedPostUploadedMedia.map(Number).filter(Number.isInteger))]
      : [],
    hostedPostWorkflowInstanceId: item.hostedPostWorkflowInstanceId || '',
    hostedPostSafeToClose: item.hostedPostSafeToClose === true,
    hostedPostArmedAt: item.hostedPostArmedAt || '',
    hostedPostUpdatedAt: item.hostedPostUpdatedAt || '',
    hostedPostLastError: item.hostedPostLastError || '',
    assignedSlotId: item.assignedSlotId || '',
    assignedScheduledAt: item.assignedScheduledAt || '',
    scheduleLog: cloneScheduleLog(item.scheduleLog),
    errorMessage: item.errorMessage || '',
    retryCount: Number(item.retryCount) || 0,
    nextRetryAt: item.nextRetryAt || '',
    retryWindowStartedAt: item.retryWindowStartedAt || '',
    publishReconciliationRequired: item.publishReconciliationRequired === true,
    lastAttemptAt: item.lastAttemptAt || '',
    order: Number.isFinite(item.order) ? item.order : Date.now()
  };
}

function shouldAlignSlotPublishAt(slot = {}) {
  return !['facebook-scheduled', 'published'].includes(String(slot.status || 'scheduled'));
}

function normalizeScheduleSlot(slot = {}) {
  const scheduledAt = slot.scheduledAt || new Date().toISOString();
  const publishAt = shouldAlignSlotPublishAt(slot)
    ? scheduledAt
    : (slot.publishAt || scheduledAt || new Date().toISOString());
  return {
    ...slot,
    id: slot.id || `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    pageId: slot.pageId || '',
    categoryId: slot.categoryId || '',
    scheduledAt,
    publishAt,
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
    retryWindowStartedAt: slot.retryWindowStartedAt || '',
    publishReconciliationRequired: slot.publishReconciliationRequired === true,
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
    hostedPublishingEnabled: config?.hostedPublishingEnabled === true,
    hostedPublishingReady: Boolean(config?.connectionId && config?.connectionSecret),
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
    if (slot.recoveryRequired || slot.publishReconciliationRequired) return true;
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
  const statusCode = Number(error?.statusCode) || 0;
  const graphCode = Number(payloadError.code) || 0;
  const errorCode = String(error?.code || error?.cause?.code || '').toUpperCase();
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
  const retryableByCode = new Set([
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'ETIMEDOUT',
    'OMELETTE_HTTP_TIMEOUT'
  ]).has(errorCode);
  const retryable = payloadError.is_transient === true ||
    graphCode === 2 ||
    statusCode === 429 ||
    statusCode >= 500 ||
    retryableByCode ||
    retryableByMessage;
  return { message, retryable };
}

function classifyConnectionError(error) {
  const payloadError = error?.payload?.error || {};
  const graphCode = Number(payloadError.code) || 0;
  const statusCode = Number(error?.statusCode) || 0;
  const errorCode = String(error?.code || error?.cause?.code || '').toUpperCase();
  const message = String(payloadError.message || error?.message || 'Page validation failed.').trim();
  const normalized = message.toLowerCase();
  const reconnectRequired = graphCode === 190;
  const transientCodes = new Set([
    'EAI_AGAIN',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EPIPE',
    'ETIMEDOUT',
    'ERR_NETWORK',
    'OMELETTE_HTTP_TIMEOUT'
  ]);
  const transientByMessage = [
    'fetch failed',
    'network',
    'socket',
    'temporarily unavailable',
    'temporary failure',
    'timed out',
    'timeout',
    'try again'
  ].some((pattern) => normalized.includes(pattern));
  const transient = !reconnectRequired && (
    payloadError.is_transient === true
    || statusCode === 429
    || statusCode >= 500
    || transientCodes.has(errorCode)
    || transientByMessage
  );

  if (reconnectRequired) {
    return {
      message: 'Meta rejected this token. Reconnect Meta to refresh Page access.',
      reconnectRequired: true,
      transient: false
    };
  }
  if (transient) {
    return {
      message: 'Meta is temporarily unreachable. Omelette will retry automatically.',
      reconnectRequired: false,
      transient: true
    };
  }
  return {
    message,
    reconnectRequired: false,
    transient: false
  };
}

function normalizeEdgeItems(payload) {
  return Array.isArray(payload?.data) ? payload.data : [];
}

function normalizePostId(value) {
  return String(value || '').trim();
}

function normalizeCommentText(value) {
  return String(value || '').trim();
}

function normalizeMetaCommentPayload(payload = {}) {
  return {
    ...payload,
    id: String(payload.id || '').trim(),
    message: normalizeCommentText(payload.message),
    parentId: String(payload?.parent?.id || '').trim(),
    authorId: String(payload?.from?.id || '').trim(),
    createdTime: String(payload.created_time || '').trim()
  };
}

function normalizeMetaPostPayload(payload = {}) {
  payload = payload || {};
  return {
    ...payload,
    id: normalizePostId(payload.id || payload.post_id),
    post_id: normalizePostId(payload.post_id || payload.id),
    message: String(payload.message || '').trim()
  };
}

function matchesExactPageComment(comment, item, publishedAfterMs = 0) {
  const normalized = normalizeMetaCommentPayload(comment);
  if (!normalized.id) {
    return false;
  }
  if (normalized.authorId !== String(item.pageId || '').trim()) {
    return false;
  }
  if (normalized.message !== normalizeCommentText(item.firstComment)) {
    return false;
  }
  if (!publishedAfterMs) {
    return true;
  }
  const createdMs = Date.parse(normalized.createdTime || '');
  return !Number.isFinite(createdMs) || createdMs >= publishedAfterMs;
}

function classifyHostedCommentTransportError(error) {
  const statusCode = Number(error?.statusCode) || 0;
  if (statusCode === 401 || statusCode === 403) {
    return 'reconnect-required';
  }
  if (statusCode === 404) {
    return 'pending-registration';
  }
  if (statusCode === 429 || statusCode >= 500) {
    return 'retrying';
  }
  const code = String(error?.code || '').toUpperCase();
  if ([
    'ABORT_ERR',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'ETIMEDOUT',
    'OMELETTE_HOSTED_COMMENT_TIMEOUT',
    'OMELETTE_HOSTED_TIMEOUT'
  ].includes(code)) {
    return 'retrying';
  }
  return 'failed-needs-attention';
}

function summarizeHostedCommentError(error) {
  return String(error?.message || 'Hosted comment sync failed.').trim();
}

function classifyHostedPostTransportError(error, { remoteOwned = false } = {}) {
  const statusCode = Number(error?.statusCode) || 0;
  if (statusCode === 401 || statusCode === 403) {
    return 'reconnect-required';
  }
  if (statusCode === 404) {
    return remoteOwned ? 'failed-needs-attention' : 'retrying';
  }
  if (statusCode === 429 || statusCode >= 500) {
    return 'retrying';
  }
  if (statusCode >= 400) return 'failed-needs-attention';
  const retryableCodes = [
    'ABORT_ERR',
    'ECONNABORTED',
    'ECONNREFUSED',
    'ECONNRESET',
    'ENETDOWN',
    'ENETUNREACH',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ETIMEDOUT',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
    'OMELETTE_HOSTED_POST_TIMEOUT'
  ];
  // Node fetch wraps network failures in TypeError, with the code on its cause.
  // Bound traversal and do not mistake TLS/configuration errors for transport retries.
  let cause = error;
  for (let depth = 0; cause && depth < 4; depth += 1, cause = cause.cause) {
    const code = String(cause.code || '').toUpperCase();
    if (code) return retryableCodes.includes(code) ? 'retrying' : 'failed-needs-attention';
  }
  if (error?.name === 'TypeError' && error.message === 'fetch failed' && !error.cause) {
    return 'retrying';
  }
  return 'failed-needs-attention';
}

function hasHostedPostRemoteOwnership(item) {
  return Boolean(item.recoveryRequired || item.hostedArmAttemptedAt || item.publishReconciliationRequired ||
    item.hostedPostSafeToClose || item.hostedPostWorkflowInstanceId ||
    String(item.hostedPostLastError || '').startsWith('getRevision (read-only): ') ||
    ['armed', 'waiting', 'publishing', 'reconciling', 'live', 'commenting', 'completed'].includes(item.hostedPostStatus));
}

function isHostedPostReadRecovery(item) {
  const legacyFetchFailure = item.hostedPostLastError === 'getRevision: fetch failed';
  return (item.hostedPostStatus === 'retrying' && (legacyFetchFailure ||
    String(item.hostedPostLastError || '').startsWith('getRevision (read-only): '))) ||
    (item.hostedPostStatus === 'failed-needs-attention' && legacyFetchFailure && hasHostedPostRemoteOwnership(item));
}

function summarizeHostedPostError(error, { remoteOwned = false, stage = '' } = {}) {
  if (remoteOwned && Number(error?.statusCode) === 404) {
    return 'Hosted post revision was not found for this connection. Publication status is unknown and needs review.';
  }
  const detail = String(error?.message || 'Hosted post sync failed.').trim();
  if (detail === 'fetch failed' && classifyHostedPostTransportError(error, { remoteOwned }) !== 'retrying') {
    return `${stage ? `${stage}: ` : ''}${detail} (non-transient error)`;
  }
  return stage ? `${stage}: ${detail}` : detail;
}

function isAmbiguousCommentError(error) {
  const statusCode = Number(error?.statusCode) || 0;
  const graphCode = Number(error?.graphCode) || 0;
  const code = String(error?.code || '').toUpperCase();
  return statusCode === 429 ||
    statusCode >= 500 ||
    graphCode === 2 ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'OMELETTE_HTTP_TIMEOUT';
}

class BackendService {
  constructor(options = {}) {
    this.onboarding = new OnboardingManager();
    this.commentGenerator = new CommentGenerator();
    this.pageTokens = new Map();
    this.cachedPages = [];
    this.nextPageTokenRefreshAt = 0;
    this.pageTokenRefreshIntervalMs = Number(options.pageTokenRefreshIntervalMs) || PAGE_TOKEN_REFRESH_INTERVAL_MS;
    this.hostedCommentClientFactory = options.hostedCommentClientFactory || createHostedCommentClient;
    this.hostedCommentClient = options.hostedCommentClient || null;
    this.hostedCommentTransport = options.hostedCommentTransport || globalThis.fetch;
    this.hostedCommentClientCacheKey = options.hostedCommentClient ? 'injected' : '';
    this.hostedPostClientFactory = options.hostedPostClientFactory || createHostedPostClient;
    this.hostedPostClient = options.hostedPostClient || null;
    this.hostedPostTransport = options.hostedPostTransport || globalThis.fetch;
    this.hostedPostClientCacheKey = options.hostedPostClient ? 'injected' : '';
    this.hostedPostRecoveryOldestFirst = false;
    this.publisherTimer = null;
    this.publisherTaskChain = Promise.resolve();
    this.shuttingDown = false;
    this.shutdownPromise = null;
    this.onStateChanged = typeof options.onStateChanged === 'function' ? options.onStateChanged : null;
    this.lastNotifiedStateRevision = -1;
    this.durableRendererState = null;
    this.ready = this.initialize();
    this.autoStartPublisherLoop = options.startPublisherLoop !== false;
    if (this.autoStartPublisherLoop) {
      this.startPublisherLoop();
    }
  }

  async initialize() {
    const storedRendererState = await stateStore.loadRendererState();
    const commentState = await stateStore.loadCommentState();
    this.rendererState = normalizeRendererState(storedRendererState);
    this.durableRendererState = structuredClone(this.rendererState);
    const normalizedStateChanged = JSON.stringify(storedRendererState) !== JSON.stringify(this.rendererState);
    const explicitAssignmentsRepaired = this._repairExplicitSlotAssignments();
    const slotsDeduplicated = this._dedupeScheduleSlots();
    const slotsPruned = this._pruneNoContentFailureSlots();
    if (normalizedStateChanged || explicitAssignmentsRepaired || slotsDeduplicated || slotsPruned) {
      this.rendererState = await this._saveRendererState(this.rendererState);
    }
    this.commentGenerator.hydrate(commentState.fields || commentState);
    this.commentState = commentState;
    // Show saved schedules before network checks; the publisher loop reconciles remotely.
    const pages = await this.onboarding.getStoredPages().catch(() => null);
    if (pages) {
      this.cachedPages = pages.map((page) => ({ ...page }));
      this.pageTokens.clear();
      for (const page of pages) {
        if (page.id && page.access_token) this.pageTokens.set(page.id, page.access_token);
      }
      await this._syncRendererPages(pages).catch(() => {});
    }
    stateStore.assertStorageHealthy();
    this._notifyStateChanged(this.durableRendererState);
  }

  async ensureReady() {
    await this.ready;
  }

  async reload() {
    this.ready = this.initialize();
    await this.ready;
    await this._runPublisherTask(async () => {
      const pages = await this._refreshPageTokens({ force: true }).catch(() => []);
      await this._syncRendererPages(pages).catch(() => {});
      if (await this._syncHostedCommentJobs().catch(() => 0)) {
        this.rendererState = await this._saveRendererState(this.rendererState);
      }
      await this._syncHostedPostJobs().catch(() => 0);
    });
  }

  startPublisherLoop() {
    if (this.shuttingDown) return;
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

  shutdown() {
    if (!this.shutdownPromise) {
      this.shuttingDown = true;
      this.stopPublisherLoop();
      // Drain accepted work and its durable writes. Never start another publisher pass.
      this.shutdownPromise = Promise.all([this.ready, this.publisherTaskChain]).then(() => stateStore.assertStorageHealthy());
    }
    return this.shutdownPromise;
  }

  async _saveRendererState(renderer) {
    const saved = await stateStore.saveRendererState(renderer);
    this.durableRendererState = structuredClone(saved);
    // Permit/receipt saves must advance the active revision without invalidating item references.
    if (renderer === this.rendererState) this.rendererState.stateRevision = saved.stateRevision;
    this._notifyStateChanged(saved);
    return saved;
  }

  _notifyStateChanged(saved) {
    if (!this.onStateChanged || this.shuttingDown) return;
    const revision = saved.stateRevision;
    if (!Number.isSafeInteger(revision) || revision <= this.lastNotifiedStateRevision) return;
    this.lastNotifiedStateRevision = revision;
    try {
      this.onStateChanged({ stateRevision: revision });
    } catch {
      // A presentation notification must never turn saved delivery into a failed operation.
    }
  }

  _runPublisherTask(task) {
    if (this.shuttingDown) return Promise.reject(new Error('Omelette is closing; no new work was started.'));
    const run = this.publisherTaskChain.catch(() => {}).then(async () => {
      stateStore.assertStorageHealthy();
      this.publisherActive = true;
      try {
        const result = await task();
        stateStore.assertStorageHealthy();
        return result;
      } finally {
        this.publisherActive = false;
      }
    });
    this.publisherTaskChain = run.catch(() => {});
    return run;
  }

  _mergeRendererStateForSave(currentState, incomingState) {
    const current = normalizeRendererState(currentState);
    const incoming = normalizeRendererState(incomingState);
    const tombstones = current.contentTombstones || {};
    incoming.queueItems = incoming.queueItems.filter((item) => !(tombstones.queueItems || []).includes(item.id));
    incoming.scheduleSlots = incoming.scheduleSlots.filter((slot) => !(tombstones.scheduleSlots || []).includes(slot.id));
    incoming.categories = incoming.categories.filter((category) => !(tombstones.categories || []).includes(category.id));
    const deletedQueueItemIds = new Set(Array.isArray(incomingState?.__deleteQueueItemIds) ? incomingState.__deleteQueueItemIds : []);
    const deletedScheduleSlotIds = new Set(Array.isArray(incomingState?.__deleteScheduleSlotIds) ? incomingState.__deleteScheduleSlotIds : []);
    const deletedCategoryIds = new Set(Array.isArray(incomingState?.__deleteCategoryIds) ? incomingState.__deleteCategoryIds : []);
    for (const item of current.queueItems) {
      const deletesSlot = current.scheduleSlots.some((slot) => slot.assignedQueueItemId === item.id && deletedScheduleSlotIds.has(slot.id));
      if (hasRemoteOwnership(item) && !hasLiveReceipt(item) &&
          (deletedQueueItemIds.has(item.id) || deletedCategoryIds.has(item.categoryId) || deletesSlot)) {
        throw new Error('Cancel the remote reservation through the backend before deleting this content.');
      }
    }
    for (const slot of current.scheduleSlots) {
      if (!hasLiveReceipt(slot) && (slot.status === 'facebook-scheduled' || slot.facebookScheduledObjectId || slot.facebookScheduledPostId || slot.recoveryRequired || slot.publishReconciliationRequired) &&
          (deletedScheduleSlotIds.has(slot.id) || deletedCategoryIds.has(slot.categoryId) || deletedQueueItemIds.has(slot.assignedQueueItemId))) {
        throw new Error('Cancel the remote reservation through the backend before deleting this slot.');
      }
    }
    const currentItems = new Map(current.queueItems.map((item) => [item.id, item]));
    const currentSlots = new Map(current.scheduleSlots.map((slot) => [slot.id, slot]));
    const incomingItemIds = new Set(incoming.queueItems.map((item) => item.id));
    const incomingSlotIds = new Set(incoming.scheduleSlots.map((slot) => slot.id));

    const queueItems = incoming.queueItems.map((item) => {
      const existing = currentItems.get(item.id);
      if (!existing) {
        return item;
      }
      // Creation replay identity is backend-owned, even when the renderer omits it.
      item.queueSubmissionFingerprint = existing.queueSubmissionFingerprint;
      if (hasRemoteOwnership(existing)) {
        return {
          ...item,
          ...mergeQueueItemOperationalState(existing, item),
          type: existing.type, text: existing.text, firstComment: existing.firstComment,
          mediaPaths: existing.mediaPaths, mediaPath: existing.mediaPath,
          finalMediaPaths: existing.finalMediaPaths, finalMediaPath: existing.finalMediaPath,
          pageId: existing.pageId, categoryId: existing.categoryId,
          status: existing.status,
          facebookScheduledObjectId: existing.facebookScheduledObjectId,
          facebookScheduledPostId: existing.facebookScheduledPostId,
          facebookScheduledAt: existing.facebookScheduledAt,
          facebookScheduledPublishTime: existing.facebookScheduledPublishTime,
          livePostResolvedAt: existing.livePostResolvedAt,
          firstCommentStatus: existing.firstCommentStatus || item.firstCommentStatus,
          commentJobId: existing.commentJobId || item.commentJobId,
          hostedCommentStatus: existing.hostedCommentStatus || item.hostedCommentStatus,
          hostedCommentRegisteredAt: existing.hostedCommentRegisteredAt,
          hostedCommentUpdatedAt: existing.hostedCommentUpdatedAt,
          hostedCommentLastError: existing.hostedCommentLastError,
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
      if (!incomingItemIds.has(item.id) && (!explicitlyDeleted || hasLiveReceipt(item))) {
        queueItems.push(item);
      }
    }

    const scheduleSlots = incoming.scheduleSlots.map((slot) => {
      const existing = currentSlots.get(slot.id);
      if (!existing) {
        return slot;
      }
      const owner = currentItems.get(existing.assignedQueueItemId);
      if (owner && hasRemoteOwnership(owner)) return { ...existing };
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
      if (!incomingSlotIds.has(slot.id) && (!explicitlyDeleted || hasLiveReceipt(slot))) {
        scheduleSlots.push(slot);
      }
    }

    return normalizeRendererState({
      ...current,
      ...incoming,
      contentTombstones: {
        queueItems: [...new Set([...(tombstones.queueItems || []), ...current.queueItems.filter((item) => !queueItems.some((entry) => entry.id === item.id)).map((item) => item.id)])],
        scheduleSlots: [...new Set([...(tombstones.scheduleSlots || []), ...current.scheduleSlots.filter((slot) => !scheduleSlots.some((entry) => entry.id === slot.id)).map((slot) => slot.id)])],
        categories: [...new Set([...(tombstones.categories || []), ...deletedCategoryIds])]
      },
      recovery: current.recovery || incoming.recovery,
      categories: [
        ...incoming.categories.map((category) => {
          const existing = current.categories.find((entry) => entry.id === category.id);
          return existing && current.queueItems.some((item) => item.categoryId === category.id && hasRemoteOwnership(item)) ? existing : category;
        }),
        ...current.categories.filter((category) => !incoming.categories.some((entry) => entry.id === category.id) &&
          current.queueItems.some((item) => item.categoryId === category.id && hasRemoteOwnership(item)))
      ],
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

  _repairExplicitSlotAssignments() {
    let changed = false;
    const itemsById = new Map(this.rendererState.queueItems.map((item) => [item.id, item]));
    const slotsById = new Map(this.rendererState.scheduleSlots.map((slot) => [slot.id, slot]));

    for (const item of this.rendererState.queueItems) {
      if (!item.assignedSlotId) {
        continue;
      }
      const slot = slotsById.get(item.assignedSlotId);
      if (!slot || slot.pageId !== item.pageId || slot.categoryId !== item.categoryId) {
        continue;
      }
      if (!slot.assignedQueueItemId) {
        slot.assignedQueueItemId = item.id;
        changed = true;
      }
      if (slot.assignedQueueItemId === item.id && item.assignedScheduledAt !== slot.scheduledAt) {
        item.assignedScheduledAt = slot.scheduledAt;
        changed = true;
      }
    }

    for (const slot of this.rendererState.scheduleSlots) {
      if (!slot.assignedQueueItemId) {
        continue;
      }
      const item = itemsById.get(slot.assignedQueueItemId);
      if (!item || slot.pageId !== item.pageId || slot.categoryId !== item.categoryId) {
        continue;
      }
      if (item.assignedSlotId !== slot.id) {
        item.assignedSlotId = slot.id;
        changed = true;
      }
      if (item.assignedScheduledAt !== slot.scheduledAt) {
        item.assignedScheduledAt = slot.scheduledAt;
        changed = true;
      }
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
    stateStore.assertStorageHealthy();
    // Show confirmed data immediately without exposing work-in-progress or replacing write permits.
    if (this.publisherActive) return structuredClone(this.durableRendererState);
    return this._runPublisherTask(async () => {
      const storedRendererState = await stateStore.loadRendererState();
      this.rendererState = normalizeRendererState(storedRendererState);
      this.durableRendererState = structuredClone(this.rendererState);
      const normalizedStateChanged = JSON.stringify(storedRendererState) !== JSON.stringify(this.rendererState);
      const explicitAssignmentsRepaired = this._repairExplicitSlotAssignments();
      const assignmentsRepaired = this._repairScheduledSlotAssignments();
      const slotsDeduplicated = this._dedupeScheduleSlots();
      const slotsPruned = this._pruneNoContentFailureSlots();
      if (normalizedStateChanged || explicitAssignmentsRepaired || assignmentsRepaired || slotsDeduplicated || slotsPruned) {
        this.rendererState = await this._saveRendererState(this.rendererState);
      }
      return structuredClone(this.rendererState);
    });
  }

  async saveState(state) {
    return this._runPublisherTask(() => this._saveStateUnlocked(state));
  }

  async _saveStateUnlocked(state) {
    await this.ensureReady();
    const incoming = state && typeof state === 'object' ? state : {};
    if (incoming.stateRevision !== undefined && Number(incoming.stateRevision) !== Number(this.rendererState.stateRevision || 0)) {
      throw new Error('The schedule changed. Refresh before saving this snapshot.');
    }
    const existingItems = new Map(this.rendererState.queueItems.map((item) => [item.id, item]));
    const existingItemIds = new Set(this.rendererState.queueItems.map((item) => item.id));
    this.rendererState = this._mergeRendererStateForSave(this.rendererState, incoming);
    const config = await this.onboarding.getConfig().catch(() => ({}));
    if (config.hostedPublishingEnabled === true) {
      const now = new Date().toISOString();
      for (const item of this.rendererState.queueItems) {
        const previous = existingItems.get(item.id);
        if (previous?.postJobId && ['cancelled', 'superseded'].includes(previous.hostedPostStatus) &&
            hostedRevisionFingerprint(previous) !== hostedRevisionFingerprint(item)) {
          item.postJobId = previous.postJobId;
          item.scheduleRevision = Math.max(1, Number(previous.scheduleRevision) || 1) + 1;
          item.hostedPostStatus = item.assignedSlotId ? 'pending-upload' : 'local-draft';
          item.hostedPostUploadedMedia = [];
          item.hostedPostWorkflowInstanceId = '';
          item.hostedPostSafeToClose = false;
          item.hostedPostArmedAt = '';
          item.hostedPostUpdatedAt = now;
          item.hostedPostLastError = '';
          continue;
        }
        if (existingItemIds.has(item.id) || item.postJobId || item.type === 'video') continue;
        item.postJobId = `post-${crypto.randomUUID()}`;
        item.scheduleRevision = 1;
        item.hostedPostStatus = item.assignedSlotId ? 'pending-upload' : 'local-draft';
        item.hostedPostUploadedMedia = [];
        item.hostedPostSafeToClose = false;
        item.hostedPostUpdatedAt = now;
        item.hostedPostLastError = '';
      }
    }
    this._repairExplicitSlotAssignments();
    this._repairScheduledSlotAssignments();
    this._dedupeScheduleSlots();
    this._pruneNoContentFailureSlots();
    this.rendererState = await this._saveRendererState(this.rendererState);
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

  async setHostedPublishingEnabled(enabled) {
    await this.ensureReady();
    const current = await this.onboarding.getConfig();
    const nextEnabled = enabled === true;
    if (nextEnabled && (!current?.connectionId || !current?.connectionSecret)) {
      throw new Error('Finish hosted Meta onboarding before enabling cloud publishing.');
    }
    const config = await this.onboarding.persistConfig({ hostedPublishingEnabled: nextEnabled });
    if (!nextEnabled) {
      this.hostedPostClient = null;
      this.hostedPostClientCacheKey = '';
    }
    return sanitizeOnboardingConfigForRenderer(config);
  }

  async getOnboardingDiagnostics() {
    await this.ensureReady();
    return this.onboarding.getDiagnostics();
  }

  async startOnboardingWizard(payload) {
    await this.ensureReady();
    const result = await this.onboarding.startWizard(payload);
    const statusSnapshot = await this.testAllConnections({ pages: result.pages });
    return {
      ...result,
      pages: statusSnapshot.pages,
      statuses: statusSnapshot.results
    };
  }

  async fetchPageList() {
    await this.ensureReady();
    const pages = await this._refreshPageTokens({ force: true });
    return sanitizePagesForRenderer(pages);
  }

  async saveOnboardingPageSelection(payload) {
    await this.ensureReady();
    const result = await this.onboarding.selectPages(payload);
    const statusSnapshot = await this.testAllConnections({ pages: result.pages });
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
    const currentPages = (this.rendererState.settings.pages || []).map((page) => ({ id: page.id, name: page.name }));
    const currentDefaultPageId = this.rendererState.settings.defaultPageId || '';
    const nextDefaultPageId = !sanitized.length
      ? ''
      : sanitized.some((page) => page.id === currentDefaultPageId)
        ? currentDefaultPageId
        : sanitized[0].id;
    const changed = JSON.stringify(currentPages) !== JSON.stringify(sanitized) || currentDefaultPageId !== nextDefaultPageId;
    if (changed) {
      this.rendererState.settings.pages = sanitized;
      this.rendererState.settings.defaultPageId = nextDefaultPageId;
      this.rendererState = await this._saveRendererState(this.rendererState);
    }
    return sanitized;
  }

  async testAllConnections(options = {}) {
    await this.ensureReady();
    const pages = Array.isArray(options.pages)
      ? options.pages.map((page) => ({ ...page }))
      : await this._refreshPageTokens({ force: true });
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

  async _refreshPageTokens(options = {}) {
    const now = Date.now();
    if (!options.force && now < this.nextPageTokenRefreshAt) {
      return this.cachedPages.map((page) => ({ ...page }));
    }
    let pages;
    try {
      pages = await this.onboarding.fetchPageList();
    } catch {
      this.nextPageTokenRefreshAt = now + PAGE_TOKEN_REFRESH_RETRY_MS;
      return this.cachedPages.map((page) => ({ ...page }));
    }
    this.cachedPages = pages.map((page) => ({ ...page }));
    this.nextPageTokenRefreshAt = now + this.pageTokenRefreshIntervalMs;
    this.pageTokens.clear();
    pages.forEach((page) => {
      if (page.id && page.access_token) {
        this.pageTokens.set(page.id, page.access_token);
      }
    });
    return this.cachedPages.map((page) => ({ ...page }));
  }

  async _getHostedPostClient() {
    if (this.hostedPostClientCacheKey === 'injected') return this.hostedPostClient;
    const config = await this.onboarding.getConfig();
    const connectionId = String(config?.connectionId || '').trim();
    const cacheKey = `${connectionId}::${typeof this.hostedPostTransport}`;
    if (this.hostedPostClient && this.hostedPostClientCacheKey === cacheKey) return this.hostedPostClient;
    const client = this.hostedPostClientFactory(config, { fetchImpl: this.hostedPostTransport });
    if (!client?.configured) return null;
    this.hostedPostClient = client;
    this.hostedPostClientCacheKey = cacheKey;
    return client;
  }

  _buildHostedPostPayload(item, slot) {
    const category = this.rendererState.categories.find((entry) => entry.id === item.categoryId) || {};
    const scheduledAtUtc = slot?.scheduledAt || slot?.publishAt || item.assignedScheduledAt;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const local = localScheduleParts(scheduledAtUtc, timezone);
    const mediaPaths = getFinalMediaPaths(item);
    const contentType = mediaPaths.length > 1 ? 'multi-image' : item.type;
    const scheduledTime = String(category?.schedule?.time || local.localTime);
    return {
      postJobId: item.postJobId,
      scheduleRevision: item.scheduleRevision,
      queueItemId: item.id,
      slotId: slot.id,
      scheduleLaneId: `${item.pageId}:${item.categoryId}:${scheduledTime}`,
      pageId: item.pageId,
      categoryId: item.categoryId,
      contentType,
      mediaCount: mediaPaths.length,
      scheduledAtUtc,
      timezone,
      localDate: local.localDate,
      localTime: scheduledTime,
      recurrenceWeekdays: Array.isArray(category?.schedule?.weekdays) ? category.schedule.weekdays : [],
      caption: item.text || '',
      firstComment: item.firstComment || ''
    };
  }

  _applyHostedPostState(item, payload = {}) {
    const job = payload?.job && typeof payload.job === 'object' ? payload.job : payload;
    if (!job || typeof job !== 'object') return false;
    const previous = JSON.stringify(item);
    item.hostedPostStatus = String(job.status || item.hostedPostStatus || '');
    item.hostedPostSafeToClose = job.safeToClose === true;
    item.hostedPostWorkflowInstanceId = String(job.workflowInstanceId || item.hostedPostWorkflowInstanceId || '');
    item.hostedPostUpdatedAt = String(job.updatedAt || new Date().toISOString());
    item.hostedPostLastError = String(job.lastError || '');
    if (item.hostedPostStatus === 'armed' && !item.hostedPostArmedAt) item.hostedPostArmedAt = item.hostedPostUpdatedAt;
    if (job.scheduledAtUtc && job.scheduledAtUtc !== item.assignedScheduledAt) {
      item.assignedScheduledAt = job.scheduledAtUtc;
      const slot = this.rendererState.scheduleSlots.find((entry) => entry.id === item.assignedSlotId);
      if (slot) {
        slot.scheduledAt = job.scheduledAtUtc;
        slot.publishAt = job.scheduledAtUtc;
      }
    }
    item.deliveryCheckedAt = new Date().toISOString();
    if (job.metaCommentId) {
      item.publishedCommentId = String(job.metaCommentId);
      item.firstCommentStatus = 'published';
    }
    item.publishReconciliationRequired = job.publishWriteAmbiguous === true && !job.metaPostId;
    if (job.metaPostId || hasLiveReceipt(item)) {
      item.status = 'published';
      item.publishedAt = String(job.publishedAt || item.publishedAt || '');
      item.publicationObservedAt = item.publicationObservedAt || item.deliveryCheckedAt;
      item.recoveryRequired = false;
      item.publishedPostId = String(job.metaPostId || item.publishedPostId || '');
      item.publishedCommentId = String(job.metaCommentId || item.publishedCommentId || '');
      const slot = this.rendererState.scheduleSlots.find((entry) => entry.id === item.assignedSlotId);
      if (slot) {
        slot.status = 'published';
        slot.publishedAt = item.publishedAt;
        slot.publicationObservedAt = item.publicationObservedAt;
        slot.recoveryRequired = false;
        slot.publishReconciliationRequired = false;
        slot.publishedPostId = item.publishedPostId;
        slot.publishedCommentId = item.publishedCommentId;
      }
    }
    return JSON.stringify(item) !== previous;
  }

  async _syncHostedPostJobs() {
    const client = await this._getHostedPostClient().catch(() => null);
    if (!client) return 0;
    const config = await this.onboarding.getConfig().catch(() => ({}));
    const newHandoffsEnabled = this.hostedPostClientCacheKey === 'injected' || config.hostedPublishingEnabled === true;
    let processed = 0;
    let recoveryStopped = false;
    const recoveryStartedAt = Date.now();
    let recoveryBatchStartedAt = null;
    const slotsById = new Map(this.rendererState.scheduleSlots.map((slot) => [slot.id, slot]));
    // Older releases made failed status reads terminal. Revisit only this known
    // transport failure, using GET only and without a backlog burst. Most work
    // goes to recent due posts; reserve two places for the oldest failures.
    const eligibleRecovery = this.rendererState.queueItems
      .filter((item) => isHostedPostReadRecovery(item) && item.postJobId && item.scheduleRevision >= 1 &&
        slotsById.has(item.assignedSlotId) && item.type !== 'video' &&
        recoveryStartedAt - (Date.parse(item.hostedPostUpdatedAt) || 0) >= PUBLISH_INTERVAL_MS)
      .sort((left, right) => (Date.parse(left.hostedPostUpdatedAt) || 0) - (Date.parse(right.hostedPostUpdatedAt) || 0));
    const oldestRecovery = eligibleRecovery.slice(0, 2);
    const recoveryTime = (item) => Date.parse(slotsById.get(item.assignedSlotId)?.scheduledAt || item.assignedScheduledAt) || 0;
    const recentRecovery = eligibleRecovery.slice(2).sort((left, right) => {
      const leftTime = recoveryTime(left);
      const rightTime = recoveryTime(right);
      const leftFuture = leftTime > recoveryStartedAt;
      const rightFuture = rightTime > recoveryStartedAt;
      if (leftFuture !== rightFuture) return leftFuture ? 1 : -1;
      return leftFuture ? leftTime - rightTime : rightTime - leftTime;
    }).slice(0, HOSTED_POST_READ_RECOVERY_LIMIT - oldestRecovery.length);
    const recoveryItems = this.hostedPostRecoveryOldestFirst
      ? [...oldestRecovery, ...recentRecovery] : [...recentRecovery, ...oldestRecovery];
    const recoveryIds = new Set(recoveryItems.map((item) => item.id));
    // Execute the priority order, rather than only filtering the original queue.
    const syncItems = [...recoveryItems, ...this.rendererState.queueItems.filter((item) => !recoveryIds.has(item.id))];
    for (const item of syncItems) {
      const recoveringRead = isHostedPostReadRecovery(item);
      if (recoveringRead && (recoveryStopped || !recoveryIds.has(item.id) ||
          (recoveryBatchStartedAt !== null && Date.now() - recoveryBatchStartedAt >= HOSTED_POST_READ_RECOVERY_BUDGET_MS))) continue;
      if (!item.postJobId || item.scheduleRevision < 1 || !item.assignedSlotId ||
          ['none', 'local-draft', 'unsupported-media', 'cancelled', 'superseded'].includes(item.hostedPostStatus) ||
          (item.hostedPostStatus === 'failed-needs-attention' && !recoveringRead)) continue;
      const slot = this.rendererState.scheduleSlots.find((entry) => entry.id === item.assignedSlotId);
      if (!slot) continue;
      if (item.hostedPostStatus === 'completed' && item.status === 'published' && item.publishedPostId &&
          slot.status === 'published' && slot.publishedPostId === item.publishedPostId &&
          !item.recoveryRequired && !item.publishReconciliationRequired && !item.cancellationUncertain &&
          !slot.recoveryRequired && !slot.publishReconciliationRequired && !slot.cancellationUncertain &&
          !item.hostedPostLastError && (!item.firstComment || item.publishedCommentId)) continue;
      if (item.recoveryRequired && ['local-draft', 'pending-upload'].includes(item.hostedPostStatus)) continue;
      if (item.type === 'video') {
        item.hostedPostStatus = 'unsupported-media';
        item.hostedPostSafeToClose = false;
        item.hostedPostUpdatedAt = new Date().toISOString();
        processed += 1;
        continue;
      }
      const remoteOwned = recoveringRead || hasHostedPostRemoteOwnership(item);
      let stage = remoteOwned ? 'getRevision' : 'putRevision';
      try {
        if (remoteOwned) {
          if (recoveringRead && recoveryBatchStartedAt === null) {
            recoveryBatchStartedAt = Date.now();
            // Alternate the first lane only when a recovery read really starts.
            // Even a single slow request must not starve either lane next time.
            this.hostedPostRecoveryOldestFirst = !this.hostedPostRecoveryOldestFirst;
          }
          stage = 'getRevision';
          const payload = await client.getRevision(item.postJobId, item.scheduleRevision);
          if (this._applyHostedPostState(item, payload)) {
            processed += 1;
            this.rendererState = await this._saveRendererState(this.rendererState);
          }
          continue;
        }
        if (!newHandoffsEnabled) continue;

        item.hostedPostStatus = 'uploading';
        item.hostedPostSafeToClose = false;
        item.hostedPostUpdatedAt = new Date().toISOString();
        item.hostedPostLastError = '';
        this.rendererState = await this._saveRendererState(this.rendererState);
        const revisionPayload = this._buildHostedPostPayload(item, slot);
        stage = 'putRevision';
        stateStore.assertStorageHealthy();
        this._applyHostedPostState(item, await client.putRevision(item.postJobId, item.scheduleRevision, revisionPayload));

        const uploaded = new Set(item.hostedPostUploadedMedia || []);
        const mediaPaths = getFinalMediaPaths(item);
        for (let mediaIndex = 0; mediaIndex < mediaPaths.length; mediaIndex += 1) {
          if (uploaded.has(mediaIndex)) continue;
          const mediaPath = mediaPaths[mediaIndex];
          const mimeType = mediaMimeType(mediaPath);
          if (!mimeType) throw new Error(`Unsupported hosted image type: ${path.extname(mediaPath) || '(none)'}.`);
          const bytes = new Uint8Array(await fs.promises.readFile(mediaPath));
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          stage = `putMedia[${mediaIndex}]`;
          stateStore.assertStorageHealthy();
          await client.putMedia(item.postJobId, item.scheduleRevision, mediaIndex, {
            bytes, mimeType, byteSize: bytes.byteLength, sha256
          });
          uploaded.add(mediaIndex);
          item.hostedPostUploadedMedia = [...uploaded].sort((left, right) => left - right);
          item.hostedPostUpdatedAt = new Date().toISOString();
          this.rendererState = await this._saveRendererState(this.rendererState);
        }
        stage = 'arm';
        item.hostedArmAttemptedAt = new Date().toISOString();
        this.rendererState = await this._saveRendererState(this.rendererState);
        stateStore.assertStorageHealthy();
        this._applyHostedPostState(item, await client.arm(item.postJobId, item.scheduleRevision));
        processed += 1;
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        const remoteOwnedAtFailure = stage === 'getRevision' || stage === 'arm';
        item.hostedPostStatus = classifyHostedPostTransportError(error, { remoteOwned: remoteOwnedAtFailure });
        if (recoveringRead && item.hostedPostStatus === 'retrying') recoveryStopped = true;
        item.hostedPostSafeToClose = false;
        item.hostedPostUpdatedAt = new Date().toISOString();
        // Keep automatic GET provenance through later auth/transport failures,
        // even if an older record lacks workflow/arm markers. Manual pre-upload
        // refresh uses its existing stage and can still retry its initial handoff.
        const errorStage = stage === 'getRevision' ? 'getRevision (read-only)' : stage;
        item.hostedPostLastError = summarizeHostedPostError(error, { remoteOwned: remoteOwnedAtFailure, stage: errorStage }).slice(0, 500);
        processed += 1;
      }
      this.rendererState = await this._saveRendererState(this.rendererState);
    }
    return processed;
  }

  async _cancelReservation(item) {
    if (hasLiveReceipt(item)) throw new Error('This post is already published and cannot return to the queue.');
    if (item.recoveryRequired || item.publishReconciliationRequired) {
      throw new Error('Publication is uncertain or restored; reconcile it before changing this post.');
    }
    if (item.postJobId && !['cancelled', 'superseded'].includes(item.hostedPostStatus)) {
      if (!['local-draft', 'pending-upload'].includes(item.hostedPostStatus) || item.hostedArmAttemptedAt) {
        const client = await this._getHostedPostClient();
        if (!client) throw new Error('Hosted post delivery is not configured.');
        try {
          stateStore.assertStorageHealthy();
          this._applyHostedPostState(item, await client.cancel(item.postJobId, item.scheduleRevision));
        } catch (error) {
          if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
          item.cancellationUncertain = true;
          item.errorMessage = 'Remote cancellation was not confirmed. The reservation is retained.';
          await this._saveRendererState(this.rendererState);
          throw error;
        }
        if (hasLiveReceipt(item) || item.hostedPostStatus !== 'cancelled') {
          await this._saveRendererState(this.rendererState);
          throw new Error('Remote cancellation was not confirmed; the reservation is retained.');
        }
      }
      item.hostedPostStatus = 'cancelled';
      item.hostedPostSafeToClose = false;
      item.hostedArmAttemptedAt = '';
      item.hostedPostUpdatedAt = new Date().toISOString();
    } else if (item.facebookScheduledObjectId || item.facebookScheduledPostId || item.status === 'scheduled') {
      if (item.hostedCommentRegisteredAt && !['completed', 'cancelled'].includes(item.hostedCommentStatus)) {
        throw new Error('This reservation has a pending remote first comment. Reconcile that job before changing the reservation.');
      }
      const objectId = item.facebookScheduledPostId || item.facebookScheduledObjectId;
      const token = this.pageTokens.get(item.pageId);
      if (!objectId || !token) throw new Error('Cannot verify Facebook cancellation without its post ID and Page connection.');
      try {
        stateStore.assertStorageHealthy();
        await oauthClient.cancelScheduledPost({ beforeDispatch: stateStore.assertStorageHealthy, objectId, accessToken: token, graphVersion: oauthClient.FB_API_VERSION });
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        item.cancellationUncertain = true;
        item.errorMessage = 'Facebook cancellation was not confirmed. The reservation is retained.';
        await this._saveRendererState(this.rendererState);
        throw error;
      }
    }
    item.cancellationUncertain = false;
    item.status = 'queued';
    for (const target of [item, ...this.rendererState.scheduleSlots.filter((slot) => slot.assignedQueueItemId === item.id)]) {
      target.facebookScheduledObjectId = '';
      target.facebookScheduledPostId = '';
      target.facebookScheduledAt = '';
      target.facebookScheduledPublishTime = '';
      target.nextRetryAt = '';
      target.errorMessage = '';
      if (target !== item) target.status = 'scheduled';
    }
    this.rendererState = await this._saveRendererState(this.rendererState);
  }

  async cancelHostedPost(queueItemId) {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      const item = this._getQueueItemById(queueItemId);
      if (!item?.postJobId) throw new Error('Cloud post revision was not found.');
      await this._cancelReservation(item);
      return { status: item.hostedPostStatus };
    });
  }

  async _createQueueItemUnlocked(payload) {
    const { id, updates, position = 'bottom' } = payload;
    if (typeof id !== 'string' || !id.trim() || !updates || typeof updates !== 'object' ||
        updates.id !== id || !['top', 'bottom'].includes(position)) {
      throw new Error('Invalid queue item submission.');
    }
    for (const field of ['pageId', 'categoryId', 'text', 'firstComment', 'assignedSlotId', 'assignedScheduledAt']) {
      if (updates[field] !== undefined && typeof updates[field] !== 'string') throw new Error('Invalid queue item content.');
    }
    if (!['text', 'image', 'video'].includes(updates.type || 'text')) throw new Error('Invalid queue item type.');
    const content = {
      pageId: updates.pageId || '', categoryId: updates.categoryId || '', type: updates.type || 'text',
      text: updates.text || '', firstComment: updates.firstComment || '',
      mediaPaths: getSourceMediaPaths(updates), finalMediaPaths: getFinalMediaPaths(updates),
      assignedSlotId: updates.assignedSlotId || '', assignedScheduledAt: updates.assignedScheduledAt || ''
    };
    // Bind the original request, not mutable delivery status, ordering or timestamps.
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ ...content, position })).digest('hex');
    const existing = this.rendererState.queueItems.find((item) => item.id === id);
    if (existing) {
      if (existing.queueSubmissionFingerprint !== fingerprint) throw new Error('This submission ID already belongs to different content.');
      return structuredClone(this.rendererState);
    }
    const tombstones = this.rendererState.contentTombstones || {};
    if ((tombstones.queueItems || []).includes(id)) throw new Error('This submission was removed and cannot be recreated.');
    const page = this.rendererState.settings.pages.find((entry) => entry.id === content.pageId);
    const category = this.rendererState.categories.find((entry) => entry.id === content.categoryId);
    if (!page || page.isEnabled === false || !category || category.pageId !== page.id ||
        (tombstones.categories || []).includes(category.id)) {
      throw new Error('The selected Page or category is no longer available.');
    }
    if (!content.text.trim() && !content.mediaPaths.length && !content.finalMediaPaths.length) throw new Error('Add text or media before saving.');
    let slot = null;
    if (content.assignedSlotId) {
      slot = this.rendererState.scheduleSlots.find((entry) => entry.id === content.assignedSlotId);
      if (!slot || (tombstones.scheduleSlots || []).includes(slot.id) || slot.pageId !== page.id || slot.categoryId !== category.id ||
          !Number.isFinite(Date.parse(content.assignedScheduledAt)) ||
          Date.parse(slot.scheduledAt) !== Date.parse(content.assignedScheduledAt) || Date.parse(slot.scheduledAt) <= Date.now()) {
        throw new Error('The selected schedule slot changed or is no longer available.');
      }
      if (slot.assignedQueueItemId || this.rendererState.queueItems.some((item) => item.assignedSlotId === slot.id) ||
          !['scheduled', 'no-content'].includes(slot.status) || hasLiveReceipt(slot) || slot.recoveryRequired ||
          slot.publishReconciliationRequired || slot.cancellationUncertain || slot.facebookScheduledObjectId ||
          slot.facebookScheduledPostId || slot.postJobId) {
        throw new Error('The selected schedule slot is occupied or requires reconciliation.');
      }
    } else if (content.assignedScheduledAt) {
      throw new Error('A scheduled time requires a selected schedule slot.');
    }
    const state = structuredClone(this.rendererState);
    const item = normalizeQueueItem({ ...content, id, queueSubmissionFingerprint: fingerprint });
    const queued = state.queueItems.filter((entry) => entry.status === 'queued')
      .sort((a, b) => (a.order - b.order) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
    if (position === 'top') queued.forEach((entry, index) => { entry.order = index + 2; });
    item.order = position === 'top' ? 1 : queued.length + 1;
    if (slot) {
      const target = state.scheduleSlots.find((entry) => entry.id === slot.id);
      target.assignedQueueItemId = id;
      target.status = 'scheduled';
      target.errorMessage = '';
      item.scheduleLog = [{ action: 'assigned', slotId: slot.id, scheduledAt: slot.scheduledAt, recordedAt: item.createdAt }];
    }
    const config = await this.onboarding.getConfig();
    if (config.hostedPublishingEnabled === true && item.type !== 'video') {
      item.postJobId = `post-${crypto.randomUUID()}`;
      item.scheduleRevision = 1;
      item.hostedPostStatus = slot ? 'pending-upload' : 'local-draft';
      item.hostedPostUpdatedAt = item.createdAt;
    }
    state.queueItems.push(item);
    // Publish the in-memory result only after the single local durable write succeeds.
    this.rendererState = await this._saveRendererState(state);
    return structuredClone(this.rendererState);
  }

  async mutateScheduledContent(payload = {}) {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      const { action, id, expectedRevision } = payload;
      if (action === 'create-item') return this._createQueueItemUnlocked(payload);
      if (!['delete-item', 'delete-slot', 'delete-category', 'update-item', 'update-category', 'reschedule'].includes(action) || typeof id !== 'string') {
        throw new Error('Invalid scheduled content mutation.');
      }
      if (expectedRevision !== undefined && Number(expectedRevision) !== Number(this.rendererState.stateRevision || 0)) {
        throw new Error('The schedule changed. Refresh before applying this edit.');
      }
      if (action === 'update-category' && (!Array.isArray(payload.scheduleSlots) || !payload.updates || typeof payload.updates !== 'object')) throw new Error('Category and replacement schedule are required.');
      const categoryAction = action.endsWith('category');
      const slotAction = action === 'delete-slot' || action === 'reschedule';
      const slot = slotAction ? this._getScheduleSlotById(id) : null;
      const items = this.rendererState.queueItems.filter((item) => categoryAction ? item.categoryId === id :
        slotAction ? item.id === slot?.assignedQueueItemId || item.assignedSlotId === id : item.id === id);
      if ((slotAction && !slot) || (!slotAction && !categoryAction && !items.length)) throw new Error('Scheduled content was not found.');
      if (slot && hasLiveReceipt(slot)) throw new Error('Published history cannot be rescheduled or replaced.');
      if (slot && (slot.recoveryRequired || slot.publishReconciliationRequired ||
          (!items.length && (slot.status === 'facebook-scheduled' || slot.facebookScheduledObjectId || slot.facebookScheduledPostId)))) {
        throw new Error('The existing reservation needs reconciliation before changing this slot.');
      }
      if (categoryAction && this.rendererState.scheduleSlots.some((entry) => entry.categoryId === id && !hasLiveReceipt(entry) &&
          (entry.recoveryRequired || entry.publishReconciliationRequired ||
            ((entry.status === 'facebook-scheduled' || entry.facebookScheduledObjectId || entry.facebookScheduledPostId) && !items.some((item) => item.id === entry.assignedQueueItemId))))) {
        throw new Error('An existing category reservation needs reconciliation before changing the category.');
      }
      if (action === 'reschedule' && !Number.isFinite(Date.parse(payload.scheduledAt))) throw new Error('Choose a valid scheduled time.');
      const editableFields = ['text', 'firstComment', 'type', 'mediaPaths', 'mediaPath', 'finalMediaPaths', 'finalMediaPath', 'pageId', 'categoryId', 'order'];
      for (const item of items) {
        if (hasLiveReceipt(item)) {
          if (!categoryAction) throw new Error('Published history cannot be returned to the queue or replaced.');
          continue;
        }
        if (hasRemoteOwnership(item) || item.postJobId) await this._cancelReservation(item);
      }
      const state = structuredClone(this.rendererState);
      const activeIds = new Set(items.filter((item) => !hasLiveReceipt(item)).map((item) => item.id));
      if (action === 'delete-item' || action === 'delete-category') {
        state.queueItems = state.queueItems.filter((item) => !activeIds.has(item.id));
        state.scheduleSlots = state.scheduleSlots.filter((entry) => hasLiveReceipt(entry) ||
          !(activeIds.has(entry.assignedQueueItemId) || (categoryAction && entry.categoryId === id)));
      }
      if (action === 'delete-slot') state.scheduleSlots = state.scheduleSlots.filter((entry) => entry.id !== id);
      if (action === 'delete-category') state.categories = state.categories.filter((entry) => entry.id !== id || state.queueItems.some((item) => item.categoryId === id));
      if (action === 'update-item') {
        const item = state.queueItems.find((entry) => entry.id === id);
        const previousComment = item.firstComment;
        for (const key of editableFields) if (Object.hasOwn(payload.updates || {}, key)) item[key] = payload.updates[key];
        if (item.firstComment !== previousComment) {
          item.firstCommentStatus = item.firstComment ? 'pending' : 'none';
          item.firstCommentRetryCount = 0; item.nextFirstCommentRetryAt = ''; item.lastFirstCommentAttemptAt = '';
          item.firstCommentLastTargets = []; item.firstCommentLastError = ''; item.publishedCommentId = '';
          item.commentJobId = item.firstComment ? `comment-${crypto.randomUUID()}` : '';
          item.hostedCommentStatus = item.firstComment ? 'pending-registration' : 'none';
          item.hostedCommentRegisteredAt = ''; item.hostedCommentUpdatedAt = ''; item.hostedCommentLastError = '';
        }
      }
      if (action === 'reschedule') {
        const target = state.scheduleSlots.find((entry) => entry.id === id);
        target.scheduledAt = target.publishAt = new Date(payload.scheduledAt).toISOString();
        for (const item of state.queueItems) if (activeIds.has(item.id)) item.assignedScheduledAt = target.scheduledAt;
      }
      if (action === 'update-category') {
        const index = state.categories.findIndex((entry) => entry.id === id);
        if (index < 0 || !Array.isArray(payload.scheduleSlots)) throw new Error('Category and replacement schedule are required.');
        state.categories[index] = { ...state.categories[index], ...payload.updates, id };
        state.scheduleSlots = state.scheduleSlots.filter((entry) => entry.categoryId !== id || hasLiveReceipt(entry));
        const retainedIds = new Set(state.scheduleSlots.map((entry) => entry.id));
        for (const entry of payload.scheduleSlots) {
          if (entry.categoryId !== id || retainedIds.has(entry.id) || !Number.isFinite(Date.parse(entry.scheduledAt))) continue;
          state.scheduleSlots.push(normalizeScheduleSlot({ id: entry.id, pageId: state.categories[index].pageId, categoryId: id, scheduledAt: entry.scheduledAt, status: 'scheduled' }));
        }
      }
      for (const item of state.queueItems) {
        if (!hasLiveReceipt(item) && item.assignedSlotId && !state.scheduleSlots.some((entry) => entry.id === item.assignedSlotId)) {
          item.assignedSlotId = ''; item.assignedScheduledAt = '';
        }
        if (activeIds.has(item.id) && item.postJobId && item.hostedPostStatus === 'cancelled' && !action.startsWith('delete')) {
          item.scheduleRevision += 1;
          item.hostedPostStatus = item.assignedSlotId ? 'pending-upload' : 'local-draft';
          item.hostedPostUploadedMedia = []; item.hostedPostWorkflowInstanceId = ''; item.hostedPostArmedAt = '';
        }
      }
      state.contentTombstones = { ...this.rendererState.contentTombstones };
      for (const key of ['queueItems', 'scheduleSlots', 'categories']) {
        state.contentTombstones[key] = [...new Set([...(state.contentTombstones[key] || []),
          ...this.rendererState[key].filter((entry) => !state[key].some((remaining) => remaining.id === entry.id)).map((entry) => entry.id)])];
      }
      this.rendererState = await this._saveRendererState(normalizeRendererState(state));
      return structuredClone(this.rendererState);
    });
  }

  async refreshHostedPost(queueItemId) {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      const item = this.rendererState.queueItems.find((entry) => entry.id === queueItemId);
      if (!item?.postJobId || item.scheduleRevision < 1) throw new Error('Cloud post revision was not found.');
      const client = await this._getHostedPostClient();
      if (!client) throw new Error('Hosted post delivery is not configured.');
      // A status lookup can race the first upload. Only known pre-arm items
      // without an ownership receipt may retry a missing revision.
      const remoteOwned = hasHostedPostRemoteOwnership(item) || Boolean(item.hostedPostArmedAt) ||
        !['pending-upload', 'uploading', 'receiving', 'ready', 'retrying'].includes(item.hostedPostStatus);
      try {
        this._applyHostedPostState(item, await client.getRevision(item.postJobId, item.scheduleRevision));
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        item.hostedPostStatus = classifyHostedPostTransportError(error, { remoteOwned });
        item.hostedPostSafeToClose = false;
        item.hostedPostUpdatedAt = new Date().toISOString();
        item.hostedPostLastError = summarizeHostedPostError(error, {
          remoteOwned, stage: remoteOwned ? 'getRevision (read-only)' : ''
        }).slice(0, 500);
      }
      this.rendererState = await this._saveRendererState(this.rendererState);
      return { status: item.hostedPostStatus, safeToClose: item.hostedPostSafeToClose };
    });
  }

  async _getHostedCommentClient() {
    if (this.hostedCommentClientCacheKey === 'injected') {
      return this.hostedCommentClient;
    }
    const config = await this.onboarding.getConfig();
    const connectionId = String(config?.connectionId || '').trim();
    const cacheKey = `${connectionId}::${typeof this.hostedCommentTransport}`;
    const client = this.hostedCommentClientFactory(config, { fetchImpl: this.hostedCommentTransport });
    if (!client?.configured) {
      this.hostedCommentClient = null;
      this.hostedCommentClientCacheKey = '';
      return null;
    }
    if (this.hostedCommentClient && this.hostedCommentClientCacheKey === cacheKey) {
      return this.hostedCommentClient;
    }
    this.hostedCommentClient = client;
    this.hostedCommentClientCacheKey = cacheKey;
    return this.hostedCommentClient;
  }

  _shouldManageHostedComment(item) {
    return Boolean(
      item?.firstComment &&
      item?.commentJobId &&
      ['scheduled', 'published'].includes(item?.status)
    );
  }

  _buildHostedCommentJobPayload(item) {
    return {
      commentJobId: item.commentJobId,
      queueItemId: item.id,
      pageId: item.pageId,
      firstComment: item.firstComment,
      publishedAt: item.publishedAt || '',
      publishedPostId: item.publishedPostId || '',
      publishedObjectId: item.publishedObjectId || '',
      scheduledPostId: item.facebookScheduledPostId || '',
      scheduledObjectId: item.facebookScheduledObjectId || '',
      scheduledPublishTime: item.facebookScheduledPublishTime || '',
      createdAt: item.createdAt || ''
    };
  }

  _applyHostedCommentJobState(item, payload = {}) {
    const job = payload?.job && typeof payload.job === 'object' ? payload.job : payload;
    if (!job || typeof job !== 'object') {
      return false;
    }
    let changed = false;
    const updates = {
      hostedCommentStatus: String(job.status || item.hostedCommentStatus || '').trim() || item.hostedCommentStatus || 'pending-registration',
      hostedCommentRegisteredAt: String(job.registeredAt || job.createdAt || job.updatedAt || item.hostedCommentRegisteredAt || '').trim(),
      hostedCommentUpdatedAt: String(job.updatedAt || item.hostedCommentUpdatedAt || '').trim(),
      hostedCommentLastError: String(job.lastError || job.error || '').trim(),
      publishedCommentId: String(job.publishedCommentId || item.publishedCommentId || '').trim(),
      publishedPostId: String(job.publishedPostId || job.resolvedPostId || item.publishedPostId || '').trim(),
      publishedObjectId: String(job.publishedObjectId || item.publishedObjectId || '').trim()
    };
    Object.entries(updates).forEach(([key, value]) => {
      if ((item[key] || '') !== value) {
        item[key] = value;
        changed = true;
      }
    });
    if (updates.publishedCommentId || updates.hostedCommentStatus === 'completed') {
      if (item.firstCommentStatus !== 'published') {
        item.firstCommentStatus = 'published';
        changed = true;
      }
      if (item.firstCommentRetryCount !== 0) {
        item.firstCommentRetryCount = 0;
        changed = true;
      }
      if (item.nextFirstCommentRetryAt) {
        item.nextFirstCommentRetryAt = '';
        changed = true;
      }
      if (item.firstCommentLastError) {
        item.firstCommentLastError = '';
        changed = true;
      }
    } else if (updates.hostedCommentLastError && item.firstCommentLastError !== updates.hostedCommentLastError) {
      item.firstCommentLastError = updates.hostedCommentLastError;
      changed = true;
    }
    return changed;
  }

  async _syncHostedCommentJob(item, client) {
    if (!client || !this._shouldManageHostedComment(item)) {
      return false;
    }
    const currentStatus = String(item.hostedCommentStatus || 'pending-registration').trim() || 'pending-registration';
    if (currentStatus === 'completed' && item.publishedCommentId) {
      return false;
    }
    stateStore.assertStorageHealthy();
    try {
      const payload = (!item.hostedCommentRegisteredAt || currentStatus === 'pending-registration')
        ? await client.upsertJob(this._buildHostedCommentJobPayload(item))
        : await client.getJob(item.commentJobId);
      return this._applyHostedCommentJobState(item, payload);
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      const nextStatus = classifyHostedCommentTransportError(error);
      const nextError = summarizeHostedCommentError(error);
      const nextUpdatedAt = new Date().toISOString();
      let changed = false;
      if (item.hostedCommentStatus !== nextStatus) {
        item.hostedCommentStatus = nextStatus;
        changed = true;
      }
      if (item.hostedCommentLastError !== nextError) {
        item.hostedCommentLastError = nextError;
        changed = true;
      }
      if (item.hostedCommentUpdatedAt !== nextUpdatedAt) {
        item.hostedCommentUpdatedAt = nextUpdatedAt;
        changed = true;
      }
      if (item.firstCommentLastError !== nextError) {
        item.firstCommentLastError = nextError;
        changed = true;
      }
      return changed;
    }
  }

  async _syncHostedCommentJobs() {
    const client = await this._getHostedCommentClient().catch(() => null);
    if (!client) {
      return 0;
    }
    let changed = 0;
    for (const item of this.rendererState.queueItems) {
      if (item.type === 'video' && item.firstComment && item.facebookScheduledAt) {
        if (item.hostedCommentStatus !== 'unsupported-media') {
          item.hostedCommentStatus = 'unsupported-media';
          item.hostedCommentUpdatedAt = new Date().toISOString();
          changed += 1;
        }
        continue;
      }
      if (!HOSTED_COMMENT_SYNCABLE_STATUSES.has(String(item.hostedCommentStatus || 'pending-registration')) &&
        !this._shouldManageHostedComment(item)) {
        continue;
      }
      if (await this._syncHostedCommentJob(item, client)) {
        changed += 1;
      }
    }
    return changed;
  }

  async _testPage(page) {
    const target = new URL(`https://graph.facebook.com/${page.id}`);
    target.searchParams.set('fields', 'id,name');
    target.searchParams.set('access_token', page.access_token || '');
    try {
      await oauthClient.fetchJson(target.toString());
      return {
        pageId: page.id,
        ok: true,
        transient: false,
        reconnectRequired: false,
        message: 'Page token validated.',
        pageName: page.name
      };
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      const status = classifyConnectionError(error);
      return {
        pageId: page.id,
        ok: false,
        ...status,
        pageName: page.name
      };
    }
  }

  _firstCommentPublishedAfterMs(item) {
    const publishedAtMs = Date.parse(item?.publishedAt || '');
    const scheduledMs = Number(item?.facebookScheduledPublishTime || 0) * 1000;
    return Math.max(Number.isFinite(publishedAtMs) ? publishedAtMs : 0, Number.isFinite(scheduledMs) ? scheduledMs : 0);
  }

  async _confirmPublishedComment({ item, token, objectId, commentId }) {
    if (commentId) {
      const direct = await oauthClient.lookupComment({
        commentId,
        accessToken: token,
        fields: COMMENT_LOOKUP_FIELDS
      }).catch(() => null);
      if (direct && matchesExactPageComment(direct, item, this._firstCommentPublishedAfterMs(item))) {
        return normalizeMetaCommentPayload(direct);
      }
    }
    const existing = await this._findExistingFirstComment(item, objectId, token);
    return existing ? normalizeMetaCommentPayload(existing) : null;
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

  async _beginPublication(item, slot = null) {
    if (item.recoveryRequired || slot?.recoveryRequired) throw new Error('Restored delivery state requires reconciliation before publication.');
    if (item.publishReconciliationRequired || slot?.publishReconciliationRequired || item.cancellationUncertain) {
      throw new Error('Publication is uncertain; confirm the existing attempt before retrying.');
    }
    item.publicationAttemptId = item.publicationAttemptId || crypto.randomUUID();
    item.publishReconciliationRequired = true;
    item.lastAttemptAt = new Date().toISOString();
    if (slot) {
      slot.publishReconciliationRequired = true;
      slot.lastAttemptAt = item.lastAttemptAt;
    }
    // Persist before the external write: process loss must never reopen a write permit.
    try {
      await this._saveRendererState(this.rendererState);
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      item.errorMessage = 'Publication was held because the attempt could not be saved.';
      throw error;
    }
  }

  _recordPublicationFailure(item, slot, error) {
    const uncertain = !isDefinitePublishRejection(error);
    for (const target of [item, slot].filter(Boolean)) {
      target.publishReconciliationRequired = uncertain;
      target.status = 'failed';
      target.errorMessage = uncertain ? `${error.message || 'Publish failed.'} Publication may have succeeded; held for reconciliation.` : error.message;
    }
  }

  async publishDirectPost(payload = {}) {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      await this._refreshPageTokens().catch(() => {});
      const pageId = String(payload?.pageId || this.rendererState.settings?.defaultPageId || '').trim();
      const text = String(payload?.text || '').trim();
      if (!pageId) {
        throw new Error('Choose a Page before posting.');
      }
      if (!text) {
        throw new Error('Post text is required before posting.');
      }

      const submissionId = String(payload.submissionId || '').trim();
      if (submissionId) {
        const existing = this.rendererState.queueItems.find((item) => item.submissionId === submissionId);
        if (existing) {
          if (hasLiveReceipt(existing)) return { ok: true, postId: existing.publishedPostId || existing.publishedObjectId, queueItemId: existing.id };
          throw new Error('This draft already has a saved attempt. Reconcile or retry its existing queue item.');
        }
      }
      let directItem = normalizeQueueItem({
        submissionId,
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        origin: 'direct',
        pageId,
        categoryId: '',
        type: payload?.type || 'text',
        text,
        mediaPaths: payload?.mediaPaths,
        mediaPath: payload?.mediaPath || '',
        finalMediaPaths: payload?.finalMediaPaths,
        finalMediaPath: payload?.finalMediaPath || '',
        firstComment: String(payload?.firstComment || '').trim(),
        status: 'queued',
        createdAt: new Date().toISOString(),
        order: Date.now()
      });

      this.rendererState.queueItems.push(directItem);
      try {
        this.rendererState = await this._saveRendererState(this.rendererState);
        directItem = this._getQueueItemById(directItem.id);
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        this.rendererState.queueItems = this.rendererState.queueItems.filter((entry) => entry.id !== directItem.id);
        throw error;
      }

      let postResult;
      try {
        await this._beginPublication(directItem);
        postResult = await this._publishQueueItemLive(directItem);
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        this._recordPublicationFailure(directItem, null, error);
        this.rendererState = await this._saveRendererState(this.rendererState);
        throw error;
      }

      this._applyPublishedResult(directItem, null, postResult, new Date().toISOString());
      await this._savePublishedStateOrThrow(directItem);
      if (await this._processHostedCommentJobs().catch(() => 0)) {
        await this._savePublishedStateOrThrow(directItem);
      }
      await this._processPendingFirstComments();
      await this._savePublishedStateOrThrow(directItem);
      return { ok: true, postId: directItem.publishedPostId || directItem.publishedObjectId, queueItemId: directItem.id };
    });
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
      if (item.recoveryRequired || item.publishReconciliationRequired || item.cancellationUncertain) {
        throw new Error('Publication is uncertain or restored; reconcile the existing attempt before retrying.');
      }
      if (item.postJobId && !['none', 'local-draft', 'cancelled', 'superseded'].includes(item.hostedPostStatus)) {
        throw new Error('Cancel the remote reservation before publishing manually.');
      }
      const existingPublish = findCategoryPublishForDay(this.rendererState.queueItems, {
        pageId: item.pageId,
        categoryId: item.categoryId,
        excludeQueueItemId: item.id
      });
      if (existingPublish) {
        item.errorMessage = buildCategoryPublishConflictMessage(existingPublish);
        this.rendererState = await this._saveRendererState(this.rendererState);
        throw new Error(item.errorMessage);
      }

      const matchingSlot = this._findMatchingDueSlotForQueueItem(item);
      let postResult;
      try {
        await this._beginPublication(item, matchingSlot);
        postResult = await this._publishQueueItemLive(item);
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        this._recordPublicationFailure(item, matchingSlot, error);
        this.rendererState = await this._saveRendererState(this.rendererState);
        throw error;
      }

      this._applyPublishedResult(item, matchingSlot, postResult, new Date().toISOString());
      await this._savePublishedStateOrThrow(item);
      if (await this._processHostedCommentJobs().catch(() => 0)) {
        await this._savePublishedStateOrThrow(item);
      }
      await this._processPendingFirstComments();
      await this._savePublishedStateOrThrow(item);
      return { ok: true, postId: item.publishedPostId };
    });
  }

  async _savePublishedStateOrThrow(item) {
    try {
      this.rendererState = await this._saveRendererState(this.rendererState);
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      const postId = item.publishedPostId || item.publishedObjectId || '';
      const postReference = postId ? ` (${postId})` : '';
      const persistenceError = new Error(
        `Facebook published this post${postReference}, but Omelette could not save the confirmation. Do not publish it again. ${error.message || error}`
      );
      persistenceError.cause = error;
      throw persistenceError;
    }
  }

  async runPublisherNow() {
    return this._runPublisherTask(async () => {
      await this.ensureReady();
      if (this._dedupeScheduleSlots() || this._pruneNoContentFailureSlots()) {
        this.rendererState = await this._saveRendererState(this.rendererState);
      }
      await this._refreshPageTokens().catch(() => {});
      const hostedPostProcessed = await this._syncHostedPostJobs();
      const nowMs = Date.now();
      let scheduled = 0;
      let resolved = 0;
      let failed = 0;
      let waiting = 0;
      let skippedNoContent = 0;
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
        this.rendererState = await this._saveRendererState(this.rendererState);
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
          this.rendererState = await this._saveRendererState(this.rendererState);
        }
      }

      const hostedCommentProcessed = await this._processHostedCommentJobs();
      if (hostedCommentProcessed > 0) {
        this.rendererState = await this._saveRendererState(this.rendererState);
      }

      const commentRetried = await this._processPendingFirstComments();
      if (commentRetried > 0) {
        this.rendererState = await this._saveRendererState(this.rendererState);
      }

      return { ok: true, facebookScheduled: scheduled, published: resolved, failed, waiting, skippedNoContent, commentRetried, hostedCommentProcessed, hostedPostProcessed };
    });
  }

  _isFacebookScheduledSlotDue(slot, nowMs = Date.now()) {
    return slot.status === 'facebook-scheduled' &&
      (!slot.nextRetryAt || Date.parse(slot.nextRetryAt) <= nowMs) &&
      getSlotPublishTimestamp(slot) <= nowMs;
  }

  _isSlotInFacebookSchedulingWindow(slot, nowMs = Date.now()) {
    if (slot.recoveryRequired || hasLiveReceipt(slot) || !['scheduled', 'awaiting-content', 'retrying'].includes(slot.status)) {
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

  _findMatchingDueSlotForQueueItem(item, nowMs = Date.now()) {
    if (!item?.pageId || !item?.categoryId) {
      return null;
    }
    return this.rendererState.scheduleSlots
      .filter((slot) =>
        ['scheduled', 'awaiting-content', 'retrying'].includes(slot.status) &&
        slot.pageId === item.pageId &&
        slot.categoryId === item.categoryId &&
        (!slot.assignedQueueItemId || slot.assignedQueueItemId === item.id) &&
        getSlotPublishTimestamp(slot) <= nowMs
      )
      .sort((a, b) => getSlotPublishTimestamp(a) - getSlotPublishTimestamp(b))[0] || null;
  }

  _isSameDailySlotLane(left, right) {
    if (!left || !right || left.pageId !== right.pageId || left.categoryId !== right.categoryId) {
      return false;
    }
    const leftDate = new Date(left.scheduledAt);
    const rightDate = new Date(right.scheduledAt);
    if (!Number.isFinite(leftDate.getTime()) || !Number.isFinite(rightDate.getTime())) {
      return false;
    }
    const leftMinutes = leftDate.getHours() * 60 + leftDate.getMinutes();
    const rightMinutes = rightDate.getHours() * 60 + rightDate.getMinutes();
    return leftMinutes === rightMinutes;
  }

  _createFollowingDailySlot(previousSlot) {
    const scheduledAt = new Date(previousSlot.scheduledAt);
    scheduledAt.setDate(scheduledAt.getDate() + 1);
    const slot = normalizeScheduleSlot({
      pageId: previousSlot.pageId,
      categoryId: previousSlot.categoryId,
      scheduledAt: scheduledAt.toISOString(),
      publishAt: scheduledAt.toISOString(),
      status: 'scheduled'
    });
    this.rendererState.scheduleSlots.push(slot);
    return slot;
  }

  _moveAssignmentToSlot(item, targetSlot, { action, fromSlotId, recordedAt, reason }) {
    targetSlot.assignedQueueItemId = item.id;
    targetSlot.status = 'scheduled';
    targetSlot.errorMessage = '';
    targetSlot.retryCount = 0;
    targetSlot.nextRetryAt = '';
    targetSlot.retryWindowStartedAt = '';
    targetSlot.publishReconciliationRequired = false;
    targetSlot.lastAttemptAt = '';

    item.assignedSlotId = targetSlot.id;
    item.assignedScheduledAt = targetSlot.scheduledAt;
    item.status = 'queued';
    item.errorMessage = '';
    item.retryCount = 0;
    item.nextRetryAt = '';
    item.retryWindowStartedAt = '';
    item.publishReconciliationRequired = false;
    item.lastAttemptAt = recordedAt;
    item.scheduleLog = [
      ...cloneScheduleLog(item.scheduleLog),
      {
        action,
        fromSlotId,
        slotId: targetSlot.id,
        scheduledAt: targetSlot.scheduledAt,
        recordedAt,
        reason
      }
    ];
  }

  _rollAssignmentToFollowingDay(slotId, queueItemId, nowMs, reason) {
    const sourceSlot = this._getScheduleSlotById(slotId);
    let carriedItem = this._getQueueItemById(queueItemId);
    if (!sourceSlot || !carriedItem) {
      return false;
    }
    // Preflight the whole lane before changing any assignment. A later reservation
    // or uncertain write cannot be displaced by this safe-to-retry source item.
    const heldItem = (item) => item && (hasRemoteOwnership(item) || item.cancellationUncertain);
    const heldSlot = (slot) => hasLiveReceipt(slot) || slot.publishReconciliationRequired ||
      slot.recoveryRequired || slot.cancellationUncertain || slot.facebookScheduledObjectId ||
      slot.facebookScheduledPostId || slot.status === 'publishing' || slot.status === 'facebook-scheduled';
    if (heldItem(carriedItem) || heldSlot(sourceSlot)) return false;
    const laterLaneSlots = this.rendererState.scheduleSlots.filter(slot =>
      getSlotPublishTimestamp(slot) > getSlotPublishTimestamp(sourceSlot) && this._isSameDailySlotLane(sourceSlot, slot));
    if (laterLaneSlots.some(slot => heldSlot(slot) ||
      (slot.assignedQueueItemId && (!this._getQueueItemById(slot.assignedQueueItemId) || heldItem(this._getQueueItemById(slot.assignedQueueItemId)))))) {
      return false;
    }
    const recordedAt = new Date(nowMs).toISOString();
    const futureSlots = this.rendererState.scheduleSlots
      .filter((slot) =>
        getSlotPublishTimestamp(slot) > getSlotPublishTimestamp(sourceSlot) &&
        ['scheduled', 'awaiting-content', 'retrying'].includes(slot.status) &&
        this._isSameDailySlotLane(sourceSlot, slot)
      )
      .sort((left, right) => getSlotPublishTimestamp(left) - getSlotPublishTimestamp(right));

    sourceSlot.assignedQueueItemId = '';
    sourceSlot.status = 'no-content';
    sourceSlot.errorMessage = `Post moved to the following daily slot after one hour of retries. ${reason}`.trim();
    sourceSlot.retryCount = 0;
    sourceSlot.nextRetryAt = '';
    sourceSlot.retryWindowStartedAt = '';
    sourceSlot.publishReconciliationRequired = false;
    sourceSlot.lastAttemptAt = recordedAt;

    let previousSlot = sourceSlot;
    let action = 'rescheduled';
    for (let index = 0; carriedItem && index <= futureSlots.length; index += 1) {
      const targetSlot = futureSlots[index] || this._createFollowingDailySlot(previousSlot);
      const displacedItem = targetSlot.assignedQueueItemId
        ? this._getQueueItemById(targetSlot.assignedQueueItemId)
        : null;
      const fromSlotId = carriedItem.assignedSlotId || previousSlot.id;
      this._moveAssignmentToSlot(carriedItem, targetSlot, { action, fromSlotId, recordedAt, reason });
      carriedItem = displacedItem;
      previousSlot = targetSlot;
      action = 'displaced';
    }
    return true;
  }

  async _reconcileAmbiguousLivePublish(slotId, queueItemId, nowMs) {
    let slot = this._getScheduleSlotById(slotId);
    let item = this._getQueueItemById(queueItemId);
    if (!slot || !item || !(slot.publishReconciliationRequired || item.publishReconciliationRequired)) {
      return null;
    }
    const token = this.pageTokens.get(slot.pageId || item.pageId);
    item.deliveryCheckedAt = slot.deliveryCheckedAt = new Date().toISOString();
    const result = await this._resolveLiveFacebookPost(item, slot, slot.pageId || item.pageId, token);
    slot = this._getScheduleSlotById(slotId);
    item = this._getQueueItemById(queueItemId);
    if (!slot || !item) {
      return { changed: false, waiting: true };
    }
    if (result.ok) {
      const resolvedAt = new Date(nowMs).toISOString();
      this._applyPublishedResult(item, slot, result.payload, result.payload.created_time || item.publishedAt || '');
      item.livePostResolvedAt = resolvedAt;
      slot.livePostResolvedAt = resolvedAt;
      return { changed: true, published: true };
    }

    const startedAt = slot.retryWindowStartedAt || item.retryWindowStartedAt || new Date(nowMs).toISOString();
    const parsedStartedMs = Date.parse(startedAt);
    const startedMs = Number.isFinite(parsedStartedMs) ? parsedStartedMs : nowMs;
    const attemptAt = new Date(nowMs).toISOString();
    const retryCount = (slot.retryCount || 0) + 1;
    slot.lastAttemptAt = attemptAt;
    item.lastAttemptAt = attemptAt;
    if (nowMs - startedMs < LIVE_PUBLISH_RETRY_WINDOW_MS) {
      const retryAt = new Date(nowMs + LIVE_PUBLISH_RETRY_INTERVAL_MS).toISOString();
      const message = 'Facebook may have accepted this post. Checking again in 5 minutes before any retry.';
      slot.status = 'retrying';
      slot.errorMessage = message;
      slot.retryCount = retryCount;
      slot.nextRetryAt = retryAt;
      slot.retryWindowStartedAt = startedAt;
      item.status = 'retrying';
      item.errorMessage = message;
      item.retryCount = retryCount;
      item.nextRetryAt = retryAt;
      item.retryWindowStartedAt = startedAt;
      return { changed: true, waiting: true };
    }

    const message = 'Facebook may have accepted this post, but Omelette could not confirm it after one hour. It was not posted again or rescheduled automatically.';
    slot.status = 'failed';
    slot.errorMessage = message;
    slot.retryCount = retryCount;
    slot.nextRetryAt = '';
    item.status = 'failed';
    item.errorMessage = message;
    item.retryCount = retryCount;
    item.nextRetryAt = '';
    return { changed: true, failed: true };
  }

  _findNextQueuedItem(pageId, categoryId, options = {}) {
    const eligibleQueueItemIds = options.eligibleQueueItemIds instanceof Set
      ? options.eligibleQueueItemIds
      : null;
    return this.rendererState.queueItems
      .filter((item) =>
        ['queued', 'retrying'].includes(item.status) &&
        !item.assignedSlotId &&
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
    if (queueItem.recoveryRequired || hasLiveReceipt(queueItem)) return { changed: false, waiting: true };
    slot.assignedQueueItemId = queueItem.id;
    const queueItemId = queueItem.id;

    if (queueItem.postJobId && queueItem.hostedPostStatus === 'local-draft') {
      queueItem.assignedSlotId = slot.id;
      queueItem.assignedScheduledAt = slot.scheduledAt || slot.publishAt || '';
      queueItem.hostedPostStatus = 'pending-upload';
      queueItem.hostedPostUpdatedAt = new Date().toISOString();
      return { changed: true, waiting: true, hosted: true };
    }

    if (HOSTED_POST_LOCAL_BLOCKING_STATUSES.has(String(queueItem.hostedPostStatus || ''))) {
      return { changed: false, waiting: true, hosted: true };
    }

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
      const reconciled = await this._reconcileAmbiguousLivePublish(slotId, queueItemId, nowMs);
      if (reconciled) {
        return reconciled;
      }
      try {
        const publishedAt = new Date().toISOString();
        await this._beginPublication(queueItem, slot);
        const postResult = await this._publishQueueItemLive(queueItem);
        slot = this._getScheduleSlotById(slotId);
        queueItem = this._getQueueItemById(queueItemId);
        if (!slot || !queueItem) {
          return { changed: false, waiting: true };
        }
        this._applyPublishedResult(queueItem, slot, postResult, publishedAt);
        return { changed: true, published: true };
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        const diagnosis = classifyPublishError(error);
        const attemptAt = new Date(nowMs).toISOString();
        slot = this._getScheduleSlotById(slotId);
        queueItem = this._getQueueItemById(queueItemId);
        if (!slot || !queueItem) {
          return { changed: false, waiting: true };
        }
        const retryCount = (slot.retryCount || 0) + 1;
        const retryWindowStartedAt = slot.retryWindowStartedAt || queueItem.retryWindowStartedAt || attemptAt;
        const parsedRetryWindowStartedMs = Date.parse(retryWindowStartedAt);
        const retryWindowStartedMs = Number.isFinite(parsedRetryWindowStartedMs) ? parsedRetryWindowStartedMs : nowMs;
        slot.lastAttemptAt = attemptAt;
        queueItem.lastAttemptAt = attemptAt;
        if (!isDefinitePublishRejection(error)) {
          slot.publishReconciliationRequired = true;
          queueItem.publishReconciliationRequired = true;
        } else {
          slot.publishReconciliationRequired = false;
          queueItem.publishReconciliationRequired = false;
        }
        if (queueItem.publishReconciliationRequired) {
          slot.retryCount = queueItem.retryCount = retryCount;
          slot.status = queueItem.status = 'retrying';
          slot.errorMessage = queueItem.errorMessage = 'Publication may have succeeded. Held for reconciliation.';
          slot.nextRetryAt = queueItem.nextRetryAt = new Date(nowMs + LIVE_PUBLISH_RETRY_INTERVAL_MS).toISOString();
          slot.retryWindowStartedAt = queueItem.retryWindowStartedAt = retryWindowStartedAt;
          return { changed: true, waiting: true };
        }
        if (diagnosis.retryable && nowMs - retryWindowStartedMs < LIVE_PUBLISH_RETRY_WINDOW_MS) {
          const retryAt = new Date(nowMs + LIVE_PUBLISH_RETRY_INTERVAL_MS).toISOString();
          slot.status = 'retrying';
          slot.errorMessage = `${diagnosis.message} Retrying live publish in 5 minutes.`;
          slot.retryCount = retryCount;
          slot.nextRetryAt = retryAt;
          slot.retryWindowStartedAt = retryWindowStartedAt;
          queueItem.status = 'retrying';
          queueItem.errorMessage = slot.errorMessage;
          queueItem.retryCount = retryCount;
          queueItem.nextRetryAt = retryAt;
          queueItem.retryWindowStartedAt = retryWindowStartedAt;
          return { changed: true, waiting: true };
        }
        if (diagnosis.retryable && this._rollAssignmentToFollowingDay(slotId, queueItemId, nowMs, diagnosis.message)) {
          return { changed: true, waiting: true, rescheduled: true };
        }
        slot.status = 'failed';
        slot.errorMessage = diagnosis.message;
        slot.retryCount = retryCount;
        slot.nextRetryAt = '';
        slot.retryWindowStartedAt = '';
        queueItem.status = 'failed';
        queueItem.errorMessage = diagnosis.message;
        queueItem.retryCount = retryCount;
        queueItem.nextRetryAt = '';
        queueItem.retryWindowStartedAt = '';
        return { changed: true, failed: true };
      }
    }

    if (slot.publishReconciliationRequired || queueItem.publishReconciliationRequired) {
      slot.errorMessage = queueItem.errorMessage = 'Facebook scheduling may have succeeded. Reservation held for reconciliation.';
      return { changed: true, waiting: true };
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
      await this._beginPublication(queueItem, slot);
      const scheduleResult = await this._scheduleQueueItemOnFacebook(queueItem, slot);
      slot = this._getScheduleSlotById(slotId);
      queueItem = this._getQueueItemById(queueItemId);
      if (!slot || !queueItem) {
        return { changed: false, waiting: true };
      }
      this._applyFacebookScheduledResult(queueItem, slot, scheduleResult, publishAtMs, attemptAt);
      return { changed: true, scheduled: true };
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      const diagnosis = classifyPublishError(error);
      const attemptAt = new Date().toISOString();
      slot = this._getScheduleSlotById(slotId);
      queueItem = this._getQueueItemById(queueItemId);
      if (!slot || !queueItem) {
        return { changed: false, waiting: true };
      }
      this._recordPublicationFailure(queueItem, slot, error);
      if (queueItem.publishReconciliationRequired) return { changed: true, waiting: true };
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
        await this._beginPublication(queueItem, slot);
        const fallback = await this._publishRegularVideoFallback(queueItem, slot, {
          mode: 'schedule',
          scheduledPublishTime: Math.floor(publishAtMs / 1000)
        }).catch((fallbackError) => ({ ok: false, error: fallbackError }));
        if (fallback?.ok && fallback.payload) {
          this._applyFacebookScheduledResult(queueItem, slot, fallback.payload, publishAtMs, attemptAt);
          queueItem.errorMessage = 'Reel scheduling failed, so this was scheduled as a regular Facebook video.';
          slot.errorMessage = queueItem.errorMessage;
          return { changed: true, scheduled: true };
        }
        this._recordPublicationFailure(queueItem, slot, fallback?.error || new Error('Video scheduling outcome is unknown.'));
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
    const scheduledObjectId = scheduleResult.id || scheduleResult.objectId || scheduleResult.post_id || '';
    const scheduledPostId = scheduleResult.post_id || scheduleResult.postId || '';
    if (!scheduledObjectId && !scheduledPostId) throw new Error('Facebook returned no scheduling receipt. The reservation remains uncertain.');
    queueItem.status = 'scheduled';
    queueItem.facebookScheduledObjectId = scheduledObjectId;
    queueItem.facebookScheduledPostId = scheduledPostId;
    queueItem.facebookScheduledAt = attemptAt;
    queueItem.deliveryCheckedAt = new Date().toISOString();
    queueItem.facebookScheduledPublishTime = scheduledPublishTime;
    queueItem.firstCommentStatus = queueItem.firstComment ? 'waiting-for-post' : 'none';
    if (queueItem.firstComment && queueItem.hostedCommentStatus !== 'completed') {
      queueItem.hostedCommentStatus = 'pending-registration';
      queueItem.hostedCommentUpdatedAt = attemptAt;
      queueItem.hostedCommentLastError = '';
    }
    queueItem.errorMessage = '';
    queueItem.retryCount = 0;
    queueItem.nextRetryAt = '';
    queueItem.retryWindowStartedAt = '';
    queueItem.publishReconciliationRequired = false;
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
    slot.retryWindowStartedAt = '';
    slot.publishReconciliationRequired = false;
    slot.lastAttemptAt = attemptAt;
  }

  _applyPublishedResult(queueItem, slot, postResult, publishedAt, options = {}) {
    if (!(postResult?.id || postResult?.objectId || postResult?.post_id || postResult?.postId)) throw new Error('Facebook returned no publication receipt. The attempt remains uncertain.');
    queueItem.status = 'published';
    queueItem.publishedAt = publishedAt;
    queueItem.publicationObservedAt = new Date().toISOString();
    queueItem.deliveryCheckedAt = queueItem.publicationObservedAt;
    queueItem.recoveryRequired = false;
    queueItem.publishedObjectId = postResult.id || postResult.objectId || postResult.post_id || queueItem.publishedObjectId || '';
    queueItem.publishedPostId = postResult.post_id || postResult.postId || postResult.id || queueItem.publishedPostId || '';
    queueItem.errorMessage = options.errorMessage || '';
    queueItem.retryCount = 0;
    queueItem.nextRetryAt = '';
    queueItem.retryWindowStartedAt = '';
    queueItem.publishReconciliationRequired = false;
    queueItem.lastAttemptAt = queueItem.publicationObservedAt;
    queueItem.firstCommentStatus = queueItem.firstComment ? 'retrying' : 'none';
    if (queueItem.firstComment && queueItem.hostedCommentStatus !== 'completed') {
      queueItem.hostedCommentStatus = 'pending-registration';
      queueItem.hostedCommentUpdatedAt = queueItem.publicationObservedAt;
      queueItem.hostedCommentLastError = '';
    }
    if (slot) {
      slot.status = 'published';
      slot.recoveryRequired = false;
      slot.publishedAt = queueItem.publishedAt;
      slot.publicationObservedAt = queueItem.publicationObservedAt;
      slot.assignedQueueItemId = queueItem.id;
      slot.publishedObjectId = queueItem.publishedObjectId;
      slot.publishedPostId = queueItem.publishedPostId;
      slot.errorMessage = options.errorMessage || '';
      slot.retryCount = 0;
      slot.nextRetryAt = '';
      slot.retryWindowStartedAt = '';
      slot.publishReconciliationRequired = false;
      slot.lastAttemptAt = queueItem.publicationObservedAt;
    }
  }

  async _scheduleQueueItemOnFacebook(queueItem, slot) {
    const token = this.pageTokens.get(slot.pageId || queueItem.pageId);
    const pageId = slot.pageId || queueItem.pageId;
    const graphVersion = oauthClient.FB_API_VERSION;
    const scheduledPublishTime = Math.floor(getSlotPublishTimestamp(slot) / 1000);
    const message = queueItem.text || 'Omelette post';
    const mediaPaths = getFinalMediaPaths(queueItem);
    const mediaPath = mediaPaths[0] || '';
    if (queueItem.type === 'text') {
      stateStore.assertStorageHealthy();
      return oauthClient.scheduleFeed({ beforeDispatch: stateStore.assertStorageHealthy, pageId, accessToken: token, message, scheduledPublishTime, graphVersion });
    }
    if (queueItem.type === 'image') {
      if (!mediaPath) {
        throw new Error('Image queue items require a media file.');
      }
      if (mediaPaths.length > 1) {
        stateStore.assertStorageHealthy();
        const uploadedPhotos = await Promise.all(
          mediaPaths.map((filePath) => oauthClient.uploadPhotoAttachment({ beforeDispatch: stateStore.assertStorageHealthy, pageId, accessToken: token, filePath, graphVersion }))
        );
        const photoIds = uploadedPhotos
          .map((payload) => String(payload?.id || payload?.post_id || '').trim())
          .filter(Boolean);
        if (photoIds.length !== mediaPaths.length) {
          throw new Error('Facebook did not return attachment IDs for every selected image.');
        }
        stateStore.assertStorageHealthy();
        return oauthClient.scheduleMultiPhotoFeed({ beforeDispatch: stateStore.assertStorageHealthy,
          pageId,
          accessToken: token,
          message,
          photoIds,
          scheduledPublishTime,
          graphVersion
        });
      }
      stateStore.assertStorageHealthy();
      return oauthClient.schedulePhoto({ beforeDispatch: stateStore.assertStorageHealthy, pageId, accessToken: token, caption: message, filePath: mediaPath, scheduledPublishTime, graphVersion });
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
    const graphVersion = oauthClient.FB_API_VERSION;
    const message = queueItem.text || 'Omelette post';
    const mediaPaths = getFinalMediaPaths(queueItem);
    const mediaPath = mediaPaths[0] || '';
    if (!shouldUseLivePublish({ token })) {
      throw new Error('No live Page token available. Run Meta onboarding before Omelette can publish posts.');
    }
    if (queueItem.type === 'image' && mediaPath) {
      if (mediaPaths.length > 1) {
        stateStore.assertStorageHealthy();
        const uploadedPhotos = await Promise.all(
          mediaPaths.map((filePath) => oauthClient.uploadPhotoAttachment({ beforeDispatch: stateStore.assertStorageHealthy,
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
        stateStore.assertStorageHealthy();
        return oauthClient.publishMultiPhotoFeed({ beforeDispatch: stateStore.assertStorageHealthy,
          pageId: queueItem.pageId,
          accessToken: token,
          message,
          photoIds,
          graphVersion
        });
      }
      stateStore.assertStorageHealthy();
      return oauthClient.publishPhoto({ beforeDispatch: stateStore.assertStorageHealthy, pageId: queueItem.pageId, accessToken: token, caption: message, filePath: mediaPath, graphVersion });
    }
    if (queueItem.type === 'video') {
      try {
        return await this._publishVideoAsReel({ pageId: queueItem.pageId, token, message, mediaPath, graphVersion });
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        if (!isDefinitePublishRejection(error)) throw error;
        const fallback = await this._publishRegularVideoFallback(queueItem, {}, { mode: 'publish' });
        if (fallback?.ok && fallback.payload) {
          return fallback.payload;
        }
        throw error;
      }
    }
    stateStore.assertStorageHealthy();
    return oauthClient.publishFeed({ beforeDispatch: stateStore.assertStorageHealthy, pageId: queueItem.pageId, accessToken: token, message, graphVersion });
  }

  async _publishVideoAsReel({ pageId, token, message, mediaPath, graphVersion }) {
    if (!mediaPath) {
      throw new Error('Video queue items require a media file.');
    }
    let session;
    try {
      stateStore.assertStorageHealthy();
      session = await oauthClient.startReelUpload({ beforeDispatch: stateStore.assertStorageHealthy, pageId, accessToken: token, graphVersion });
      stateStore.assertStorageHealthy();
      await oauthClient.uploadReelVideo({ beforeDispatch: stateStore.assertStorageHealthy, uploadUrl: session.uploadUrl, accessToken: token, filePath: mediaPath });
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      error.safeBeforePublish = true;
      throw error;
    }
    stateStore.assertStorageHealthy();
    return oauthClient.finishReelUpload({ beforeDispatch: stateStore.assertStorageHealthy,
      pageId,
      accessToken: token,
      videoId: session.videoId,
      description: message,
      videoState: 'PUBLISHED',
      graphVersion
    });
  }

  async _scheduleVideoAsReel({ pageId, token, message, mediaPath, scheduledPublishTime, graphVersion }) {
    let session;
    try {
      stateStore.assertStorageHealthy();
      session = await oauthClient.startReelUpload({ beforeDispatch: stateStore.assertStorageHealthy, pageId, accessToken: token, graphVersion });
      stateStore.assertStorageHealthy();
      await oauthClient.uploadReelVideo({ beforeDispatch: stateStore.assertStorageHealthy, uploadUrl: session.uploadUrl, accessToken: token, filePath: mediaPath });
    } catch (error) {
      if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
      error.safeBeforePublish = true;
      throw error;
    }
    stateStore.assertStorageHealthy();
    return oauthClient.finishReelUpload({ beforeDispatch: stateStore.assertStorageHealthy,
      pageId,
      accessToken: token,
      videoId: session.videoId,
      description: message,
      videoState: 'SCHEDULED',
      scheduledPublishTime,
      graphVersion
    });
  }

  async _publishRegularVideoFallback(queueItem, slot, options = {}) {
    if (queueItem.type !== 'video') {
      return { ok: false };
    }
    const pageId = slot.pageId || queueItem.pageId;
    const token = this.pageTokens.get(pageId);
    const graphVersion = oauthClient.FB_API_VERSION;
    const mediaPath = getPrimaryFinalMediaPath(queueItem);
    stateStore.assertStorageHealthy();
    const payload = await oauthClient.publishRegularVideo({ beforeDispatch: stateStore.assertStorageHealthy,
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
    queueItem.deliveryCheckedAt = slot.deliveryCheckedAt = new Date().toISOString();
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
    this._applyPublishedResult(queueItem, slot, result.payload, result.payload.created_time || queueItem.publishedAt || '');
    queueItem.livePostResolvedAt = resolvedAt;
    slot.livePostResolvedAt = resolvedAt;
    return { resolved: true };
  }

  async _resolveLiveFacebookPost(queueItem, slot, pageId, token) {
    const graphVersion = oauthClient.FB_API_VERSION;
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
    const failures = [];
    const read = async (reader) => {
      try { return await reader(); }
      catch (error) { failures.push(error); return null; }
    };
    for (const objectId of candidatePostIds) {
      const payload = await read(() => oauthClient.lookupPost({
        objectId, accessToken: token, fields: POST_LOOKUP_FIELDS, graphVersion
      }));
      const normalized = normalizeMetaPostPayload(payload);
      const canonicalId = String(payload?.post_id || payload?.id || '').trim();
      const samePagePost = canonicalId.startsWith(`${pageId}_`) && canonicalId.length > String(pageId).length + 1;
      const receiptMatches = canonicalId === objectId || canonicalId === buildSyntheticFacebookPostId(pageId, objectId) ||
        (String(payload?.id || '').trim() === objectId && Boolean(payload?.post_id));
      // A readable media object is not proof that its Page post has gone live.
      if (!samePagePost || !receiptMatches) continue;
      if (payload.is_hidden === true || payload.is_published === false) {
        hiddenPost = hiddenPost || normalized;
        continue;
      }
      if (payload.is_published !== true) continue;
      return { ok: true, payload: { ...normalized, id: canonicalId, post_id: canonicalId } };
    }

    const publishAtMs = getSlotPublishTimestamp(slot);
    const since = Math.max(0, Math.floor((publishAtMs - 30 * 60_000) / 1000));
    const message = String(queueItem.text || '').trim();
    const scheduledIds = new Set(candidatePostIds);
    const strongMatches = new Map();
    const captionMatches = new Map();
    let incomplete = false;
    const options = { pageId, accessToken: token, fields: POST_LOOKUP_FIELDS, limit: 50, maxPages: 4, since, graphVersion };
    for (const [reader, publishedEdge] of [
      [oauthClient.fetchScheduledPosts, false],
      [oauthClient.fetchPublishedPosts, true],
      [oauthClient.fetchPagePosts, false]
    ]) {
      const edgePayload = await read(() => reader(options));
      if (!Array.isArray(edgePayload?.data)) {
        incomplete = true;
        continue;
      }
      incomplete ||= Boolean(edgePayload.scanIncomplete || edgePayload.paging?.next);
      for (const rawPost of edgePayload.data) {
        const post = normalizeMetaPostPayload(rawPost);
        if (!post.id.startsWith(`${pageId}_`) || post.id.length <= String(pageId).length + 1) continue;
        const identityMatches = scheduledIds.has(post.id) || scheduledIds.has(post.post_id) ||
          (Array.isArray(post.attachments?.data) && post.attachments.data.some((attachment) =>
            scheduledIds.has(String(attachment?.target?.id || '').trim())));
        if (post.is_published === false || post.is_hidden === true) {
          if (identityMatches) hiddenPost = hiddenPost || post;
          continue;
        }
        // Only the published_posts edge itself supplies publication provenance.
        if (!publishedEdge && post.is_published !== true) continue;
        if (identityMatches) strongMatches.set(post.id, post);
        const createdAt = Date.parse(post.created_time || '');
        // Caption recovery is only evidence when no authoritative receipt exists.
        if (!scheduledIds.size && message && post.message === message && Number.isFinite(createdAt) && Number.isFinite(publishAtMs) &&
          Math.abs(createdAt - publishAtMs) <= 30 * 60_000) captionMatches.set(post.id, post);
      }
    }
    const matches = strongMatches.size ? strongMatches : captionMatches;
    if (matches.size > 1) {
      return { ok: false, error: 'Multiple Facebook posts match this scheduled item. Publication remains unconfirmed.' };
    }
    if (matches.size === 1 && (strongMatches.size || !incomplete)) {
      const match = matches.values().next().value;
      return { ok: true, payload: { ...match, post_id: match.post_id || match.id } };
    }
    if (hiddenPost?.id) {
      return { ok: false, error: 'Facebook created the scheduled post, but it is still hidden on the Page timeline.' };
    }
    if (failures.length) {
      const category = failures.map((error) => {
        const status = Number(error?.statusCode) || 0;
        const code = Number(error?.graphCode) || 0;
        if (code === 190 || status === 401) return 'connection';
        if ([10, 200].includes(code) || status === 403) return 'permission';
        if ([4, 17, 32, 613].includes(code) || status === 429) return 'rate';
        if (error?.isTransient || status >= 500 || code === 2 || !status) return 'temporary';
        return 'unavailable';
      });
      const detail = category.includes('connection') ? 'the Facebook connection needs renewal' :
        category.includes('permission') ? 'Facebook denied access to post details' :
        category.includes('rate') ? 'Facebook limited post lookup requests' :
        category.includes('temporary') ? 'a temporary network or Facebook error interrupted the lookup' :
        'Facebook did not make the requested post details accessible';
      return { ok: false, error: `Publication could not be confirmed because ${detail}. This does not establish that the post is missing.` };
    }
    if (incomplete) {
      return { ok: false, error: 'Facebook post lookup reached its scan limit or returned incomplete data. Publication remains unconfirmed.' };
    }
    return { ok: false, error: 'Facebook has not exposed a matching live Page post in the checked results yet.' };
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
    const hostedClient = await this._getHostedCommentClient().catch(() => null);
    let processed = 0;
    for (const item of this.rendererState.queueItems) {
      if (!this._shouldRetryFirstComment(item)) {
        continue;
      }
      const hostedStatus = String(item.hostedCommentStatus || '').trim();
      if (hostedClient &&
        this._shouldManageHostedComment(item) &&
        !['desktop-fallback-completed', 'failed-needs-attention', 'reconnect-required'].includes(hostedStatus)) {
        continue;
      }
      const token = this.pageTokens.get(item.pageId);
      if (!shouldUseLivePublish({ token })) {
        this._scheduleFirstCommentRetry(item, new Error('No live Page token available. Reconnect Meta before Omelette can add the promo comment.'), 30);
        processed += 1;
        continue;
      }
      let target = '';
      try {
        target = item.publishedPostId || item.publishedObjectId;
        if (!target) {
          throw new Error('Facebook has not exposed a live post ID for this first comment yet.');
        }
        const existingComment = await this._findExistingFirstComment(item, target, token);
        if (existingComment) {
          this._applyPublishedFirstComment(item, existingComment, target);
          processed += 1;
          continue;
        }
        stateStore.assertStorageHealthy();
        const commentResult = await oauthClient.createComment({ beforeDispatch: stateStore.assertStorageHealthy,
          objectId: target,
          accessToken: token,
          message: item.firstComment
        });
        const commentId = String(commentResult.id || '').trim();
        const confirmed = await this._confirmPublishedComment({
          item,
          token,
          objectId: target,
          commentId
        });
        if (!confirmed?.id) {
          throw new Error('Facebook has not exposed the new first comment for verification yet.');
        }
        this._applyPublishedFirstComment(item, confirmed, target);
      } catch (error) {
        if (error?.code === 'OMELETTE_STATE_DURABILITY_UNCERTAIN') throw error;
        if (target && isAmbiguousCommentError(error)) {
          const existingComment = await this._findExistingFirstComment(item, target, token).catch(() => null);
          if (existingComment) {
            this._applyPublishedFirstComment(item, existingComment, target);
            processed += 1;
            continue;
          }
        }
        this._scheduleFirstCommentRetry(item, error);
      }
      processed += 1;
    }
    return processed;
  }

  async _processHostedCommentJobs() {
    return this._syncHostedCommentJobs();
  }

  async _findExistingFirstComment(item, target, token) {
    const payload = await oauthClient.fetchComments({
      objectId: target,
      accessToken: token,
      fields: COMMENT_LOOKUP_FIELDS,
      limit: 50,
      order: 'reverse_chronological',
      filter: 'stream'
    });
    const comments = normalizeEdgeItems(payload);
    return comments.find((comment) =>
      matchesExactPageComment(comment, item, this._firstCommentPublishedAfterMs(item))
    ) || null;
  }

  _applyPublishedFirstComment(item, comment, target) {
    item.publishedCommentId = String(comment?.id || item.publishedCommentId || '');
    item.firstCommentStatus = 'published';
    item.firstCommentRetryCount = 0;
    item.nextFirstCommentRetryAt = '';
    item.lastFirstCommentAttemptAt = new Date().toISOString();
    item.firstCommentLastTargets = [target];
    item.firstCommentLastError = '';
    item.errorMessage = '';
    if (item.hostedCommentStatus !== 'completed') {
      item.hostedCommentStatus = 'desktop-fallback-completed';
      item.hostedCommentUpdatedAt = item.lastFirstCommentAttemptAt;
      item.hostedCommentLastError = '';
    }
  }

  _scheduleFirstCommentRetry(item, error, retryMinutesOverride = null) {
    const retryCount = (item.firstCommentRetryCount || 0) + 1;
    const retryMinutes = retryMinutesOverride || COMMENT_RETRY_BACKOFF_MINUTES[retryCount - 1] || 30;
    item.firstCommentStatus = 'retrying';
    item.firstCommentRetryCount = retryCount;
    item.nextFirstCommentRetryAt = new Date(Date.now() + retryMinutes * 60_000).toISOString();
    item.lastFirstCommentAttemptAt = new Date().toISOString();
    item.firstCommentLastError = error?.message || String(error);
    item.errorMessage = `First comment failed. Retrying in ${retryMinutes} minute${retryMinutes === 1 ? '' : 's'}.`;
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
    const hostedStatus = String(item.hostedCommentStatus || '');
    const desktopStatuses = new Set(['', 'none', 'pending-registration', 'desktop-fallback', 'unsupported-media']);
    if (item.facebookScheduledAt && !desktopStatuses.has(hostedStatus)) {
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
