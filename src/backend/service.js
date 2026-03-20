const fs = require('fs');
const os = require('os');
const path = require('path');
const { nativeImage } = require('electron');
const { URL } = require('url');

const OnboardingManager = require('../../modules/onboarding/token-manager');
const oauthClient = require('../../modules/onboarding/oauth-client');
const FrameMakerSettings = require('../../modules/frame-maker/frame-maker');
const CommentGenerator = require('../../modules/comment-generator/comment-schema');
const stateStore = require('./state-store');
const ONBOARDING_DISABLED = process.env.OMLETTE_DISABLE_ONBOARDING !== '0';
const DEFAULT_FRAME_OUTPUT = { width: 1600, height: 1045 };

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

function clamp(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, numeric));
}

function sanitizeFrameSettings(settings = {}) {
  return {
    builderMode: settings?.builderMode === 'advanced' ? 'advanced' : 'basic',
    profileId: String(settings?.profileId || ''),
    pattern_mode: String(settings?.pattern_mode || settings?.pattern || 'circles'),
    backgroundBand: clamp(settings?.backgroundBand, 0, 120, 56),
    borderMode: settings?.borderMode === 'none' ? 'none' : 'custom',
    border_width: clamp(settings?.border_width, 1, 120, 24),
    borderColor: String(settings?.borderColor || '#2F6BFF'),
    backgroundColor: String(settings?.backgroundColor || '#F6F4EF'),
    patternColor: String(settings?.patternColor || '#1E3A8A'),
    patternColorSecondary: String(settings?.patternColorSecondary || '#60A5FA'),
    patternDensity: clamp(settings?.patternDensity, 10, 100, 52),
    backgroundAssetId: String(settings?.backgroundAssetId || ''),
    frameAssetId: String(settings?.frameAssetId || ''),
    cornerAssetId: String(settings?.cornerAssetId || ''),
    iconCorner: String(settings?.iconCorner || 'top-right'),
    iconPlacement: String(settings?.iconPlacement || 'half-overlap'),
    iconScalePercent: clamp(settings?.iconScalePercent, 10, 100, 34),
    iconOpacityPercent: clamp(settings?.iconOpacityPercent, 0, 100, 100),
    jitterEnabled: Boolean(settings?.jitterEnabled)
  };
}

