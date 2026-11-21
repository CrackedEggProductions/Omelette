const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  buildArchiveFileName,
  buildScheduledArchiveBaseName,
  hasScheduledArchiveContext,
  sanitizeFileNameSegment
} = require('../src/shared/archive-file-naming');

test('archive filename uses scheduled date, Page name, and localized time slot', (context) => {
  context.mock.method(Date.prototype, 'toLocaleTimeString', function (locales, options) {
    assert.deepEqual(locales, []);
    assert.deepEqual(options, { hour: 'numeric', minute: '2-digit' });
    assert.equal(this.getHours(), 14);
    assert.equal(this.getMinutes(), 30);
    return '14:30';
  });
  const fileName = buildArchiveFileName('C:\\Source\\photo.jpg', {
    pageName: 'Cracked Egg Productions, LLC',
    scheduledAt: new Date(2026, 8, 5, 14, 30, 0, 0).toISOString()
  }, { pathApi: path.win32 });

  assert.equal(fileName, '2026-09-05 - Cracked Egg Productions, LLC - 14-30.jpg');
});

test('archive filename adds sequence numbers for scheduled multi-image posts', () => {
  const context = {
    pageName: 'Cracked Egg Productions, LLC',
    scheduledAt: new Date(2026, 8, 5, 9, 0, 0, 0).toISOString(),
    timeSlot: '9:00 AM'
  };

  assert.equal(
    buildArchiveFileName('C:\\Source\\one.png', context, { index: 0, totalCount: 2, pathApi: path.win32 }),
    '2026-09-05 - Cracked Egg Productions, LLC - 9 00 AM - 01.png'
  );
  assert.equal(
    buildArchiveFileName('C:\\Source\\two.png', context, { index: 1, totalCount: 2, pathApi: path.win32 }),
    '2026-09-05 - Cracked Egg Productions, LLC - 9 00 AM - 02.png'
  );
});

test('archive filename sanitizes Page and slot segments for Windows paths', () => {
  assert.equal(sanitizeFileNameSegment('  Page: One / Test?  ', 'Fallback'), 'Page One Test');
  assert.equal(sanitizeFileNameSegment('CON', 'Fallback'), 'Fallback');
  assert.equal(
    buildScheduledArchiveBaseName({
      pageName: 'A <Bad> Page',
      scheduledAt: new Date(2026, 8, 5, 18, 5, 0, 0).toISOString(),
      timeSlot: 'Prime:Slot'
    }),
    '2026-09-05 - A Bad Page - Prime Slot'
  );
});

test('archive filename keeps legacy timestamp naming without scheduled context', () => {
  assert.equal(hasScheduledArchiveContext({ pageName: 'Page Only' }), false);
  assert.match(
    buildArchiveFileName('C:\\Source\\photo.jpg', { pageName: 'Page Only' }, { pathApi: path.win32 }),
    /^photo-\d{4}-\d{2}-\d{2}T.*Z\.jpg$/
  );
});

test('archive filenames preserve POSIX basenames and extensions', () => {
  assert.match(
    buildArchiveFileName('/home/ro/Pictures/photo.jpg', {}, { pathApi: path.posix }),
    /^photo-\d{4}-\d{2}-\d{2}T.*Z\.jpg$/
  );
  assert.equal(
    buildArchiveFileName('/home/ro/Pictures/photo.png', {
      pageName: 'Page One',
      scheduledAt: new Date(2026, 8, 5, 14, 30).toISOString(),
      timeSlot: 'Afternoon'
    }, { pathApi: path.posix }),
    '2026-09-05 - Page One - Afternoon.png'
  );
});
