const { URL } = require('url');

const configStore = require('./configStore');
const oauth = require('./oauth-client');

class OnboardingManager {
  constructor() {
    this.cache = null;
    this.configChain = Promise.resolve();
    this.defaults = {
      redirectUri: oauth.DEFAULT_REDIRECT_URI,
      scopes: oauth.DEFAULT_SCOPES
    };
  }

  async getConfig() {
    await this.configChain;
    if (!this.cache) {
      this.cache = await configStore.readConfig();
    }
    return this.cache;
  }

  async persistConfig(partial) {
    const update = this.configChain.then(async () => {
      const next = await configStore.updateConfig(partial || {});
      this.cache = next;
      return next;
    });
    this.configChain = update.catch(() => {});
    return update;
  }

  async configureApp({ appId, appSecret, redirectUri, scopes, systemUserToken } = {}) {
    if (!appId) {
      throw new Error('App ID is required to configure Omelette.');
    }
    return this.persistConfig({
      appId,
      appSecret,
      systemUserToken: String(systemUserToken || '').trim(),
      redirectUri: redirectUri || this.defaults.redirectUri,
      scopes: scopes || this.defaults.scopes
    });
  }

  async ensureHostedAppConfig() {
    const current = await this.getConfig();
    const hasHostedConfig = current.appId &&
      current.redirectUri &&
      !oauth.isLocalRedirectUri(current.redirectUri);
    if (hasHostedConfig) {
      return current;
    }
    const hosted = await oauth.fetchHostedConfig({ redirectUri: current.redirectUri || this.defaults.redirectUri });
    if (!hosted?.appId || !hosted?.redirectUri) {
      throw new Error('Omelette auth service did not return app configuration.');
    }
    return this.persistConfig({
      appId: hosted.appId,
      redirectUri: hosted.redirectUri,
      scopes: Array.isArray(hosted.scopes) && hosted.scopes.length ? hosted.scopes : this.defaults.scopes
    });
  }

  getScopes(config) {
    const configuredScopes = Array.isArray(config?.scopes) ? config.scopes : this.defaults.scopes;
    if (oauth.isLocalRedirectUri(config?.redirectUri || this.defaults.redirectUri)) {
      return configuredScopes.slice();
    }
    return [...new Set([...this.defaults.scopes, ...configuredScopes])];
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
    const subscriptions = Array.isArray(config.hostedWebhookSubscriptions) ? config.hostedWebhookSubscriptions : [];
    const webhookSubscriptionCount = subscriptions.filter((entry) => entry?.subscribed === true).length;
    const tokenStatus = this.classifyUserTokenStatus(config);
    const redirectUri = config.redirectUri || this.defaults.redirectUri;
    const usesHostedCallback = !oauth.isLocalRedirectUri(redirectUri);
    return {
      appConfigured: Boolean(config.appId && (usesHostedCallback || config.appSecret)),
      redirectUri,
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
      connectionId: config.connectionId || '',
      hasHostedConnectionSecret: Boolean(config.connectionSecret),
      webhookSubscriptionCount,
      webhookSubscriptionTotal: subscriptions.length,
      webhookFallbackRequired: subscriptions.length > 0 && webhookSubscriptionCount < subscriptions.length,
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

  async startWizard({ appId, appSecret, redirectUri, scopes } = {}) {
    if (appId && appSecret) {
      await this.configureApp({ appId, appSecret, redirectUri, scopes });
    } else if (appId) {
      await this.configureApp({ appId, appSecret: '', redirectUri, scopes });
    }
    await this.ensureHostedAppConfig();

    const config = await this.getConfig();
    const redirectTarget = config.redirectUri || this.defaults.redirectUri;
    const usesHostedCallback = !oauth.isLocalRedirectUri(redirectTarget);
    if (!config.appId || (!usesHostedCallback && !config.appSecret)) {
      return {
        ok: false,
        message: usesHostedCallback
          ? 'Missing App ID. Call configureApp or run startWizard with a valid App ID.'
          : 'Missing App ID or App Secret. Call configureApp or run startWizard with valid credentials.'
      };
    }

    const oauthState = oauth.generateState();
    await this.persistConfig({
      pendingOAuthState: oauthState,
      pendingOAuthStartedAt: new Date().toISOString()
    });
    const listener = oauth.startRedirectListener({
      redirectUri: usesHostedCallback ? oauth.DEFAULT_LOCAL_HANDOFF_URI : redirectTarget
    });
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

    if (usesHostedCallback) {
      if (!callback.handoff) {
        return { ok: false, message: 'Hosted callback did not return a handoff code.' };
      }
      const handoff = await oauth.redeemHostedHandoff({
        redirectUri: redirectTarget,
        handoff: callback.handoff,
        state: oauthState
      });
      await this.persistHostedOnboardingResult(handoff, oauthState);
      const pages = await this.getStoredPages();
      return {
        ok: true,
        pages,
        diagnostics: this.buildDiagnostics(await this.getConfig())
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

  async persistHostedOnboardingResult(handoff = {}, oauthState = '') {
    const userToken = String(handoff.userAccessToken || '').trim();
    const longLivedUserToken = String(handoff.longLivedUserAccessToken || userToken || '').trim();
    const connectionId = String(handoff.connectionId || '').trim();
    const connectionSecret = String(handoff.connectionSecret || '').trim();
    const pages = Array.isArray(handoff.pages) ? handoff.pages : [];
    if (!longLivedUserToken || !pages.length) {
      throw new Error('Hosted callback did not return a user token and Pages.');
    }
    const expiresAt = handoff.userTokenExpiresAt || (handoff.expiresIn ? Date.now() + Number(handoff.expiresIn) * 1000 : null);
    await this.persistConfig({
      pendingOAuthState: '',
      pendingOAuthStartedAt: '',
      userAccessToken: userToken || longLivedUserToken,
      longLivedUserAccessToken: longLivedUserToken,
      userTokenIsLongLived: Boolean(handoff.userTokenIsLongLived || longLivedUserToken),
      userTokenExpiresAt: expiresAt,
      grantedScopes: Array.isArray(handoff.grantedScopes) ? handoff.grantedScopes : this.getScopes(await this.getConfig()),
      connectionId,
      connectionSecret,
      hostedWebhookSubscriptions: Array.isArray(handoff.subscriptionResults) ? handoff.subscriptionResults : [],
      lastOnboardedAt: new Date().toISOString(),
      lastOAuthStateValidatedAt: oauthState ? new Date().toISOString() : '',
      lastOnboardingError: ''
    });
    await this.persistPages(pages, handoff.defaultPageId || pages[0]?.id || '');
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
    const config = await this.getConfig();
    if (config.connectionId && config.connectionSecret && !oauth.isLocalRedirectUri(config.redirectUri || this.defaults.redirectUri)) {
      const hostedSelection = await oauth.syncHostedPageSelection({
        redirectUri: config.redirectUri || this.defaults.redirectUri,
        connectionId: config.connectionId,
        connectionSecret: config.connectionSecret,
        pageIds: selectedPages.map((page) => page.id)
      });
      await this.persistConfig({
        hostedWebhookSubscriptions: Array.isArray(hostedSelection?.subscriptionResults)
          ? hostedSelection.subscriptionResults
          : []
      });
    }
    await this.persistPages(selectedPages, selectedDefaultId);
    return {
      ok: true,
      pages: selectedPages,
      defaultPageId: selectedDefaultId
    };
  }

  async testConnection() {
    const config = await this.getConfig();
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
