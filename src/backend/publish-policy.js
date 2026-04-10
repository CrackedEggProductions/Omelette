function localDateKeyForTimestamp(value) {
  const timestamp = value instanceof Date ? value.getTime() : Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return '';
  }
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-');
}

function formatLocalDateKeyForDisplay(dateKey) {
  if (!dateKey) {
    return 'today';
  }
  const [year, month, day] = dateKey.split('-').map(Number);
  if (!year || !month || !day) {
    return dateKey;
  }
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });
}

function hasPublishedPost(item = {}) {
  return Boolean(item.publishedPostId || item.publishedObjectId);
}

function findCategoryPublishForDay(queueItems = [], { pageId, categoryId, excludeQueueItemId = '', date = Date.now() } = {}) {
  const targetDateKey = localDateKeyForTimestamp(date);
  if (!targetDateKey) {
    return null;
  }
  return queueItems.find((item) =>
    item.id !== excludeQueueItemId &&
    item.pageId === pageId &&
    item.categoryId === categoryId &&
    item.status === 'published' &&
    hasPublishedPost(item) &&
    localDateKeyForTimestamp(item.publishedAt) === targetDateKey
  ) || null;
}

function buildCategoryPublishConflictMessage(existingPublish) {
  const publishedDate = formatLocalDateKeyForDisplay(localDateKeyForTimestamp(existingPublish?.publishedAt));
  return `Category already published on ${publishedDate}. Omlette will not publish more than once per day for that category.`;
}

function shouldUseLivePublish({ onboardingDisabled, token } = {}) {
  return !onboardingDisabled && Boolean(token);
}

module.exports = {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  formatLocalDateKeyForDisplay,
  hasPublishedPost,
  localDateKeyForTimestamp,
  shouldUseLivePublish
};
