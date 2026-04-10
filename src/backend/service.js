const fs = require('fs');
const os = require('os');
const path = require('path');
const { nativeImage } = require('electron');
const { URL } = require('url');

const OnboardingManager = require('../../modules/onboarding/token-manager');
const oauthClient = require('../../modules/onboarding/oauth-client');
const FrameMakerSettings = require('../../modules/frame-maker/frame-maker');
const {
  DEFAULT_FRAME_OUTPUT,
  buildFrameGeometry,
  buildPatternMarkup,
  clamp,
  createSeededRandom,
  escapeXml,
  resolveExecutionPatterns,
  resolveRecipeColors,
  sanitizeFrameSettings
} = require('../../modules/frame-maker/frame-render');
const CommentGenerator = require('../../modules/comment-generator/comment-schema');
const {
  buildCategoryPublishConflictMessage,
  findCategoryPublishForDay,
  shouldUseLivePublish
} = require('./publish-policy');
const stateStore = require('./state-store');
const ONBOARDING_DISABLED = process.env.OMLETTE_DISABLE_ONBOARDING !== '0';

function resolveOmletteDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'Omlette');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Omlette');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Omlette');
}

const FRAME_RENDER_DIR = path.join(resolveOmletteDataDir(), 'frame-renders');

function fileExtension(pathValue) {
  return path.extname(pathValue || '').toLowerCase();
}

function mimeTypeForPath(filePath) {
  const extension = fileExtension(filePath);
  if (extension === '.png') return 'image/png';
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.svg') return 'image/svg+xml';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  return 'application/octet-stream';
}

async function fileToDataUrl(filePath) {
  const raw = await fs.promises.readFile(filePath);
  return `data:${mimeTypeForPath(filePath)};base64,${raw.toString('base64')}`;
}

