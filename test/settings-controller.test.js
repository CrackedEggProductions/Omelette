const test = require('node:test');
const assert = require('node:assert/strict');

const { createSettingsController } = require('../src/settings-controller');

function createElement(overrides = {}) {
  const classes = new Set();
  return {
    checked: false,
    textContent: '',
    innerHTML: '',
    value: '',
    classList: {
      add: (...tokens) => tokens.forEach((token) => classes.add(token)),
      remove: (...tokens) => tokens.forEach((token) => classes.delete(token)),
      toggle: (token, force) => {
        if (force === undefined) {
          if (classes.has(token)) {
            classes.delete(token);
            return false;
          }
          classes.add(token);
          return true;
        }
        if (force) {
          classes.add(token);
          return true;
        }
        classes.delete(token);
        return false;
      },
      contains: (token) => classes.has(token)
    },
    ...overrides
  };
}

function createSettingsHarness(overrides = {}) {
  const counts = {
    persist: 0,
    render: 0,
    renderArchivePanel: 0,
    renderPageStatusBanner: 0
  };
  const archiveCalls = {
    refresh: 0,
    sync: 0
  };
  const elements = {
    settingsToken: createElement(),
    settingsAppId: createElement(),
    settingsAppSecret: createElement(),
    settingsRedirectUri: createElement(),
    connectionStatus: createElement(),
    onboardingStatus: createElement(),
    onboardingWizardSummary: createElement(),
    onboardingStepList: createElement(),
    onboardingDiagnosticsBody: createElement(),
    onboardingPageSelection: createElement(),
    onboardingPageList: createElement(),
    bannerStatusMessage: createElement(),
    ...(overrides.elements || {})
  };
  const state = {
    data: {
      settings: {
        systemUserToken: '',
        appId: '',
        appSecret: '',
        redirectUri: '',
        defaultPageId: '',
        pages: [],
        archive: {
          enabled: false,
          profile: 'advanced',
          transferMode: 'copy',
          customDirectory: '',
          autoClearDays: 0,
          lastAutoClearAt: ''
        }
      }
    },
    archiveInfo: {},
    pageStatuses: new Map(),
    onboardingWizard: {
      availablePages: [],
      selectedPageIds: [],
      defaultPageId: '',
      statuses: []
    }
  };
  const archiveUi = {
    readSettingsFormArchive() {
      return {
        enabled: true,
        profile: 'advanced',
        transferMode: 'move',
        customDirectory: 'C:\\Archive',
        autoClearDays: 5,
        lastAutoClearAt: ''
      };
    },
    ...(overrides.archiveUi || {})
  };
  const archiveController = {
    async refreshInfo() {
      archiveCalls.refresh += 1;
    },
    syncInfo() {
      archiveCalls.sync += 1;
    },
    ...(overrides.archiveController || {})
  };
  const windowObject = {
    schedulerApi: {
      onboarding: {
        configure: async () => {},
        startWizard: async () => ({ ok: true, pages: [] }),
        fetchPages: async () => [],
        saveSelection: async () => ({ ok: true, pages: [], statuses: [] }),
        getConfig: async () => ({
          systemUserToken: 'stored-token',
          appId: 'stored-app-id',
          appSecret: 'stored-secret',
          redirectUri: 'https://stored-redirect'
        }),
        getDiagnostics: async () => ({
          appConfigured: true,
          hasUserToken: true,
          userTokenIsLongLived: true,
          userTokenExpiresAt: null,
          grantedScopes: ['pages_manage_posts'],
          storageMode: 'plain-fallback',
          pageCount: 0,
          defaultPageId: ''
        })
      },
      testAllConnections: async () => ({ results: [], pages: [], mode: '' })
    },
    ...(overrides.windowObject || {})
  };
  const controller = createSettingsController({
    archiveController,
    archiveUi,
    elements,
    persist: overrides.persist || (async () => {
      counts.persist += 1;
    }),
    render: overrides.render || (() => {
      counts.render += 1;
    }),
    renderArchivePanel: overrides.renderArchivePanel || (() => {
      counts.renderArchivePanel += 1;
    }),
    renderPageStatusBanner: overrides.renderPageStatusBanner || (() => {
      counts.renderPageStatusBanner += 1;
    }),
    state,
    windowObject
  });

  return {
    archiveCalls,
    controller,
    counts,
    elements,
    state
  };
}

test('settings controller refreshPageStatuses stores page results and defaults', async () => {
  const { controller, counts, elements, state } = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }],
          mode: 'local-only'
        })
      }
    }
  });

  await controller.refreshPageStatuses();

  assert.equal(state.pageStatuses.get('page-1').ok, true);
  assert.equal(state.data.settings.defaultPageId, 'page-1');
  assert.equal(elements.bannerStatusMessage.textContent, 'Local-only mode: live Page validation is currently disabled.');
  assert.equal(counts.renderPageStatusBanner, 1);
  assert.equal(counts.render, 1);
});

