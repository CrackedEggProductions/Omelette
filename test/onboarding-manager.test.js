const test = require('node:test');
const assert = require('node:assert/strict');

const OnboardingManager = require('../modules/onboarding/token-manager');

test('onboarding manager preserves explicitly configured local callback scopes', () => {
  const manager = new OnboardingManager();
  const scopes = ['pages_show_list'];
  const requestedScopes = manager.getScopes({ redirectUri: 'http://localhost:3000/callback', scopes });

  assert.deepEqual(requestedScopes, scopes);
  assert.notEqual(requestedScopes, scopes);
});

test('onboarding manager reports missing token/page before live onboarding', async () => {
  const manager = new OnboardingManager();

  manager.getConfig = async () => ({});

  const result = await manager.testConnection();

  assert.equal(result.ok, false);
  assert.match(result.message, /Run the onboarding wizard first/);
});

test('onboarding manager persists only the selected pages', async () => {
  const manager = new OnboardingManager();
  const oauth = require('../modules/onboarding/oauth-client');
  const originalSyncHostedPageSelection = oauth.syncHostedPageSelection;
  let persistedPages = null;
  let persistedDefaultPageId = null;
  let hostedSelection = null;
  let persistedConfig = null;

  manager.getStoredPages = async () => ([
    { id: 'page-1', name: 'Page One', access_token: 'token-1' },
    { id: 'page-2', name: 'Page Two', access_token: 'token-2' }
  ]);
  manager.persistPages = async (pages, defaultPageId) => {
    persistedPages = pages;
    persistedDefaultPageId = defaultPageId;
  };
  manager.getConfig = async () => ({
    redirectUri: 'https://omelette-auth.example.com/omelette/auth/callback',
    connectionId: 'connection-1',
    connectionSecret: 'connection-secret'
  });
  manager.persistConfig = async (partial) => {
    persistedConfig = partial;
    return partial;
  };
  oauth.syncHostedPageSelection = async (payload) => {
    hostedSelection = payload;
    return { ok: true, subscriptionResults: [{ pageId: 'page-2', subscribed: true }] };
  };

  try {
    const result = await manager.selectPages({ pageIds: ['page-2'], defaultPageId: 'page-2' });

    assert.equal(result.ok, true);
    assert.equal(result.pages.length, 1);
    assert.equal(result.pages[0].id, 'page-2');
    assert.equal(persistedPages[0].id, 'page-2');
    assert.equal(persistedDefaultPageId, 'page-2');
    assert.deepEqual(hostedSelection.pageIds, ['page-2']);
    assert.deepEqual(persistedConfig.hostedWebhookSubscriptions, [{ pageId: 'page-2', subscribed: true }]);
  } finally {
    oauth.syncHostedPageSelection = originalSyncHostedPageSelection;
  }
});

test('onboarding manager redeems hosted handoff without app secret in desktop app', async () => {
  const manager = new OnboardingManager();
  const oauth = require('../modules/onboarding/oauth-client');
  const originalBuildAuthUrl = oauth.buildAuthUrl;
  const originalOpenBrowser = oauth.openBrowser;
  const originalStartRedirectListener = oauth.startRedirectListener;
  const originalRedeemHostedHandoff = oauth.redeemHostedHandoff;

  const persisted = {};
  let listenerRedirect = '';
  let openedUrl = '';
  manager.getConfig = async () => ({
    ...persisted,
    appId: 'app-id',
    scopes: ['pages_show_list', 'pages_manage_posts', 'email'],
    redirectUri: 'https://omelette-auth.example.com/omelette/auth/callback'
  });
  manager.persistConfig = async (patch) => {
    Object.assign(persisted, patch);
    return { ...persisted };
  };
  manager.persistPages = async (pages, defaultPageId) => {
    persisted.pages = pages;
    persisted.pageId = defaultPageId;
    return { ...persisted };
  };

  oauth.buildAuthUrl = (payload) => {
    assert.equal(payload.redirectUri, 'https://omelette-auth.example.com/omelette/auth/callback');
    return originalBuildAuthUrl(payload);
  };
  oauth.openBrowser = (url) => {
    openedUrl = url;
  };
  oauth.startRedirectListener = ({ redirectUri }) => {
    listenerRedirect = redirectUri;
    return {
      waitForCallback: async () => ({
        state: persisted.pendingOAuthState,
        handoff: 'handoff-1'
      }),
      close: async () => {}
    };
  };
  oauth.redeemHostedHandoff = async ({ redirectUri, handoff, state }) => {
    assert.equal(redirectUri, 'https://omelette-auth.example.com/omelette/auth/callback');
    assert.equal(handoff, 'handoff-1');
    assert.equal(state, persisted.pendingOAuthState);
    return {
      connectionId: 'connection-1',
      connectionSecret: 'connection-secret',
      longLivedUserAccessToken: 'user-token',
      pages: [{ id: 'page-1', name: 'Page One', access_token: 'page-token' }],
      grantedScopes: ['pages_manage_posts', 'pages_manage_metadata', 'business_management'],
      subscriptionResults: [{ pageId: 'page-1', subscribed: true }],
      defaultPageId: 'page-1'
    };
  };

  try {
    const result = await manager.startWizard({});
    assert.equal(result.ok, true);
    assert.match(openedUrl, /facebook\.com/);
    const requestedScopes = new URL(openedUrl).searchParams.get('scope').split(',');
    assert.ok(requestedScopes.includes('pages_manage_metadata'));
    assert.ok(requestedScopes.includes('email'));
    assert.equal(new Set(requestedScopes).size, requestedScopes.length);
    assert.equal(listenerRedirect, oauth.DEFAULT_LOCAL_HANDOFF_URI);
    assert.equal(persisted.pageId, 'page-1');
    assert.equal(persisted.connectionId, 'connection-1');
    assert.equal(persisted.connectionSecret, 'connection-secret');
    assert.deepEqual(persisted.hostedWebhookSubscriptions, [{ pageId: 'page-1', subscribed: true }]);
    assert.equal(persisted.pages[0].access_token, 'page-token');
  } finally {
    oauth.buildAuthUrl = originalBuildAuthUrl;
    oauth.openBrowser = originalOpenBrowser;
    oauth.startRedirectListener = originalStartRedirectListener;
    oauth.redeemHostedHandoff = originalRedeemHostedHandoff;
  }
});

