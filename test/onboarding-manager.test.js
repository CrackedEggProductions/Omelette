const test = require('node:test');
const assert = require('node:assert/strict');

const OnboardingManager = require('../modules/onboarding/token-manager');

test('onboarding manager creates Auntie\'s Test Page when no page is stored', async () => {
  const manager = new OnboardingManager();
  let persistedPages = null;

  manager.getStoredPages = async () => [];
  manager.persistPages = async (pages) => {
    persistedPages = pages;
  };

  const pages = await manager.ensureLocalTestPage();

  assert.equal(pages.length, 1);
  assert.equal(pages[0].id, 'aunties-test-page-1');
  assert.equal(pages[0].name, "Auntie's Test Page");
  assert.equal(persistedPages[0].id, 'aunties-test-page-1');
});

test('onboarding manager persists only the selected pages', async () => {
  const manager = new OnboardingManager();
  let persistedPages = null;
  let persistedDefaultPageId = null;

  manager.getStoredPages = async () => ([
    { id: 'page-1', name: 'Page One', access_token: 'token-1' },
    { id: 'page-2', name: 'Page Two', access_token: 'token-2' }
  ]);
  manager.persistPages = async (pages, defaultPageId) => {
    persistedPages = pages;
    persistedDefaultPageId = defaultPageId;
  };

  const result = await manager.selectPages({ pageIds: ['page-2'], defaultPageId: 'page-2' });

  assert.equal(result.ok, true);
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].id, 'page-2');
  assert.equal(persistedPages[0].id, 'page-2');
  assert.equal(persistedDefaultPageId, 'page-2');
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