function backgroundBandPixels(value) {
  return clamp(value, 0, 120, 56);
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function createSeededRandom(seedInput) {
  let seed = 0;
  const source = String(seedInput || 'omlette-frame');
  for (let index = 0; index < source.length; index += 1) {
    seed = (seed * 31 + source.charCodeAt(index)) >>> 0;
  }
  if (seed === 0) {
    seed = 0x12345678;
  }
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
}

function jitterOffset(random, span) {
  return (random() * 2 - 1) * span;
}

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

function buildFrameGeometry(sourceSize, settings) {
  const maxBaseWidth = 1200;
  const maxBaseHeight = 1200;
  const sourceWidth = Math.max(1, Number(sourceSize?.width) || DEFAULT_FRAME_OUTPUT.width);
  const sourceHeight = Math.max(1, Number(sourceSize?.height) || DEFAULT_FRAME_OUTPUT.height);
  const scale = Math.min(maxBaseWidth / sourceWidth, maxBaseHeight / sourceHeight, 1);
  const baseWidth = Math.max(280, Math.round(sourceWidth * scale));
  const baseHeight = Math.max(280, Math.round(sourceHeight * scale));
  const backgroundBand = backgroundBandPixels(settings.backgroundBand);
  const borderThickness = settings.borderMode === 'none' ? 0 : clamp(settings.border_width, 1, 120, 24);
  const outerWidth = baseWidth + (backgroundBand + borderThickness) * 2;
  const outerHeight = baseHeight + (backgroundBand + borderThickness) * 2;
  const outerX = Math.round((DEFAULT_FRAME_OUTPUT.width - outerWidth) / 2);
  const outerY = Math.round((DEFAULT_FRAME_OUTPUT.height - outerHeight) / 2);
  const borderX = outerX + backgroundBand;
  const borderY = outerY + backgroundBand;
  const borderWidth = outerWidth - backgroundBand * 2;
  const borderHeight = outerHeight - backgroundBand * 2;
  const imageX = borderX + borderThickness;
  const imageY = borderY + borderThickness;
  const imageWidth = borderWidth - borderThickness * 2;
  const imageHeight = borderHeight - borderThickness * 2;
  return {
    backgroundBand,
    borderThickness,
    baseWidth,
    baseHeight,
    outerWidth,
    outerHeight,
    outerX,
    outerY,
    borderX,
    borderY,
    borderWidth,
    borderHeight,
    imageX,
    imageY,
    imageWidth,
    imageHeight
  };
}

function buildPatternMarkup(patternId, width, height, patternColor, density, patternColorSecondary = '#60A5FA') {
  const normalizedDensity = clamp(density, 10, 100, 52);
  const spacing = Math.max(14, 62 - normalizedDensity * 0.42);
  const size = Math.max(8, 30 - normalizedDensity * 0.18);
  const half = spacing / 2;
  let shapes = '';
  let patternWidth = spacing;
  let patternHeight = spacing;
  switch (patternId) {
    case 'top-to-bottom-gradient':
      return `<linearGradient id="${patternId}" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="${escapeXml(patternColor)}" /><stop offset="100%" stop-color="${escapeXml(patternColorSecondary)}" /></linearGradient>`;
    case 'side-to-side-gradient':
      return `<linearGradient id="${patternId}" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="${escapeXml(patternColor)}" /><stop offset="100%" stop-color="${escapeXml(patternColorSecondary)}" /></linearGradient>`;
    case 'horizontal-stripes': {
      const stripeHeight = Math.max(8, 34 - normalizedDensity * 0.22);
      patternHeight = stripeHeight * 2;
      patternWidth = Math.max(24, width);
      shapes = `<rect width="${patternWidth}" height="${stripeHeight}" fill="${escapeXml(patternColor)}" />`;
      break;
    }
    case 'vertical-stripes': {
      const stripeWidth = Math.max(8, 34 - normalizedDensity * 0.22);
      patternWidth = stripeWidth * 2;
      patternHeight = Math.max(24, height);
      shapes = `<rect width="${stripeWidth}" height="${patternHeight}" fill="${escapeXml(patternColor)}" />`;
      break;
    }
    case 'diagonal-stripes': {
      const stripeWidth = Math.max(10, 30 - normalizedDensity * 0.16);
      patternWidth = stripeWidth * 4;
      patternHeight = stripeWidth * 4;
      shapes = [
        `<path d="M -${stripeWidth} ${patternHeight} L ${patternWidth} -${stripeWidth}" stroke="${escapeXml(patternColor)}" stroke-width="${stripeWidth}" stroke-linecap="square" />`,
        `<path d="M -${stripeWidth} ${patternHeight * 2} L ${patternWidth * 2} -${stripeWidth}" stroke="${escapeXml(patternColor)}" stroke-width="${stripeWidth}" stroke-linecap="square" />`
      ].join('');
      break;
    }
    case 'cross-lines': {
      const lineGap = Math.max(14, 54 - normalizedDensity * 0.36);
      const lineWidth = Math.max(1, 5 - normalizedDensity * 0.03);
      patternWidth = lineGap;
      patternHeight = lineGap;
      shapes = [
        `<path d="M 0 0 H ${lineGap} M 0 0 V ${lineGap}" stroke="${escapeXml(patternColor)}" stroke-width="${lineWidth}" />`
      ].join('');
      break;
    }
    case 'checkerboard': {
      const tileSize = Math.max(16, 46 - normalizedDensity * 0.22);
      patternWidth = tileSize * 2;
      patternHeight = tileSize * 2;
      shapes = [
        `<rect width="${tileSize}" height="${tileSize}" fill="${escapeXml(patternColor)}" />`,
        `<rect x="${tileSize}" y="${tileSize}" width="${tileSize}" height="${tileSize}" fill="${escapeXml(patternColor)}" />`
      ].join('');
      break;
    }
    case 'chevrons': {
      const step = Math.max(24, 72 - normalizedDensity * 0.34);
      const amplitude = Math.max(10, step * 0.32);
      const strokeWidth = Math.max(3, 8 - normalizedDensity * 0.04);
      patternWidth = step;
      patternHeight = step;
      shapes = `<path d="M 0 0 L ${step / 2} ${amplitude} L ${step} 0" fill="none" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" />`;
      break;
    }
    case 'sunburst': {
      const radius = Math.max(width, height);
      const spokeCount = Math.max(14, Math.round(normalizedDensity / 3));
      const segments = [];
      for (let spoke = 0; spoke < spokeCount; spoke += 1) {
        const angle = (Math.PI * 2 * spoke) / spokeCount;
        const x2 = width / 2 + Math.cos(angle) * radius;
        const y2 = height / 2 + Math.sin(angle) * radius;
        segments.push(`<line x1="${width / 2}" y1="${height / 2}" x2="${x2}" y2="${y2}" stroke="${escapeXml(patternColor)}" stroke-opacity="${(0.12 + (spoke % 2) * 0.08).toFixed(3)}" stroke-width="${Math.max(14, radius / 16)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = segments.join('');
      break;
    }
    case 'concentric-rings': {
      const radiusStep = Math.max(18, 66 - normalizedDensity * 0.3);
      const rings = [];
      for (let radius = radiusStep; radius < Math.max(width, height); radius += radiusStep) {
        const opacity = Math.max(0.12, 0.4 - radius / Math.max(width, height) * 0.25);
        rings.push(`<circle cx="${width / 2}" cy="${height / 2}" r="${radius}" fill="none" stroke="${escapeXml(patternColor)}" stroke-opacity="${opacity.toFixed(3)}" stroke-width="${Math.max(8, 22 - normalizedDensity * 0.12)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = rings.join('');
      break;
    }
    case 'speckles': {
      const count = Math.max(90, normalizedDensity * 7);
      const dotSize = Math.max(2, 7 - normalizedDensity * 0.03);
      const dots = [];
      for (let index = 0; index < count; index += 1) {
        const x = (((index * 47) % 1000) / 1000) * width;
        const y = (((index * 91) % 1000) / 1000) * height;
        const radius = dotSize * (0.35 + (((index * 17) % 100) / 100));
        const opacity = 0.18 + ((((index * 13) % 100) / 100) * 0.42);
        dots.push(`<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${radius.toFixed(2)}" fill="${escapeXml(patternColor)}" fill-opacity="${opacity.toFixed(3)}" />`);
      }
      patternWidth = width;
      patternHeight = height;
      shapes = dots.join('');
      break;
    }
    case 'woven-dash': {
      const gap = Math.max(20, 58 - normalizedDensity * 0.34);
      const dash = Math.max(10, 26 - normalizedDensity * 0.12);
      const strokeWidth = Math.max(2, 7 - normalizedDensity * 0.04);
      patternWidth = gap;
      patternHeight = gap;
      shapes = [
        `<line x1="${gap / 2 - dash / 2}" y1="${gap / 2}" x2="${gap / 2 + dash / 2}" y2="${gap / 2}" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`,
        `<line x1="${gap / 2}" y1="${gap / 2 - dash / 2}" x2="${gap / 2}" y2="${gap / 2 + dash / 2}" stroke="${escapeXml(patternColor)}" stroke-width="${strokeWidth}" stroke-linecap="round" />`
      ].join('');
      break;
    }
    case 'squares':
      shapes = `<rect x="${half - size / 2}" y="${half - size / 2}" width="${size}" height="${size}" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'triangles':
      shapes = `<path d="M ${half} ${half - size / 1.1} L ${half - size / 1.1} ${half + size / 1.1} L ${half + size / 1.1} ${half + size / 1.1} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'diamonds':
      shapes = `<path d="M ${half} ${half - size / 1.35} L ${half + size / 1.35} ${half} L ${half} ${half + size / 1.35} L ${half - size / 1.35} ${half} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'hearts':
      shapes = `<path d="M ${half} ${half + size * 0.42} C ${half + size * 0.9} ${half - size * 0.12}, ${half + size * 0.9} ${half - size * 0.92}, ${half} ${half - size * 0.58} C ${half - size * 0.9} ${half - size * 0.92}, ${half - size * 0.9} ${half - size * 0.12}, ${half} ${half + size * 0.42} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'stars':
      shapes = `<path d="M ${half} ${half - size * 0.52} L ${half + size * 0.14} ${half - size * 0.16} L ${half + size * 0.52} ${half - size * 0.16} L ${half + size * 0.22} ${half + size * 0.06} L ${half + size * 0.34} ${half + size * 0.44} L ${half} ${half + size * 0.22} L ${half - size * 0.34} ${half + size * 0.44} L ${half - size * 0.22} ${half + size * 0.06} L ${half - size * 0.52} ${half - size * 0.16} L ${half - size * 0.14} ${half - size * 0.16} Z" fill="${escapeXml(patternColor)}" />`;
      break;
    case 'circles':
    default:
      shapes = `<circle cx="${half}" cy="${half}" r="${size / 2}" fill="${escapeXml(patternColor)}" />`;
      break;
  }

  return `<pattern id="${patternId}" patternUnits="userSpaceOnUse" width="${patternWidth}" height="${patternHeight}">${shapes}</pattern>`;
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
      return { pageId: page.id, ok: false, message: error.message || 'Validation failed.', pageName: page.name };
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
    return { comment: comment || 'Omlette comment placeholder.' };
  }

  async publishQueueItemNow(queueItemId) {
    await this.ensureReady();
    await this._refreshPageTokens().catch(() => {});
    const item = this.rendererState.queueItems.find((entry) => entry.id === queueItemId);
    if (!item) {
      throw new Error('Queue item not found.');
    }
    const token = this.pageTokens.get(item.pageId);
    const shouldCallGraph = !ONBOARDING_DISABLED && Boolean(token);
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
    const geometry = buildFrameGeometry(sourceSize, settings);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const baseName = safeOutputBaseName(inputPath);
    const random = createSeededRandom(
      settings.jitterEnabled
        ? `${inputPath}:${timestamp}:${mode}:${Math.random()}`
        : `${inputPath}:${settings.pattern_mode}:${mode}`
    );

    const jitter = settings.jitterEnabled
      ? {
          backgroundBand: Math.round(jitterOffset(random, 6)),
          borderWidth: Math.round(jitterOffset(random, 5)),
          patternDensity: Math.round(jitterOffset(random, 10)),
          iconScale: jitterOffset(random, 4),
          iconOpacity: jitterOffset(random, 10),
          iconX: jitterOffset(random, 12),
          iconY: jitterOffset(random, 12)
        }
      : {
          backgroundBand: 0,
          borderWidth: 0,
          patternDensity: 0,
          iconScale: 0,
          iconOpacity: 0,
          iconX: 0,
          iconY: 0
        };

    const renderSettings = {
      ...settings,
      backgroundBand: clamp(settings.backgroundBand + jitter.backgroundBand, 0, 120, settings.backgroundBand),
      border_width: clamp(settings.border_width + jitter.borderWidth, 1, 120, settings.border_width),
      patternDensity: clamp(settings.patternDensity + jitter.patternDensity, 10, 100, settings.patternDensity),
      iconScalePercent: clamp(settings.iconScalePercent + jitter.iconScale, 10, 100, settings.iconScalePercent),
      iconOpacityPercent: clamp(settings.iconOpacityPercent + jitter.iconOpacity, 0, 100, settings.iconOpacityPercent)
    };
    const renderGeometry = buildFrameGeometry(sourceSize, renderSettings);

    const sourceDataUrl = await fileToDataUrl(inputPath);
    const defs = [];
    const body = [];
    const normalizedPattern = renderSettings.pattern_mode || 'circles';

    body.push(`<rect width="${DEFAULT_FRAME_OUTPUT.width}" height="${DEFAULT_FRAME_OUTPUT.height}" fill="#FFFFFF" />`);

    if (renderGeometry.backgroundBand > 0) {
      defs.push(buildPatternMarkup(
        normalizedPattern,
        DEFAULT_FRAME_OUTPUT.width,
        DEFAULT_FRAME_OUTPUT.height,
        renderSettings.patternColor,
        renderSettings.patternDensity,
        renderSettings.patternColorSecondary
      ));
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="${escapeXml(renderSettings.backgroundColor)}" />`);
      const patternFill = normalizedPattern === 'top-to-bottom-gradient' || normalizedPattern === 'side-to-side-gradient'
        ? `url(#${normalizedPattern})`
        : `url(#${normalizedPattern})`;
      body.push(`<rect x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" fill="${patternFill}" />`);
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="#FFFFFF" />`);
    }

    if (renderGeometry.borderThickness > 0) {
      body.push(`<rect x="${renderGeometry.borderX}" y="${renderGeometry.borderY}" width="${renderGeometry.borderWidth}" height="${renderGeometry.borderHeight}" fill="${escapeXml(renderSettings.borderColor)}" />`);
    }

    const imageClipId = `image-clip-${timestamp}`;
    defs.push(`<clipPath id="${imageClipId}"><rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" rx="4" ry="4" /></clipPath>`);
    body.push(`<rect x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" fill="#FFFFFF" />`);
    body.push(`<image href="${sourceDataUrl}" x="${renderGeometry.imageX}" y="${renderGeometry.imageY}" width="${renderGeometry.imageWidth}" height="${renderGeometry.imageHeight}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${imageClipId})" />`);

    const backgroundAsset = this.frameMaker.backgrounds.find((entry) => entry.id === renderSettings.backgroundAssetId);
    if (backgroundAsset?.path) {
      try {
        const backgroundDataUrl = await fileToDataUrl(backgroundAsset.path);
        body.push(`<image href="${backgroundDataUrl}" x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" preserveAspectRatio="xMidYMid slice" opacity="0.34" />`);
      } catch {}
    }

    const frameAsset = this.frameMaker.frames.find((entry) => entry.id === renderSettings.frameAssetId);
    if (frameAsset?.path) {
      try {
        const frameDataUrl = await fileToDataUrl(frameAsset.path);
        body.push(`<image href="${frameDataUrl}" x="${renderGeometry.outerX}" y="${renderGeometry.outerY}" width="${renderGeometry.outerWidth}" height="${renderGeometry.outerHeight}" preserveAspectRatio="xMidYMid meet" />`);
      } catch {}
    }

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
          `<image href="${cornerDataUrl}" x="${(iconX + jitter.iconX).toFixed(2)}" y="${(iconY + jitter.iconY).toFixed(2)}" width="${iconSize.toFixed(2)}" height="${iconSize.toFixed(2)}" preserveAspectRatio="xMidYMid meet" opacity="${(renderSettings.iconOpacityPercent / 100).toFixed(3)}" />`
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
      usedPattern: normalizedPattern,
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
    if (this.commentGenerator.fields.length === 0) {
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
    const field = this.commentGenerator.addField(name, entries);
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
}

module.exports = BackendService;
