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
    style: {},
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
    settingsHostedPublishingEnabled: createElement(),
    hostedPublishingStatus: createElement(),
    connectionStatus: createElement(),
    onboardingStatus: createElement(),
    onboardingWizardSummary: createElement(),
    onboardingStepList: createElement(),
    onboardingDiagnosticsBody: createElement(),
    onboardingPageSelection: createElement(),
    onboardingPageList: createElement(),
    bannerStatusMessage: createElement(),
    startOnboardingButton: createElement(),
    retestOnboardingButton: createElement(),
    refreshOnboardingPagesButton: createElement(),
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
        setHostedPublishingEnabled: async (enabled) => ({ hostedPublishingEnabled: enabled, hostedPublishingReady: true }),
        getDiagnostics: async () => ({
          appConfigured: true,
          hasUserToken: true,
          userTokenIsLongLived: true,
          userTokenExpiresAt: null,
          grantedScopes: ['pages_manage_posts'],
          storageMode: 'electron-safe-storage',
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
    state,
    windowObject
  };
}

test('settings controller refreshPageStatuses stores page results and defaults', async () => {
  const { controller, counts, elements, state } = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }]
        })
      }
    }
  });

  await controller.refreshPageStatuses();

  assert.equal(state.pageStatuses.get('page-1').ok, true);
  assert.equal(state.data.settings.defaultPageId, 'page-1');
  assert.equal(counts.renderPageStatusBanner, 1);
  assert.equal(counts.render, 1);
});

test('settings controller retries transient Page checks without starting onboarding', async () => {
  let scheduledRetry = null;
  let requestCount = 0;
  const { controller, state } = createSettingsHarness({
    windowObject: {
      setTimeout(callback, delayMs) {
        assert.equal(delayMs, 5_000);
        scheduledRetry = callback;
        return 1;
      },
      clearTimeout() {},
      schedulerApi: {
        testAllConnections: async () => {
          requestCount += 1;
          return {
            results: [{
              pageId: 'page-1',
              ok: requestCount > 1,
              transient: requestCount === 1,
              reconnectRequired: false,
              message: requestCount === 1 ? 'Internet is not ready; retrying.' : 'Page token validated.'
            }],
            pages: [{ id: 'page-1', name: 'Main Page' }]
          };
        }
      }
    }
  });

  await controller.refreshPageStatuses();

  assert.equal(state.pageStatuses.get('page-1').transient, true);
  assert.equal(typeof scheduledRetry, 'function');

  await scheduledRetry();

  assert.equal(requestCount, 2);
  assert.equal(state.pageStatuses.get('page-1').ok, true);
});

