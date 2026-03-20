const { URL } = require('url');

const configStore = require('./configStore');
const oauth = require('./oauth-client');

class OnboardingManager {
  constructor() {
    this.cache = null;
    this.defaults = {
      redirectUri: oauth.DEFAULT_REDIRECT_URI,
      scopes: oauth.DEFAULT_SCOPES,
      localTestPage: {
        id: 'local-test-page-1',
        name: 'Omlette Test Page',
        access_token: 'local-test-token-1',
        source: 'local-test'
      }
    };
  }

  async getConfig() {
    if (!this.cache) {
      this.cache = await configStore.readConfig();
    }
    return this.cache;
  }

  async persistConfig(partial) {
    const current = await this.getConfig();
    const next = { ...(current || {}), ...(partial || {}) };
    await configStore.writeConfig(next);
    this.cache = next;
    return next;
  }

  async configureApp({ appId, appSecret, redirectUri, scopes } = {}) {
    if (!appId || !appSecret) {
      throw new Error('App ID and App Secret are required to configure Omlette.');
    }
    return this.persistConfig({
      appId,
      appSecret,
      redirectUri: redirectUri || this.defaults.redirectUri,
      scopes: scopes || this.defaults.scopes
    });
  }

  getScopes(config) {
    return (config?.scopes && Array.isArray(config.scopes) ? config.scopes : this.defaults.scopes).slice();
  }

  normalizeStoredPage(page = {}) {
    return {
      id: String(page.id || '').trim(),
      name: String(page.name || '').trim() || 'Untitled Page',
      access_token: String(page.access_token || page.pageToken || '').trim(),
      source: String(page.source || 'stored').trim() || 'stored'
    };
  }

  getStoredPagesFromConfig(config = {}) {
    if (Array.isArray(config.pages) && config.pages.length) {
      return config.pages
        .map((page) => this.normalizeStoredPage(page))
        .filter((page) => page.id);
    }
    if (config.pageId) {
      return [this.normalizeStoredPage({
        id: config.pageId,
        name: config.pageName || 'Stored Page',
        access_token: config.pageToken || '',
        source: config.pageToken ? 'live' : 'stored'
      })].filter((page) => page.id);
    }
    return [];
  }

  async getStoredPages() {
    const config = await this.getConfig();
    return this.getStoredPagesFromConfig(config);
  }

  async persistPages(pages = [], selectedPageId = '') {
    const normalizedPages = pages
      .map((page) => this.normalizeStoredPage(page))
      .filter((page) => page.id);
    const selected = normalizedPages.find((page) => page.id === selectedPageId)
      || normalizedPages[0]
      || null;
    return this.persistConfig({
      pages: normalizedPages,
      pageId: selected?.id || '',
      pageName: selected?.name || '',
      pageToken: selected?.access_token || '',
      lastPageChangeAt: new Date().toISOString()
    });
  }

  async ensureLocalTestPage() {
    const existing = await this.getStoredPages();
    if (existing.length > 0) {
      return existing;
    }
    await this.persistPages([this.defaults.localTestPage], this.defaults.localTestPage.id);
    return [this.normalizeStoredPage(this.defaults.localTestPage)];
  }

  async startWizard({ appId, appSecret, redirectUri, scopes } = {}) {
    if (appId && appSecret) {
      await this.configureApp({ appId, appSecret, redirectUri, scopes });
    }

    const config = await this.getConfig();
    if (!config.appId || !config.appSecret) {
      return {
        ok: false,
        message: 'Missing App ID or App Secret. Call configureApp or run startWizard with valid credentials.'
      };
    }

    const redirectTarget = config.redirectUri || this.defaults.redirectUri;
    const listener = oauth.startRedirectListener({ redirectUri: redirectTarget });
    const authUrl = oauth.buildAuthUrl({
      appId: config.appId,
      redirectUri: redirectTarget,
      scopes: this.getScopes(config),
      state: oauth.generateState()
    });
    oauth.openBrowser(authUrl);

    let callback;
    try {
      callback = await listener.waitForCallback();
    } catch (error) {
      await listener.close();
      return { ok: false, message: error.message };
    }

    await listener.close();

    if (callback.error) {
      return { ok: false, message: callback.error_description || callback.error };
    }

    const exchange = await oauth.exchangeCodeForUserToken({
      clientId: config.appId,
      clientSecret: config.appSecret,
      redirectUri: redirectTarget,
      code: callback.code
    });

    const expiresAt = exchange.expires_in ? Date.now() + exchange.expires_in * 1000 : null;
    await this.persistConfig({
      userAccessToken: exchange.access_token,
      userTokenExpiresAt: expiresAt,
      grantedScopes: exchange.scope ? exchange.scope.split(',') : this.getScopes(config),
      lastOnboardedAt: new Date().toISOString()
    });

    const pages = await this.fetchPageList();
    if (pages.length) {
      const primary = pages[0];
      await this.persistPages(pages, primary.id);
    }

    return {
      ok: true,
      pages
    };
  }

  async fetchPageList() {
    const config = await this.getConfig();
    if (!config.userAccessToken) {
      return this.getStoredPagesFromConfig(config);
    }
    const pages = await oauth.fetchPageList({ userAccessToken: config.userAccessToken });
    if (pages.length) {
      await this.persistPages(pages, config.pageId || pages[0].id);
      return pages;
    }
    return this.getStoredPagesFromConfig(config);
  }

  async addPage(pageId) {
    const pages = await this.fetchPageList();
    const match = pages.find(entry => entry.id === pageId);
    if (!match) {
      throw new Error(`Page ${pageId} was not returned in the user's connected Pages list.`);
    }
    await this.persistPages(pages, match.id);
    return match;
  }

  async testConnection() {
    const config = await this.getConfig();
    if (config.pageToken && String(config.pageToken).startsWith('local-test-token-')) {
      return {
        ok: true,
        mode: 'local-only',
        message: 'Local test Page is available for UI and scheduler testing.'
      };
    }
    if (!config.pageToken || !config.pageId) {
      return {
        ok: false,
        message: 'No stored Page token/ID. Run the onboarding wizard first.'
      };
    }
    const target = new URL(`https://graph.facebook.com/${config.pageId}`);
    target.searchParams.set('fields', 'id,name');
    target.searchParams.set('access_token', config.pageToken);
    try {
      await oauth.fetchJson(target.toString());
      return { ok: true, message: 'Page token is valid and reachable.' };
    } catch (error) {
      return {
        ok: false,
        message: error.message
      };
    }
  }
}

module.exports = OnboardingManager;