function safeOutputBaseName(filePath) {
  const raw = path.basename(filePath || '', path.extname(filePath || '')) || 'frame';
  const cleaned = raw.replace(/[^a-z0-9-_]+/gi, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'frame';
}

function resolveSourceImageSize(inputPath) {
  try {
    const image = nativeImage.createFromPath(inputPath);
    const size = image.getSize();
    if (size.width > 0 && size.height > 0) {
      return size;
    }
  } catch {}
  return { width: DEFAULT_FRAME_OUTPUT.width, height: DEFAULT_FRAME_OUTPUT.height };
}

class BackendService {
  constructor() {
    this.onboarding = new OnboardingManager();
    this.frameMaker = new FrameMakerSettings();
    this.commentGenerator = new CommentGenerator();
    this.pageTokens = new Map();
    this.ready = this.initialize();
  }

  async initialize() {
    const [rendererState, frameState, commentState] = await Promise.all([
      stateStore.loadRendererState(),
      stateStore.loadFrameMakerState(),
      stateStore.loadCommentState()
    ]);
    this.rendererState = rendererState;
    this.frameMaker.hydrate(frameState);
    this.commentGenerator.hydrate(commentState.fields || commentState);
    this.frameMakerState = frameState;
    this.commentState = commentState;
    const pages = await this._refreshPageTokens().catch(() => []);
    await this._syncRendererPages(pages).catch(() => {});
  }

  async ensureReady() {
    await this.ready;
  }

  async reload() {
    this.ready = this.initialize();
    await this.ready;
  }

  async loadState() {
    await this.ensureReady();
    this.rendererState = await stateStore.loadRendererState();
    return this.rendererState;
  }

  async saveState(state) {
    await this.ensureReady();
    this.rendererState = await stateStore.saveRendererState(state);
    return this.rendererState;
  }

  async exportBackup() {
    await this.ensureReady();
    return stateStore.exportBackup();
  }

  async importBackup(backupPath) {
    const result = await stateStore.importBackup(backupPath);
    if (!result.canceled) {
      await this.reload();
    }
    return result;
  }

  async configureOnboarding(payload) {
    await this.ensureReady();
    if (ONBOARDING_DISABLED) {
      return { ok: false, message: 'Onboarding is disabled during Frame Maker/Comment Generator work.' };
    }
    return this.onboarding.configureApp(payload);
  }

  async getOnboardingConfig() {
    await this.ensureReady();
    return this.onboarding.getConfig();
  }

  async getOnboardingDiagnostics() {
    await this.ensureReady();
    return this.onboarding.getDiagnostics();
  }

  async startOnboardingWizard(payload) {
    await this.ensureReady();
    if (ONBOARDING_DISABLED) {
      return { ok: false, message: 'Onboarding is currently disabled.' };
    }
    const result = await this.onboarding.startWizard(payload);
    const statusSnapshot = await this.testAllConnections();
    return {
      ...result,
      pages: statusSnapshot.pages,
      statuses: statusSnapshot.results
    };
  }

  async fetchPageList() {
    await this.ensureReady();
    return this.onboarding.fetchPageList();
  }

  async saveOnboardingPageSelection(payload) {
    await this.ensureReady();
    if (ONBOARDING_DISABLED) {
      return { ok: false, message: 'Onboarding is currently disabled.' };
    }
    const result = await this.onboarding.selectPages(payload);
    const statusSnapshot = await this.testAllConnections();
    return {
      ...result,
      pages: statusSnapshot.pages,
      statuses: statusSnapshot.results
    };
  }

  async testConnection() {
    await this.ensureReady();
    if (ONBOARDING_DISABLED) {
      return this.onboarding.testConnection();
    }
    return this.onboarding.testConnection();
  }

  async _syncRendererPages(pages = []) {
    const sanitized = pages.map((page) => ({ id: page.id, name: page.name }));
    this.rendererState.settings.pages = sanitized;
    if (!sanitized.length) {
      this.rendererState.settings.defaultPageId = '';
    } else if (!this.rendererState.settings.defaultPageId || !sanitized.some((page) => page.id === this.rendererState.settings.defaultPageId)) {
      this.rendererState.settings.defaultPageId = sanitized[0].id;
    }
    this.rendererState = await stateStore.saveRendererState(this.rendererState);
    return sanitized;
  }

  async testAllConnections() {
    await this.ensureReady();
    const pages = await this._refreshPageTokens();
    const sanitized = await this._syncRendererPages(pages);
    if (!pages.length) {
      return {
        mode: ONBOARDING_DISABLED ? 'local-only' : 'live',
        results: [],
        pages: sanitized
      };
    }
    if (ONBOARDING_DISABLED) {
      const results = sanitized.map((page) => ({
        pageId: page.id,
        ok: true,
        message: 'Local-only mode: live token validation is disabled.',
        pageName: page.name
      }));
      return { mode: 'local-only', results, pages: sanitized };
    }
    const results = await Promise.all(pages.map((page) => this._testPage(page)));
    return { mode: 'live', results, pages: sanitized };
  }

  async _refreshPageTokens() {
    if (ONBOARDING_DISABLED) {
      const pages = await this.onboarding.ensureLocalTestPage();
      this.pageTokens.clear();
      pages.forEach((page) => {
        if (page.id && page.access_token) {
          this.pageTokens.set(page.id, page.access_token);
        }
      });
      return pages;
    }
    let pages = [];
    try {
      pages = await this.onboarding.fetchPageList();
    } catch {
      return [];
    }
    this.pageTokens.clear();
    pages.forEach((page) => {
      if (page.id && page.access_token) {
        this.pageTokens.set(page.id, page.access_token);
      }
    });
    return pages;
  }

  async _testPage(page) {
    const target = new URL(`https://graph.facebook.com/${page.id}`);
    target.searchParams.set('fields', 'id,name');
    target.searchParams.set('access_token', page.access_token || '');
    try {
      await oauthClient.fetchJson(target.toString());
      return { pageId: page.id, ok: true, message: 'Page token validated.', pageName: page.name };
    } catch (error) {
      const isOAuthError = Number(error?.payload?.error?.code) === 190;
      const message = isOAuthError
        ? 'Meta rejected this token. Reconnect Meta to refresh Page access.'
        : (error.message || 'Validation failed.');
      return { pageId: page.id, ok: false, message, pageName: page.name };
    }
  }

  async fetchMetricsOverview(payload) {
    await this.ensureReady();
    const pageId = payload?.pageId || this.rendererState.settings?.defaultPageId || '';
    const page = (this.rendererState.settings?.pages || []).find((entry) => entry.id === pageId) || null;
    const days = Math.max(1, Number(payload?.days) || 28);
    const postLimit = Math.max(1, Number(payload?.postLimit) || 12);
    const today = new Date();
    const publishedItems = this.rendererState.queueItems
      .filter((item) => item.pageId === pageId && item.status === 'published')
      .sort((a, b) => new Date(b.publishedAt || b.createdAt || 0).getTime() - new Date(a.publishedAt || a.createdAt || 0).getTime());

    const daily = Array.from({ length: days }, (_, index) => {
      const date = new Date(today);
      date.setDate(today.getDate() - (days - index - 1));
      const dateKey = date.toISOString().slice(0, 10);
      const publishedThatDay = publishedItems.filter((item) => (item.publishedAt || '').slice(0, 10) === dateKey);
      const queuedThatDay = this.rendererState.scheduleSlots.filter((slot) => (slot.scheduledAt || '').slice(0, 10) === dateKey).length;
      const publishedCount = publishedThatDay.length;
      return {
        date: date.toISOString(),
        page_impressions: publishedCount * 180 + queuedThatDay * 35,
        page_impressions_unique: publishedCount * 120 + queuedThatDay * 20,
        page_post_engagements: publishedCount * 24 + queuedThatDay * 6
      };
    });

    const totals = daily.reduce((accumulator, row) => ({
      page_impressions: accumulator.page_impressions + row.page_impressions,
      page_impressions_unique: accumulator.page_impressions_unique + row.page_impressions_unique,
      page_post_engagements: accumulator.page_post_engagements + row.page_post_engagements
    }), {
      page_impressions: 0,
      page_impressions_unique: 0,
      page_post_engagements: 0
    });

    const latest = daily[daily.length - 1] || {
      page_impressions: 0,
      page_impressions_unique: 0,
      page_post_engagements: 0
    };

    const posts = publishedItems.slice(0, postLimit).map((item, index) => ({
      createdTime: item.publishedAt || item.createdAt || new Date().toISOString(),
      messagePreview: String(item.text || '').slice(0, 160),
      permalinkUrl: '',
      reactions: 18 + index * 3,
      comments: item.firstComment ? 1 : 0,
      shares: index % 3,
      insights: {
        post_impressions: 140 + index * 25,
        post_impressions_unique: 95 + index * 18,
        post_engaged_users: 22 + index * 4
      }
    }));

    const summary = {
      pageId,
      pageName: page?.name || 'Selected Page',
      followersCount: page ? 100 + publishedItems.length * 5 : 0,
      fanCount: page ? 100 + publishedItems.length * 5 : 0,
      totals,
      latest
    };

    return {
      summary,
      daily,
      posts
    };
  }

  async pickMedia() {
    return { canceled: true };
  }

  async generateComment() {
    await this.ensureReady();
    await this._ensureCommentFields();
    const comment = this.commentGenerator.randomComment();
    await this.persistCommentState();
    return { comment: comment || "" };
  }

  async publishQueueItemNow(queueItemId) {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    const item = this.rendererState.queueItems.find((entry) => entry.id === queueItemId);
    if (!item) {
      throw new Error('Queue item not found.');
    }
    if (item.status === 'published' && (item.publishedPostId || item.publishedObjectId)) {
      return { ok: true, postId: item.publishedPostId || item.publishedObjectId };
    }
    const existingPublish = findCategoryPublishForDay(this.rendererState.queueItems, {
      pageId: item.pageId,
      categoryId: item.categoryId,
      excludeQueueItemId: item.id
    });
    if (existingPublish) {
      item.errorMessage = buildCategoryPublishConflictMessage(existingPublish);
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
      throw new Error(item.errorMessage);
    }
    const token = this.pageTokens.get(item.pageId);
    const shouldCallGraph = shouldUseLivePublish({ onboardingDisabled: ONBOARDING_DISABLED, token });
    if (!shouldCallGraph) {
      item.publishedPostId = item.publishedPostId || `local-${item.id}`;
      item.status = 'published';
      item.publishedAt = new Date().toISOString();
      item.errorMessage = ONBOARDING_DISABLED
        ? 'Publish simulated because onboarding is disabled.'
        : 'No Page token available; publish simulated.';
      item.firstCommentStatus = item.firstComment ? 'pending' : 'none';
      item.firstCommentLastTargets = [item.publishedPostId];
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
      return { ok: true, postId: item.publishedPostId };
    }
    try {
      const message = item.text || '';
      const publishableMediaPath = item.finalMediaPath || item.mediaPath || '';
      const postResult = publishableMediaPath && item.type === 'image'
        ? await oauthClient.publishPhoto({
            pageId: item.pageId,
            accessToken: token,
            caption: message || 'Omlette post',
            filePath: publishableMediaPath
          })
        : await oauthClient.publishFeed({
            pageId: item.pageId,
            accessToken: token,
            message: message || 'Omlette post'
          });
      item.publishedObjectId = postResult.id || item.publishedObjectId || '';
      item.publishedPostId = postResult.post_id || postResult.id || item.publishedPostId || '';
      item.status = 'published';
      item.publishedAt = new Date().toISOString();
      item.errorMessage = '';
      if (item.firstComment) {
        try {
          const commentResult = await oauthClient.createComment({
            objectId: item.publishedPostId || item.publishedObjectId,
            accessToken: token,
            message: item.firstComment
          });
          item.publishedCommentId = commentResult.id || item.publishedCommentId || '';
          item.firstCommentStatus = 'published';
          item.firstCommentLastTargets = [item.publishedPostId];
        } catch (commentError) {
          item.firstCommentStatus = 'failed';
          item.firstCommentLastError = commentError.message || commentError.toString();
        }
      } else {
        item.firstCommentStatus = 'none';
      }
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
      return { ok: true, postId: item.publishedPostId };
    } catch (error) {
      item.status = 'failed';
      item.errorMessage = error.message || 'Publish failed.';
      this.rendererState = await stateStore.saveRendererState(this.rendererState);
      throw error;
    }
  }

  async runPublisherNow() {
    await this.ensureReady();
    const queued = this.rendererState.queueItems.filter((item) => item.status === 'queued').map((item) => item.id);
    for (const id of queued) {
      try {
        await this.publishQueueItemNow(id);
      } catch {
        // swallow to allow continuing
      }
    }
    return { ok: true };
  }

  async _renderFrameToSvg(payload = {}, mode = 'preview') {
    await this.ensureReady();
    const inputPath = String(payload.inputPath || '').trim();
    if (!inputPath) {
      throw new Error('Choose an image before generating a frame.');
    }
    await fs.promises.access(inputPath, fs.constants.R_OK);
    await fs.promises.mkdir(FRAME_RENDER_DIR, { recursive: true });

    const settings = sanitizeFrameSettings(payload.settings || {});
    const sourceSize = resolveSourceImageSize(inputPath);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const baseName = safeOutputBaseName(inputPath);
    const executionSeed = mode === 'preview'
      ? (settings.recipeShuffleSeed || `${inputPath}:${settings.pattern_mode}:${settings.selectedPatternNames?.join(',')}:${settings.borderColors?.join(',')}:${settings.backgroundColors?.join(',')}:${settings.patternColors?.join(',')}`)
      : (settings.recipeShuffleSeed || `${inputPath}:${timestamp}:${mode}:${Math.random()}`);
    const recipeColors = resolveRecipeColors(settings, executionSeed);
    const executionPatterns = resolveExecutionPatterns(settings, executionSeed);
    const renderSettings = {
      ...settings,
      backgroundColor: recipeColors.backgroundColor,
      borderColor: recipeColors.borderColor,
      patternColor: recipeColors.patternColor,
      patternColorSecondary: recipeColors.patternGradientColor
    };
    const renderGeometry = buildFrameGeometry(sourceSize, renderSettings);

    const sourceDataUrl = await fileToDataUrl(inputPath);
    const defs = [];
    const body = [];
    const usedPatternLabel = executionPatterns[0] || renderSettings.pattern_mode || 'circles';

    body.push(`<rect width="${DEFAULT_FRAME_OUTPUT.width}" height="${DEFAULT_FRAME_OUTPUT.height}" fill="#FFFFFF" />`);

    if (renderGeometry.backgroundBand > 0) {
      defs.push(buildPatternMarkup(
        usedPatternLabel,
        DEFAULT_FRAME_OUTPUT.width,
        DEFAULT_FRAME_OUTPUT.height,
        renderSettings.patternColor,
        renderSettings.patternDensity,
        renderSettings.patternColorSecondary
      ));
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="${escapeXml(renderSettings.backgroundColor)}" />`);
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="url(#${usedPatternLabel})" />`);
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="#FFFFFF" />`);
    }

    if (renderGeometry.borderThickness > 0) {
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="${escapeXml(renderSettings.borderColor)}" />`);
    }

    const imageClipId = `image-clip-${timestamp}`;
    defs.push(`<clipPath id="${imageClipId}"><rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" rx="4" ry="4" /></clipPath>`);
    body.push(`<rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" fill="#FFFFFF" />`);
    body.push(`<image href="${sourceDataUrl}" x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${imageClipId})" />`);

    const cornerAsset = this.frameMaker.cornerIcons.find((entry) => entry.id === renderSettings.cornerAssetId);
    if (cornerAsset?.path) {
      try {
        const cornerDataUrl = await fileToDataUrl(cornerAsset.path);
        const baseUnit = Math.min(renderGeometry.imageWidth, renderGeometry.imageHeight);
        let iconSize = Math.max(28, baseUnit * (renderSettings.iconScalePercent / 100));
        if (renderSettings.iconPlacement === 'all-out' && renderGeometry.backgroundBand > 0) {
          iconSize = Math.min(iconSize, Math.max(24, renderGeometry.backgroundBand * 1.35));
        }
        const imageRight = renderGeometry.imageX + renderGeometry.imageWidth;
        const imageBottom = renderGeometry.imageY + renderGeometry.imageHeight;
        const outerRight = renderGeometry.outerX + renderGeometry.outerWidth;
        const outerBottom = renderGeometry.outerY + renderGeometry.outerHeight;
        let iconX = renderGeometry.imageX;
        let iconY = renderGeometry.imageY;
        const placement = renderGeometry.backgroundBand === 0 && renderSettings.iconPlacement !== 'all-in'
          ? 'all-in'
          : renderSettings.iconPlacement;

        if (placement === 'half-overlap') {
          iconX = renderSettings.iconCorner.includes('right') ? imageRight - iconSize / 2 : renderGeometry.imageX - iconSize / 2;
          iconY = renderSettings.iconCorner.includes('bottom') ? imageBottom - iconSize / 2 : renderGeometry.imageY - iconSize / 2;
        } else if (placement === 'all-out') {
          iconX = renderSettings.iconCorner.includes('right') ? outerRight - iconSize : renderGeometry.outerX;
          iconY = renderSettings.iconCorner.includes('bottom') ? outerBottom - iconSize : renderGeometry.outerY;
        } else {
          iconX = renderSettings.iconCorner.includes('right') ? imageRight - iconSize : renderGeometry.imageX;
          iconY = renderSettings.iconCorner.includes('bottom') ? imageBottom - iconSize : renderGeometry.imageY;
        }

        body.push(
          `<image href="${cornerDataUrl}" x="${iconX.toFixed(2)}" y="${iconY.toFixed(2)}" width="${iconSize.toFixed(2)}" height="${iconSize.toFixed(2)}" preserveAspectRatio="xMidYMid meet" opacity="${(renderSettings.iconOpacityPercent / 100).toFixed(3)}" />`
        );
      } catch {}
    }

    const svg = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${DEFAULT_FRAME_OUTPUT.width}" height="${DEFAULT_FRAME_OUTPUT.height}" viewBox="0 0 ${DEFAULT_FRAME_OUTPUT.width} ${DEFAULT_FRAME_OUTPUT.height}">`,
      defs.length ? `<defs>${defs.join('')}</defs>` : '',
      body.join(''),
      '</svg>'
    ].join('');

    const suffix = mode === 'preview' ? 'preview' : 'saved';
    const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    const renderedImage = nativeImage.createFromDataURL(svgDataUrl);
    let outputPath = path.join(FRAME_RENDER_DIR, `${baseName}-${suffix}-${timestamp}.png`);
    let outputFormat = 'png';
    if (!renderedImage.isEmpty()) {
      await fs.promises.writeFile(outputPath, renderedImage.toPNG());
    } else {
      outputPath = path.join(FRAME_RENDER_DIR, `${baseName}-${suffix}-${timestamp}.svg`);
      outputFormat = 'svg';
      await fs.promises.writeFile(outputPath, svg, 'utf8');
    }
    return {
      outputPath,
      outputFormat,
      usedPattern: usedPatternLabel,
      saved: mode !== 'preview',
      settings: renderSettings
    };
  }

  async previewFrame(payload) {
    const result = await this._renderFrameToSvg(payload, 'preview');
    await this.setFrameWorkingSettings(payload?.settings || {});
    return result;
  }

  async processFrame(payload) {
    const result = await this._renderFrameToSvg(payload, 'saved');
    await this.setFrameWorkingSettings(payload?.settings || {});
    return result;
  }

  async getFramePatterns() {
    await this.ensureReady();
    return this.frameMaker.patterns.map((pattern) => ({ ...pattern }));
  }

  async getFramePalettes() {
    await this.ensureReady();
    return this.frameMaker.palettes.map((palette) => ({ ...palette, colors: palette.colors.slice() }));
  }

  async getFrameGraphics(type) {
    await this.ensureReady();
    return this.frameMaker.listGraphics(type).map((entry) => ({ ...entry }));
  }

  async getFrameProfiles() {
    await this.ensureReady();
    return this.frameMaker.listProfiles().map((entry) => ({
      ...entry,
      settings: { ...entry.settings }
    }));
  }

  async getFrameConfig() {
    await this.ensureReady();
    return this.frameMaker.snapshot();
  }

  async addFramePalette(name, colors) {
    const palette = this.frameMaker.addPalette(name, colors);
    await this.persistFrameState();
    return palette;
  }

  async lockFramePalette(name) {
    const palette = this.frameMaker.lockPalette(name);
    await this.persistFrameState();
    return palette;
  }

  async addFramePattern(name, description) {
    const pattern = this.frameMaker.addPattern(name, description);
    await this.persistFrameState();
    return pattern;
  }

  async lockFramePattern(name) {
    const pattern = this.frameMaker.lockPattern(name);
    await this.persistFrameState();
    return pattern;
  }

  async setSelectedFramePalette(name) {
    const selected = this.frameMaker.setSelectedPalette(name);
    await this.persistFrameState();
    return selected;
  }

  async setSelectedFramePattern(name) {
    const selected = this.frameMaker.setSelectedPattern(name);
    await this.persistFrameState();
    return selected;
  }

  async importFrameGraphics(type, assets) {
    await this.ensureReady();
    const imported = Array.isArray(assets)
      ? assets.map((entry) => this.frameMaker.importGraphic(type, entry))
      : [];
    await this.persistFrameState();
    return imported;
  }

  async setSelectedFrameGraphic(type, id) {
    await this.ensureReady();
    const selected = this.frameMaker.setSelectedGraphic(type, id);
    await this.persistFrameState();
    return selected;
  }

  async saveFrameProfile(name, settings) {
    await this.ensureReady();
    const profile = this.frameMaker.saveProfile(name, settings);
    await this.persistFrameState();
    return profile;
  }

  async setSelectedFrameProfile(id) {
    await this.ensureReady();
    const profile = this.frameMaker.setSelectedProfile(id);
    await this.persistFrameState();
    return profile;
  }

  async setFrameBuilderMode(mode) {
    await this.ensureReady();
    const builderMode = this.frameMaker.setBuilderMode(mode);
    await this.persistFrameState();
    return builderMode;
  }

  async setFrameWorkingSettings(settings) {
    await this.ensureReady();
    const nextSettings = this.frameMaker.setWorkingSettings(settings);
    await this.persistFrameState();
    return nextSettings;
  }

  async lockFrameProfile(id) {
    await this.ensureReady();
    const profile = this.frameMaker.lockProfile(id);
    await this.persistFrameState();
    return profile;
  }

  async persistFrameState() {
    const snapshot = this.frameMaker.snapshot();
    this.frameMakerState = snapshot;
    await stateStore.saveFrameMakerState(snapshot);
    return snapshot;
  }

  async persistCommentState() {
    const snapshot = { fields: this.commentGenerator.snapshot() };
    this.commentState = snapshot;
    await stateStore.saveCommentState(snapshot);
    return snapshot;
  }

  async _ensureCommentFields() {
    if ((this.commentGenerator.snapshot?.() || []).length === 0) {
      const defaultState = await stateStore.loadCommentState();
      this.commentGenerator.hydrate(defaultState.fields || defaultState);
    }
  }

  async getCommentFields() {
    await this.ensureReady();
    await this._ensureCommentFields();
    return this.commentGenerator.snapshot();
  }

  async addCommentField(name, entries = []) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const field = this.commentGenerator.addBucket(name, { alwaysInclude: true });
    if (Array.isArray(entries)) {
      entries.forEach((entry) => {
        this.commentGenerator.addEntry(field.id, entry);
      });
    }
    await this.persistCommentState();
    return field;
  }

  async addCommentEntry(fieldId, entry) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.addEntry(fieldId, entry);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async updateCommentField(fieldId, updates) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.updateBucket(fieldId, updates);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async removeCommentField(fieldId) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const removed = this.commentGenerator.removeBucket(fieldId);
    if (removed) {
      await this.persistCommentState();
    }
    return removed;
  }

  async updateCommentEntry(fieldId, entryId, updates) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const result = this.commentGenerator.updateEntry(fieldId, entryId, updates);
    if (result) {
      await this.persistCommentState();
    }
    return result;
  }

  async removeCommentEntry(fieldId, entryId) {
    await this.ensureReady();
    await this._ensureCommentFields();
    const removed = this.commentGenerator.removeEntry(fieldId, entryId);
    if (removed) {
      await this.persistCommentState();
    }
    return removed;
  }
}

module.exports = BackendService;
