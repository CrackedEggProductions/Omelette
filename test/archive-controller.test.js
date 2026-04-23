const test = require('node:test');
const assert = require('node:assert/strict');

const { createArchiveController } = require('../src/archive-controller');

function createElement(overrides = {}) {
  return {
    checked: false,
    value: '',
    ...overrides
  };
}

function createArchiveControllerHarness(overrides = {}) {
  const messages = [];
  const elements = {
    archiveSettingsEnabled: createElement(),
    settingsArchiveEnabled: createElement(),
    settingsArchiveDirectory: createElement(),
    archiveSettingsDirectory: createElement()
  };
  const state = {
    archiveInfo: {},
    data: {
      settings: {
        archive: {
          enabled: false,
          profile: 'advanced',
          transferMode: 'copy',
          customDirectory: '',
          autoClearDays: 0,
          lastAutoClearAt: ''
        }
      }
    }
  };
  const counts = {
    persist: 0,
    render: 0,
    renderArchivePanel: 0,
    renderSettings: 0
  };
  const windowObject = {
    confirm: () => true,
    schedulerApi: {},
    archiveApi: {},
    ...(overrides.windowObject || {})
  };
  const archiveUi = {
    closeSettings() {
      counts.closed = (counts.closed || 0) + 1;
    },
    readModalArchive() {
      return {
        enabled: true,
        profile: 'advanced',
        transferMode: 'move',
        customDirectory: 'C:\\Archive',
        autoClearDays: 6,
        lastAutoClearAt: state.data.settings.archive.lastAutoClearAt || ''
      };
    },
    setModalStatus(message) {
      counts.modalStatus = message;
    },
    ...(overrides.archiveUi || {})
  };
  const controller = createArchiveController({
    archiveUi,
    elements: { ...elements, ...(overrides.elements || {}) },
    getArchiveSettings: overrides.getArchiveSettings || (() => state.data.settings.archive),
    persist: overrides.persist || (async () => {
      counts.persist += 1;
    }),
    render: overrides.render || (() => {
      counts.render += 1;
    }),
    renderArchivePanel: overrides.renderArchivePanel || (() => {
      counts.renderArchivePanel += 1;
    }),
    renderSettings: overrides.renderSettings || (() => {
      counts.renderSettings += 1;
    }),
    setStatusMessage: overrides.setStatusMessage || ((message) => {
      messages.push(message);
    }),
    state,
    windowObject
  });

  return {
    archiveUi,
    controller,
    counts,
    elements,
    messages,
    state
  };
}

test('archive controller falls back to local archive settings when bridge info is unavailable', async () => {
  const { controller, state } = createArchiveControllerHarness({
    getArchiveSettings: () => ({
      enabled: true,
      profile: 'advanced',
      transferMode: 'move',
      customDirectory: 'C:\\Archive',
      autoClearDays: 4,
      lastAutoClearAt: ''
    })
  });

  await controller.refreshInfo();

  assert.deepEqual(state.archiveInfo, {
    enabled: true,
    profile: 'advanced',
    transferMode: 'move',
    customDirectory: 'C:\\Archive',
    autoClearDays: 4,
    lastAutoClearAt: '',
    mode: 'move',
    directory: 'C:\\Archive',
    fileCount: 0,
    totalBytes: 0
  });
});

test('archive controller syncs auto-clear timestamps and can persist them later', async () => {
  const { controller, counts, state } = createArchiveControllerHarness();

  controller.syncInfo({
    directory: 'C:\\Archive',
    fileCount: 2,
    totalBytes: 512,
    lastAutoClearAt: '2026-04-04T00:00:00.000Z'
  }, true);

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(state.data.settings.archive.lastAutoClearAt, '2026-04-04T00:00:00.000Z');
  assert.equal(counts.persist, 1);
});

test('archive controller applyEnabled updates state, refreshes archive info, and mirrors checkboxes', async () => {
  const { controller, elements, messages, state } = createArchiveControllerHarness({
    windowObject: {
      schedulerApi: {
        getArchiveInfo: async () => ({
          enabled: true,
          profile: 'advanced',
          mode: 'copy',
          directory: 'C:\\Users\\roche\\AppData\\Roaming\\Omelette\\Archive',
          fileCount: 3,
          totalBytes: 1024
        })
      }
    }
  });

  await controller.applyEnabled(true, 'panel');

  assert.equal(state.data.settings.archive.enabled, true);
  assert.equal(state.archiveInfo.fileCount, 3);
  assert.equal(elements.archiveSettingsEnabled.checked, true);
  assert.equal(elements.settingsArchiveEnabled.checked, true);
  assert.equal(messages.at(-1), 'Archive mode enabled.');
});

test('archive controller saves modal settings and closes the modal after refresh', async () => {
  const { controller, counts, messages, state } = createArchiveControllerHarness({
    windowObject: {
      schedulerApi: {
        getArchiveInfo: async () => ({
          enabled: true,
          profile: 'advanced',
          mode: 'move',
          directory: 'C:\\Archive',
          fileCount: 5,
          totalBytes: 2048
        })
      }
    }
  });

  await controller.saveSettings();

  assert.equal(state.data.settings.archive.profile, 'advanced');
  assert.equal(state.archiveInfo.fileCount, 5);
  assert.equal(counts.render, 1);
  assert.equal(counts.renderSettings, 1);
  assert.equal(counts.closed, 1);
  assert.equal(messages.at(-1), 'Archive settings saved.');
});
