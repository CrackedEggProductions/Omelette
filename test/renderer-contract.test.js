const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appSource = fs.readFileSync(path.resolve(__dirname, '../src/app.js'), 'utf8');
const htmlSource = fs.readFileSync(path.resolve(__dirname, '../src/index.html'), 'utf8');
const stylesSource = fs.readFileSync(path.resolve(__dirname, '../src/styles.css'), 'utf8');

function htmlIds() {
  return new Set([...htmlSource.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]));
}

test('calendar reloads cloud status within a minute throughout the hour', () => {
  const source = appSource.slice(appSource.indexOf('function millisecondsUntilNextScheduleRefresh('),
    appSource.indexOf('function isElementVisible('));
  const delayUntilRefresh = require('node:vm').runInNewContext(`(${source.trim()})`);
  for (const minute of [0, 1, 17, 29, 30, 45, 59]) {
    for (const second of [0, 30, 59]) {
      const delay = delayUntilRefresh(new Date(2026, 8, 7, 10, minute, second));
      assert.ok(delay >= 1000 && delay <= 60500, `Refresh delayed ${delay}ms at ${minute}:${second}`);
    }
  }
});

test('renderer keeps the critical scheduler controls wired to real DOM elements', () => {
  const ids = htmlIds();
  const criticalIds = [
    'comment-generator-toolbar-button',
    'post-now-toolbar-button',
    'theme-toggle-button',
    'open-settings-button',
    'queue-form',
    'queue-text',
    'queue-first-comment',
    'month-view',
    'week-view',
    'post-editor-form',
    'post-editor-text'
  ];

  criticalIds.forEach((id) => {
    assert.equal(ids.has(id), true, `Missing renderer element #${id}`);
    assert.match(appSource, new RegExp(`querySelector\\(["']#${id}["']\\)`));
  });
});

test('removed screens and Story controls do not return to the renderer', () => {
  const activeFeaturePattern = /metrics-screen|reply-manager|queue-story-enabled|post-editor-story-enabled|story-default-toggle/i;
  assert.doesNotMatch(htmlSource, activeFeaturePattern);
  assert.doesNotMatch(stylesSource, activeFeaturePattern);
  assert.doesNotMatch(appSource, /queueStoryEnabled|postEditorStoryEnabled|renderMetrics|openReplyManager/);
});

test('video post type is not selectable in the composer or editor', () => {
  assert.doesNotMatch(htmlSource, /<option\s+value=["']video["']/i);
});

test('comment generator controller loads before the renderer entry point', () => {
  const controllerScript = '<script src="./comment-generator-controller.js"></script>';
  const appScript = '<script src="./app.js"></script>';

  assert.ok(htmlSource.includes(controllerScript));
  assert.ok(htmlSource.indexOf(controllerScript) < htmlSource.indexOf(appScript));
  assert.match(appSource, /OmeletteCommentGeneratorController\?\.createCommentGeneratorController/);
  assert.match(appSource, /commentGeneratorController\.bindEvents\(\)/);
  assert.doesNotMatch(appSource, /function renderCommentFields|function onCommentGeneratorListClick/);
});

test('calendar utilities load before the renderer entry point', () => {
  const calendarScript = '<script src="./calendar-utils.js"></script>';
  const appScript = '<script src="./app.js"></script>';

  assert.ok(htmlSource.includes(calendarScript));
  assert.ok(htmlSource.indexOf(calendarScript) < htmlSource.indexOf(appScript));
  assert.match(appSource, /window\.OmeletteCalendarUtils/);
  assert.doesNotMatch(appSource, /function startOfMonth|function startOfWeek|function toDateKey/);
});

test('calendar view loads after its utilities and before the renderer entry point', () => {
  const calendarUtilsScript = '<script src="./calendar-utils.js"></script>';
  const calendarViewScript = '<script src="./calendar-view.js"></script>';
  const appScript = '<script src="./app.js"></script>';

  assert.ok(htmlSource.includes(calendarViewScript));
  assert.ok(htmlSource.indexOf(calendarUtilsScript) < htmlSource.indexOf(calendarViewScript));
  assert.ok(htmlSource.indexOf(calendarViewScript) < htmlSource.indexOf(appScript));
  assert.match(appSource, /OmeletteCalendarView\?\.createCalendarView/);
  assert.doesNotMatch(appSource, /function renderMonthView|function renderWeekView|function renderSlotSnippet/);
});

test('media preview module loads before the renderer entry point', () => {
  const mediaScript = '<script src="./media-preview.js"></script>';
  const appScript = '<script src="./app.js"></script>';

  assert.ok(htmlSource.includes(mediaScript));
  assert.ok(htmlSource.indexOf(mediaScript) < htmlSource.indexOf(appScript));
  assert.match(appSource, /window\.OmeletteMediaPreview/);
  assert.doesNotMatch(appSource, /function normalizeMediaPathList|function renderMediaCollectionInto|function toFileUrl/);
});

test('calendar slot composer persists an explicit slot assignment', () => {
  assert.match(appSource, /composerSlotId:\s*""/);
  assert.match(appSource, /openQueueComposer\(slot\.categoryId,\s*slot\.id\)/);
  assert.match(appSource, /assignedSlotId:\s*targetSlot\?\.id/);
  assert.match(appSource, /assignedScheduledAt:\s*targetSlot\?\.scheduledAt/);
  assert.match(appSource, /action:\s*"create-item",\s*id:\s*payload\.id,\s*updates:\s*payload/);
});

test('composer archive calls include scheduled Page context when a slot is selected', () => {
  assert.match(appSource, /function buildDraftArchiveContext\(pageId,\s*scheduledAt\)/);
  assert.match(appSource, /archiveMedia\(sourcePaths,\s*\{\s*\.\.\.archiveSettings,\s*preserveSource\s*\},\s*archiveContext\)/);
  assert.match(appSource, /archiveDraftMediaForSubmit\(buildDraftArchiveContext\(\s*pageId,\s*targetSlot\?\.scheduledAt \|\| existing\?\.assignedScheduledAt/);
});

test('renderer labels cloud ownership and disables competing post actions', () => {
  assert.equal(htmlIds().has('settings-hosted-publishing-enabled'), true);
  assert.match(appSource, /function isCloudOwnedPost/);
  assert.match(appSource, /Cloud armed \| Safe to close/);
  assert.match(appSource, /const canPublishNow = !cloudOwned/);
  assert.match(appSource, /const canModifyItem = !cloudOwned/);
  assert.match(appSource, /data-action="cancel-cloud"/);
  assert.match(appSource, /data-action="refresh-cloud"/);
  assert.match(appSource, /data-action="reconnect-cloud"/);
  assert.match(appSource, /schedulerApi\.cancelHostedPost/);
  assert.match(appSource, /schedulerApi\.refreshHostedPost/);
  assert.match(appSource, /onHostedPublishingToggle/);
});