test('settings controller preserves a successful Page status during a transient outage', async () => {
  const { controller, state } = createSettingsHarness({
    windowObject: {
      setTimeout() {
        return 1;
      },
      clearTimeout() {},
      schedulerApi: {
        testAllConnections: async () => ({
          results: [{
            pageId: 'page-1',
            ok: false,
            transient: true,
            reconnectRequired: false,
            message: 'Meta is temporarily unreachable. Omelette will retry automatically.'
          }],
          pages: [{ id: 'page-1', name: 'Main Page' }]
        })
      }
    }
  });
  state.pageStatuses.set('page-1', {
    pageId: 'page-1',
    ok: true,
    transient: false,
    message: 'Page token validated.'
  });

  await controller.refreshPageStatuses();

  const status = state.pageStatuses.get('page-1');
  assert.equal(status.ok, true);
  assert.equal(status.transient, true);
  assert.equal(status.stale, true);
  assert.match(status.message, /Last validated successfully/);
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
            storageMode: 'electron-safe-storage',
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

test('settings controller testConnection reports live page counts', async () => {
  const { controller, counts, elements, state } = createSettingsHarness({
    persist: async () => {
      counts.persist += 1;
    },
    windowObject: {
      schedulerApi: {
        testAllConnections: async () => ({
          results: [{ pageId: 'page-1', ok: true, message: 'ok' }],
          pages: [{ id: 'page-1', name: 'Main Page' }]
        })
      }
    }
  });
  state.data.settings.pages = [{ id: 'page-1', name: 'Main Page' }];

  await controller.testConnection();

  assert.equal(counts.persist, 1);
  assert.equal(elements.connectionStatus.textContent, '1/1 Pages connected.');
  assert.equal(elements.bannerStatusMessage.textContent, '1/1 Pages connected. Hover a page dot for details.');
});

test('settings controller startOnboarding handles worker config errors and success', async () => {
  const missingConfig = createSettingsHarness({
    windowObject: {
      schedulerApi: {
        onboarding: {
          startWizard: async () => ({ ok: false, message: 'Omelette auth service did not return app configuration.' })
        }
      }
    }
  });
  await missingConfig.controller.startOnboarding();
  assert.equal(missingConfig.elements.onboardingStatus.textContent, 'Omelette auth service did not return app configuration.');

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
  assert.match(harness.elements.onboardingDiagnosticsBody.innerHTML, /electron-safe-storage/);
});

test('settings controller shows app setup as incomplete when diagnostics say it is unavailable', () => {
  const harness = createSettingsHarness();
  harness.state.onboardingWizard.diagnostics = {
    appConfigured: false,
    hasUserToken: false,
    needsReconnect: true
  };

  harness.controller.renderOnboardingWizard();

  assert.match(harness.elements.onboardingStepList.innerHTML, /does not currently have the internal Meta app credentials/i);
});

test('settings controller does not advertise reconnect when stored Pages are healthy', () => {
  const harness = createSettingsHarness();
  harness.state.data.settings.pages = [{ id: 'page-1', name: 'Main Page' }];
  harness.state.onboardingWizard.availablePages = [{ id: 'page-1', name: 'Main Page' }];
  harness.state.onboardingWizard.diagnostics = {
    appConfigured: true,
    hasUserToken: true,
    needsReconnect: false
  };

  harness.controller.renderOnboardingWizard();

  assert.equal(harness.elements.startOnboardingButton.textContent, 'Manage Meta Connection');
});

test('settings controller advertises reconnect only when diagnostics require it', () => {
  const harness = createSettingsHarness();
  harness.state.data.settings.pages = [{ id: 'page-1', name: 'Main Page' }];
  harness.state.onboardingWizard.availablePages = [{ id: 'page-1', name: 'Main Page' }];
  harness.state.onboardingWizard.diagnostics = {
    appConfigured: true,
    hasUserToken: true,
    needsReconnect: true
  };

  harness.controller.renderOnboardingWizard();

  assert.equal(harness.elements.startOnboardingButton.textContent, 'Reconnect Meta');
});

test('settings controller loads onboarding config into internal state', async () => {
  const harness = createSettingsHarness();

  await harness.controller.loadOnboardingConfig();

  assert.equal(harness.state.data.settings.appId, 'stored-app-id');
  assert.equal(harness.state.data.settings.redirectUri, 'https://stored-redirect');
});

test('settings controller keeps cloud publishing off until explicitly enabled', async () => {
  const harness = createSettingsHarness();
  harness.windowObject.schedulerApi.onboarding.getConfig = async () => ({
    appId: 'app-id', redirectUri: 'https://worker.example/omelette/auth/callback',
    hostedPublishingEnabled: false, hostedPublishingReady: true
  });
  const toggles = [];
  harness.windowObject.schedulerApi.onboarding.setHostedPublishingEnabled = async (enabled) => {
    toggles.push(enabled);
    return { hostedPublishingEnabled: enabled, hostedPublishingReady: true };
  };

  await harness.controller.loadOnboardingConfig();
  assert.equal(harness.elements.settingsHostedPublishingEnabled.checked, false);
  assert.match(harness.elements.hostedPublishingStatus.textContent, /Ready but disabled/);

  harness.elements.settingsHostedPublishingEnabled.checked = true;
  await harness.controller.onHostedPublishingToggle();
  assert.deepEqual(toggles, [true]);
  assert.equal(harness.state.data.settings.hostedPublishingEnabled, true);
  assert.match(harness.elements.hostedPublishingStatus.textContent, /Enabled for newly created posts/);
});

for (const action of ['startOnboarding', 'saveOnboardingSelection']) {
  test(`settings controller ${action} refreshes cloud readiness and warns about failed webhooks`, async () => {
    const harness = createSettingsHarness();
    const pages = [{ id: 'page-1', name: 'Main Page' }];
    const onboarding = harness.windowObject.schedulerApi.onboarding;
    let ready = false;
    onboarding.getConfig = async () => ({ hostedPublishingReady: ready, hostedPublishingEnabled: false });
    onboarding.startWizard = onboarding.saveSelection = async () => {
      ready = true;
      return { ok: true, pages };
    };
    onboarding.getDiagnostics = async () => ({
      webhookSubscriptionCount: 0,
      webhookSubscriptionTotal: 1,
      webhookFallbackRequired: true
    });
    harness.windowObject.schedulerApi.testAllConnections = async () => ({ pages, results: [] });
    harness.state.onboardingWizard.selectedPageIds = ['page-1'];
    await harness.controller.loadOnboardingConfig();
    assert.equal(harness.elements.settingsHostedPublishingEnabled.disabled, true);

    await harness.controller[action]();

    assert.equal(harness.elements.settingsHostedPublishingEnabled.disabled, false);
    assert.equal(harness.elements.settingsHostedPublishingEnabled.checked, false);
    assert.match(harness.elements.onboardingStatus.textContent, /1 Page webhook subscription\(s\) failed/);
  });
}
