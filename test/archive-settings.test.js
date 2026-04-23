const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildArchiveRuntimeSettings,
  createDefaultArchiveSettings,
  normalizeArchiveSettings
} = require('../src/shared/archive-settings');

test('archive settings normalize legacy archive fields into the current shape', () => {
  const normalized = normalizeArchiveSettings({
    enabled: 'yes',
    mode: 'move',
    directory: '  C:\\Archive  ',
    autoClearDays: '6'
  });

  assert.deepEqual(normalized, {
    enabled: true,
    profile: 'advanced',
    transferMode: 'move',
    customDirectory: 'C:\\Archive',
    autoClearDays: 6,
    lastAutoClearAt: ''
  });
});

test('archive settings normalize legacy basic-mode data into the single supported mode', () => {
  const normalized = normalizeArchiveSettings({
    enabled: true,
    profile: 'basic',
    transferMode: 'move',
    directory: 'C:\\Archive',
    autoClearDays: 12
  });

  assert.deepEqual(normalized, {
    ...createDefaultArchiveSettings(),
    enabled: true,
    transferMode: 'move',
    customDirectory: 'C:\\Archive',
    autoClearDays: 12
  });
});

test('archive runtime settings fall back to the runtime archive directory when no custom folder is set', () => {
  const runtime = buildArchiveRuntimeSettings({
    enabled: true,
    profile: 'advanced',
    customDirectory: ''
  }, 'C:\\Users\\roche\\AppData\\Roaming\\Omelette\\Archive');

  assert.equal(runtime.mode, 'copy');
  assert.equal(runtime.directory, 'C:\\Users\\roche\\AppData\\Roaming\\Omelette\\Archive');
});