test('onboarding manager fetches hosted app config when local app id is absent', async () => {
  const manager = new OnboardingManager();
  const oauth = require('../modules/onboarding/oauth-client');
  const originalFetchHostedConfig = oauth.fetchHostedConfig;
  const persisted = {};
  manager.getConfig = async () => ({ ...persisted });
  manager.persistConfig = async (patch) => {
    Object.assign(persisted, patch);
    return { ...persisted };
  };

  oauth.fetchHostedConfig = async () => ({
    appId: 'hosted-app-id',
    redirectUri: 'https://omelette-auth.example.com/omelette/auth/callback',
    scopes: ['pages_show_list', 'business_management']
  });

  try {
    const config = await manager.ensureHostedAppConfig();
    assert.equal(config.appId, 'hosted-app-id');
    assert.equal(config.redirectUri, 'https://omelette-auth.example.com/omelette/auth/callback');
    assert.deepEqual(config.scopes, ['pages_show_list', 'business_management']);
  } finally {
    oauth.fetchHostedConfig = originalFetchHostedConfig;
  }
});

test('onboarding manager backfills hosted redirect when stale app id exists', async () => {
  const manager = new OnboardingManager();
  const oauth = require('../modules/onboarding/oauth-client');
  const originalFetchHostedConfig = oauth.fetchHostedConfig;
  const persisted = { appId: 'stale-app-id', redirectUri: '' };
  manager.getConfig = async () => ({ ...persisted });
  manager.persistConfig = async (patch) => {
    Object.assign(persisted, patch);
    return { ...persisted };
  };

  oauth.fetchHostedConfig = async () => ({
    appId: 'hosted-app-id',
    redirectUri: 'https://omelette-auth.example.com/omelette/auth/callback',
    scopes: ['pages_show_list', 'business_management']
  });

  try {
    const config = await manager.ensureHostedAppConfig();
    assert.equal(config.appId, 'hosted-app-id');
    assert.equal(config.redirectUri, 'https://omelette-auth.example.com/omelette/auth/callback');
  } finally {
    oauth.fetchHostedConfig = originalFetchHostedConfig;
  }
});

test('onboarding manager falls back to stored pages when live page fetch fails', async () => {
  const manager = new OnboardingManager();

  manager.getConfig = async () => ({
    userAccessToken: 'user-token',
    pages: [{ id: 'page-1', name: 'Stored Page', access_token: 'page-token' }]
  });

  const originalFetchPageList = require('../modules/onboarding/oauth-client').fetchPageList;
  require('../modules/onboarding/oauth-client').fetchPageList = async () => {
    throw new Error('token expired');
  };

  try {
    const pages = await manager.fetchPageList();
    assert.equal(pages.length, 1);
    assert.equal(pages[0].id, 'page-1');
  } finally {
    require('../modules/onboarding/oauth-client').fetchPageList = originalFetchPageList;
  }
});

test('onboarding manager diagnostics report expired tokens as reconnect-required', async () => {
  const manager = new OnboardingManager();

  const diagnostics = manager.buildDiagnostics({
    appId: 'app-id',
    appSecret: 'secret',
    userAccessToken: 'user-token',
    userTokenExpiresAt: Date.now() - 1000
  });

  assert.equal(diagnostics.userTokenStatus, 'expired');
  assert.equal(diagnostics.needsReconnect, true);
});

test('onboarding manager reports hosted app configuration ready without a local app secret', () => {
  const manager = new OnboardingManager();

  const diagnostics = manager.buildDiagnostics({
    appId: 'hosted-app-id',
    appSecret: '',
    redirectUri: 'https://omelette-auth.example.com/omelette/auth/callback',
    connectionId: 'connection-1',
    connectionSecret: 'connection-secret'
  });

  assert.equal(diagnostics.appConfigured, true);
  assert.equal(diagnostics.connectionId, 'connection-1');
  assert.equal(diagnostics.hasHostedConnectionSecret, true);
});