test('settings controller submitSettings refreshes onboarding state and page status', async () => {
  const { archiveCalls, controller, counts, elements, state } = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        onboarding: {
          getConfig: async () => ({
            appId: 'stored-app-id',
            redirectUri: 'https://stored-redirect'
          }),
          getDiagnostics: async () => ({
            appConfigured: true,
            hasUserToken: true,
            userTokenIsLongLived: true,
            userTokenExpiresAt: null,
            grantedScopes: ['pages_manage_posts'],
            storageMode: 'plain-fallback',
            pageCount: 1,
            defaultPageId: 'page-1'
          })
        },
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }],
          mode: ''
        })
      }
    }
  });
  await controller.submitSettings({ preventDefault() {} });

  assert.equal(counts.persist, 1);
  assert.equal(archiveCalls.refresh, 0);
  assert.equal(archiveCalls.sync, 0);
  assert.equal(elements.connectionStatus.textContent, 'Settings refreshed.');
  assert.equal(state.data.settings.appId, 'stored-app-id');
  assert.equal(state.data.settings.defaultPageId, 'page-1');
});

test('settings controller testConnection reports local-only page counts', async () => {
  const { controller, counts, elements, state } = createSettingsHarness({
    persist: async () => {
      counts.persist += 1;
    },
    windowObject: {
      schedulerApi: {
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }],
          mode: 'local-only'
        })
      }
    }
  });
  state.data.settings.pages = [{ id: 'page-1', name: 'Main Page' }];

  await controller.testConnection();

  assert.equal(counts.persist, 1);
  assert.equal(elements.connectionStatus.textContent, '1 configured Page loaded in local-only mode.');
  assert.equal(elements.bannerStatusMessage.textContent, 'Local-only mode: live Page validation is currently disabled.');
});

test('settings controller startOnboarding validates credentials and handles success', async () => {
  const missingCreds = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        onboarding: {
          startWizard: async () => ({ ok: false, message: 'Missing App ID or App Secret. Call configureApp or run startWizard with valid credentials.' })
        }
      }
    }
  });
  await missingCreds.controller.startOnboarding();
  assert.equal(missingCreds.elements.onboardingStatus.textContent, 'Missing App ID or App Secret. Call configureApp or run startWizard with valid credentials.');

  const success = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        onboarding: {
          startWizard: async (payload) => {
            assert.deepEqual(payload, {});
            return { ok: true, pages: [{ id: 'page-1', name: 'Main Page' }] };
          }
        },
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }],
          mode: ''
        })
      }
    }
  });

  await success.controller.startOnboarding();

  assert.equal(success.elements.onboardingStatus.textContent, 'Browser onboarding captured 1 Page(s). Review the list below and finish onboarding.');
  assert.equal(success.counts.persist, 1);
  assert.equal(success.state.pageStatuses.get('page-1').ok, true);
});

test('settings controller saves onboarding page selection', async () => {
  const harness = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        onboarding: {
          saveSelection: async ({ pageIds, defaultPageId }) => {
            assert.deepEqual(pageIds, ['page-1']);
            assert.equal(defaultPageId, 'page-1');
            return {
              ok: true,
              pages: [{ id: 'page-1', name: 'Main Page' }],
              statuses: [{ pageId: 'page-1', ok: true, message: 'Page token validated.' }]
            };
          }
        },
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'Page token validated.' }],
          pages: [{ id: 'page-1', name: 'Main Page' }],
          mode: ''
        })
      }
    }
  });
  harness.state.onboardingWizard.availablePages = [{ id: 'page-1', name: 'Main Page' }];
  harness.state.onboardingWizard.selectedPageIds = ['page-1'];
  harness.state.onboardingWizard.defaultPageId = 'page-1';

  await harness.controller.saveOnboardingSelection();

  assert.equal(harness.elements.onboardingStatus.textContent, 'Onboarding finished with 1 selected Page(s).');
  assert.equal(harness.counts.persist, 1);
  assert.equal(harness.state.pageStatuses.get('page-1').ok, true);
});

test('settings controller loads onboarding diagnostics', async () => {
  const harness = createSettingsHarness();

  await harness.controller.loadOnboardingDiagnostics();

  assert.match(harness.elements.onboardingDiagnosticsBody.innerHTML, /Long-lived/);
  assert.match(harness.elements.onboardingDiagnosticsBody.innerHTML, /pages_manage_posts/);
  assert.match(harness.elements.onboardingDiagnosticsBody.innerHTML, /plain-fallback/);
});

test('settings controller loads onboarding config into internal state', async () => {
  const harness = createSettingsHarness();

  await harness.controller.loadOnboardingConfig();

  assert.equal(harness.state.data.settings.appId, 'stored-app-id');
  assert.equal(harness.state.data.settings.redirectUri, 'https://stored-redirect');
});
