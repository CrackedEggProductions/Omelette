const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  formatLocalDateKeyForDisplay,
  localDateKeyForTimestamp,
  shouldUseLivePublish
} = require('../src/backend/publish-policy');

test('publish policy finds an existing same-day category publish', () => {
  const queueItems = [
    {
      id: 'post-1',
      pageId: 'page-1',
      categoryId: 'cat-1',
      status: 'published',
      publishedPostId: 'fb-1',
      publishedAt: '2026-03-30T09:15:00+13:00'
    },
    {
      id: 'post-2',
      pageId: 'page-1',
      categoryId: 'cat-1',
      status: 'queued',
      publishedAt: ''
    }
  ];

  const existing = findCategoryPublishForDay(queueItems, {
    pageId: 'page-1',
    categoryId: 'cat-1',
    excludeQueueItemId: 'post-2',
    date: '2026-03-30T18:00:00+13:00'
  });

  assert.equal(existing.id, 'post-1');
  assert.match(buildCategoryPublishConflictMessage(existing), /already published on/i);
});

test('publish policy uses simulation unless onboarding and token state allow live publishing', () => {
  assert.equal(shouldUseLivePublish({ onboardingDisabled: true, token: 'abc' }), false);
  assert.equal(shouldUseLivePublish({ onboardingDisabled: false, token: '' }), false);
  assert.equal(shouldUseLivePublish({ onboardingDisabled: false, token: 'abc' }), true);
});

test('publish policy date helpers stay stable for local day comparisons', () => {
  assert.equal(localDateKeyForTimestamp('2026-03-30T18:00:00+13:00'), '2026-03-30');
  assert.match(formatLocalDateKeyForDisplay('2026-03-30'), /2026/);
});
