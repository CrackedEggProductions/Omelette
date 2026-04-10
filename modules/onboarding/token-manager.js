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
        id: 'aunties-test-page-1',
        name: "Auntie's Test Page",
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

  async configureApp({ appId, appSecret, redirectUri, scopes, systemUserToken } = {}) {
    if (!appId || !appSecret) {
      throw new Error('App ID and App Secret are required to configure Omlette.');
    }
    return this.persistConfig({
      appId,
      appSecret,
      systemUserToken: String(systemUserToken || '').trim(),
      redirectUri: redirectUri || this.defaults.redirectUri,
      scopes: scopes || this.defaults.scopes
    });
  }

  getScopes(config) {
    return (config?.scopes && Array.isArray(config.scopes) ? config.scopes : this.defaults.scopes).slice();
  }

  getStoredUserToken(config = {}) {
    return String(config.longLivedUserAccessToken || config.userAccessToken || '').trim();
  }

  classifyUserTokenStatus(config = {}) {
    const token = this.getStoredUserToken(config);
    if (!token) {
      return { code: 'missing', label: 'Missing', needsReconnect: true };
    }
    const expiresAt = Number(config.userTokenExpiresAt) || 0;
    if (!expiresAt) {
      return {
        code: config.userTokenIsLongLived ? 'long-lived' : 'available',
        label: config.userTokenIsLongLived ? 'Long-lived' : 'Available',
        needsReconnect: false
      };
    }
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      return { code: 'expired', label: 'Expired', needsReconnect: true };
    }
    if (remainingMs <= 3 * 24 * 60 * 60 * 1000) {
      return { code: 'expiring-soon', label: 'Expiring soon', needsReconnect: false };
    }
    return {
      code: config.userTokenIsLongLived ? 'long-lived' : 'available',
      label: config.userTokenIsLongLived ? 'Long-lived' : 'Available',
      needsReconnect: false
    };
  }

  buildDiagnostics(config = {}) {
    const pages = this.getStoredPagesFromConfig(config);
    const tokenStatus = this.classifyUserTokenStatus(config);
    return {
      appConfigured: Boolean(config.appId && config.appSecret),
      redirectUri: config.redirectUri || this.defaults.redirectUri,
      grantedScopes: Array.isArray(config.grantedScopes) ? config.grantedScopes.slice() : this.getScopes(config),
      hasUserToken: Boolean(this.getStoredUserToken(config)),
      userTokenIsLongLived: Boolean(config.userTokenIsLongLived),
      userTokenExpiresAt: config.userTokenExpiresAt || null,
      userTokenStatus: tokenStatus.code,
      userTokenStatusLabel: tokenStatus.label,
      needsReconnect: tokenStatus.needsReconnect,
      storageMode: config.__secureStorage?.mode || 'legacy-plain',
      lastOnboardedAt: config.lastOnboardedAt || '',
      lastPageChangeAt: config.lastPageChangeAt || '',
      lastOAuthStateValidatedAt: config.lastOAuthStateValidatedAt || '',
      lastOnboardingError: config.lastOnboardingError || '',
      defaultPageId: config.pageId || '',
      pageCount: pages.length
    };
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
    const oauthState = oauth.generateState();
    await this.persistConfig({
      pendingOAuthState: oauthState,
      pendingOAuthStartedAt: new Date().toISOString()
    });
    const listener = oauth.startRedirectListener({ redirectUri: redirectTarget });
    const authUrl = oauth.buildAuthUrl({
      appId: config.appId,
      redirectUri: redirectTarget,
      scopes: this.getScopes(config),
      state: oauthState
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
    if (!callback.state || callback.state !== oauthState) {
      await this.persistConfig({
        pendingOAuthState: '',
        pendingOAuthStartedAt: '',
        lastOnboardingError: 'OAuth state validation failed.'
      });
      return {
        ok: false,
        message: 'OAuth state validation failed. Please run Meta onboarding again.'
      };
    }

    const exchange = await oauth.exchangeCodeForUserToken({
      clientId: config.appId,
      clientSecret: config.appSecret,
      redirectUri: redirectTarget,
      code: callback.code
    });
    let finalToken = exchange.access_token;
    let expiresIn = exchange.expires_in;
    let isLongLived = false;
    try {
      const longLivedExchange = await oauth.exchangeForLongLivedUserToken({
        clientId: config.appId,
        clientSecret: config.appSecret,
        accessToken: exchange.access_token
      });
      if (longLivedExchange?.access_token) {
        finalToken = longLivedExchange.access_token;
        expiresIn = longLivedExchange.expires_in || expiresIn;
        isLongLived = true;
      }
    } catch {}

    const expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : null;
    await this.persistConfig({
      pendingOAuthState: '',
      pendingOAuthStartedAt: '',
      userAccessToken: finalToken,
      longLivedUserAccessToken: isLongLived ? finalToken : '',
      userTokenIsLongLived: isLongLived,
      userTokenExpiresAt: expiresAt,
      grantedScopes: exchange.scope ? exchange.scope.split(',') : this.getScopes(config),
      lastOnboardedAt: new Date().toISOString(),
      lastOAuthStateValidatedAt: new Date().toISOString(),
      lastOnboardingError: ''
    });

    const pages = await this.fetchPageList();
    if (pages.length) {
      const primary = pages[0];
      await this.persistPages(pages, primary.id);
    }

    return {
      ok: true,
      pages,
      diagnostics: this.buildDiagnostics(await this.getConfig())
    };
  }

  async fetchPageList() {
    const config = await this.getConfig();
    const userToken = this.getStoredUserToken(config);
    if (!userToken) {
      return this.getStoredPagesFromConfig(config);
    }
    try {
      const pages = await oauth.fetchPageList({ userAccessToken: userToken });
      if (pages.length) {
        await this.persistPages(pages, config.pageId || pages[0].id);
        return pages;
      }
    } catch {
      return this.getStoredPagesFromConfig(config);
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

  async selectPages({ pageIds = [], defaultPageId = '' } = {}) {
    const availablePages = await this.getStoredPages();
    const allowedIds = new Set((Array.isArray(pageIds) ? pageIds : []).map((id) => String(id || '').trim()).filter(Boolean));
    const selectedPages = availablePages.filter((page) => allowedIds.has(page.id));
    if (!selectedPages.length) {
      throw new Error('Select at least one Page to finish onboarding.');
    }
    const selectedDefaultId = selectedPages.some((page) => page.id === defaultPageId)
      ? defaultPageId
      : selectedPages[0].id;
    await this.persistPages(selectedPages, selectedDefaultId);
    return {
      ok: true,
      pages: selectedPages,
      defaultPageId: selectedDefaultId
    };
  }

  async testConnection() {
    const config = await this.getConfig();
    if (config.pageToken && String(config.pageToken).startsWith('local-test-token-')) {
      return {
        ok: true,
        mode: 'local-only',
        message: `${this.defaults.localTestPage.name} is available for local-only scheduler testing.`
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

  async getDiagnostics() {
    const config = await this.getConfig();
    return this.buildDiagnostics(config);
  }
}

module.exports = OnboardingManager;
