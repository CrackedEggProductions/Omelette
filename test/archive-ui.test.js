const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createArchiveUi,
  formatBytes,
  serializeArchiveSettings
} = require('../src/archive-ui');

function createClassList(initial = []) {
  const values = new Set(initial);
  return {
    add(name) {
      values.add(name);
    },
    contains(name) {
      return values.has(name);
    },
    remove(name) {
      values.delete(name);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (values.has(name)) {
          values.delete(name);
          return false;
        }
        values.add(name);
        return true;
      }
      if (force) {
        values.add(name);
        return true;
      }
      values.delete(name);
      return false;
    }
  };
}

function createElement(overrides = {}) {
  return {
    checked: false,
    classList: createClassList(overrides.classNames || []),
    dataset: {},
    disabled: false,
    textContent: '',
    value: '',
    focus() {
      this.focused = true;
    },
    ...overrides
  };
}

function createArchiveElements() {
  return {
    settingsArchiveEnabled: createElement(),
    settingsArchiveMode: createElement(),
    settingsArchiveTransferMode: createElement(),
    settingsArchiveDirectory: createElement(),
    settingsArchiveChooseDirectory: createElement(),
    settingsArchiveAutoClearDays: createElement(),
    settingsArchiveTransferRow: createElement(),
    settingsArchiveDirectoryRow: createElement(),
    settingsArchiveChooseRow: createElement(),
    settingsArchiveAutoClearRow: createElement(),
    settingsArchiveBasicNote: createElement(),
    settingsArchiveAdvancedNote: createElement(),
    archiveSettingsModal: createElement({ classNames: ['hidden'] }),
    archiveSettingsEnabled: createElement(),
    archiveSettingsMode: createElement(),
    archiveSettingsTransferMode: createElement(),
    archiveSettingsDirectory: createElement(),
    archiveSettingsChooseDirectory: createElement(),
    archiveSettingsStatus: createElement({ classNames: ['hidden'] }),
    archiveSettingsAutoClearDays: createElement(),
    archiveSettingsTransferRow: createElement(),
    archiveSettingsDirectoryRow: createElement(),
    archiveSettingsChooseRow: createElement(),
    archiveSettingsAutoClearRow: createElement(),
    archiveSettingsBasicNote: createElement(),
    archiveSettingsAdvancedNote: createElement(),
    archiveEnableButton: createElement(),
    archiveDisableButton: createElement(),
    archiveClearButton: createElement(),
    archiveModeIndicator: createElement(),
    archiveSummary: createElement(),
    archiveDirectory: createElement(),
    archiveFileCount: createElement(),
    archiveSize: createElement()
  };
}

test('archive ui serializes archive form values into the single supported mode', () => {
  const previousArchive = { lastAutoClearAt: '2026-04-01T00:00:00.000Z' };

  assert.deepEqual(serializeArchiveSettings({
    enabled: true,
    transferMode: 'move',
    directory: '  C:\\Archive  ',
    autoClearDays: '6'
  }, previousArchive), {
    enabled: true,
    profile: 'advanced',
    transferMode: 'move',
    customDirectory: 'C:\\Archive',
    autoClearDays: 6,
    lastAutoClearAt: '2026-04-01T00:00:00.000Z'
  });

  assert.deepEqual(serializeArchiveSettings({
    enabled: false,
    transferMode: 'move',
    directory: 'C:\\Archive',
    autoClearDays: '9'
  }, previousArchive), {
    enabled: false,
    profile: 'advanced',
    transferMode: 'move',
    customDirectory: 'C:\\Archive',
    autoClearDays: 9,
    lastAutoClearAt: '2026-04-01T00:00:00.000Z'
  });
});

test('archive ui renders the simplified archive options modal', () => {
  const elements = createArchiveElements();
  const state = {
    archiveInfo: {},
    data: {
      settings: {
        archive: {
          enabled: true,
          profile: 'advanced',
          transferMode: 'move',
          customDirectory: 'C:\\Archive',
          autoClearDays: 7,
          lastAutoClearAt: ''
        }
      }
    }
  };
  const archiveUi = createArchiveUi({
    elements,
    getArchiveSettings: () => state.data.settings.archive,
    requestFrame: (callback) => callback(),
    state
  });

  archiveUi.renderSettingsState();

  assert.equal(elements.settingsArchiveTransferMode.value, 'move');
  assert.equal(elements.settingsArchiveDirectory.value, 'C:\\Archive');
  assert.equal(elements.settingsArchiveAutoClearDays.value, '7');

  archiveUi.openSettings();

  assert.equal(elements.archiveSettingsModal.classList.contains('hidden'), false);
  assert.equal(elements.archiveSettingsTransferMode.value, 'move');
  assert.equal(elements.archiveSettingsDirectory.value, 'C:\\Archive');
  assert.equal(elements.archiveSettingsAutoClearDays.value, '7');
  assert.equal(elements.archiveSettingsTransferMode.focused, true);
});

test('archive ui renders archive panel summary from current state', () => {
  const elements = createArchiveElements();
  const state = {
    archiveInfo: {
      directory: 'C:\\Archive',
      fileCount: 3,
      totalBytes: 1536
    },
    data: {
      settings: {
        archive: {
          enabled: true,
          profile: 'advanced',
          transferMode: 'copy',
          customDirectory: 'C:\\Archive',
          autoClearDays: 5,
          lastAutoClearAt: ''
        }
      }
    }
  };
  const archiveUi = createArchiveUi({
    elements,
    getArchiveSettings: () => state.data.settings.archive,
    state
  });

  archiveUi.renderPanel();

  assert.equal(elements.archiveEnableButton.textContent, 'Enabled');
  assert.equal(elements.archiveDisableButton.textContent, 'Disable');
  assert.equal(elements.archiveClearButton.disabled, false);
  assert.equal(elements.archiveDirectory.textContent, 'Archive folder: C:\\Archive');
  assert.equal(elements.archiveFileCount.textContent, '3 files');
  assert.equal(elements.archiveSize.textContent, '1.5 KB');
});

test('archive ui byte formatting keeps small and larger sizes readable', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(900), '900 B');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(10 * 1024 * 1024), '10 MB');
});
