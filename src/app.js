const state = {
  data: { settings: {}, categories: [], queueItems: [], scheduleSlots: [] },
  activeScreen: "schedule",
  selectedDate: "",
  visibleDate: new Date(),
  viewMode: "month",
  dayDetailDate: "",
  draftMediaPath: "",
  frameSourcePath: "",
  framePreviewPath: "",
  frameOutputPath: "",
  frameSettings: {},
  frameMakerPatterns: [],
  frameMakerPalettes: [],
  frameMakerBackgrounds: [],
  frameMakerFrames: [],
  frameMakerCornerIcons: [],
  frameMakerProfiles: [],
  commentFields: [],
  editingQueueItemId: "",
  dragQueueItemId: "",
  dragSlotId: "",
  selectedSlotId: "",
  activeCategoryId: "",
  pageStatuses: new Map(),
  editingCategoryId: "",
  editingPostId: "",
  editorMediaPath: "",
  editorFrameSourcePath: "",
  editorFramePreviewPath: "",
  editorFrameOutputPath: "",
  editorFrameSettings: {},
  activeMediaTarget: "composer",
  activeTextFieldId: "queue-text",
  emojiSearchQuery: "",
  activeEmojiCategory: "recent",
  archiveInfo: {
    enabled: false,
    mode: "copy",
    directory: "",
    fileCount: 0,
    totalBytes: 0
  },
  onboardingWizard: {
    availablePages: [],
    selectedPageIds: [],
    defaultPageId: "",
    statuses: [],
    diagnostics: null
  },
  onboardingRequired: false,
  metrics: {
    selectedPageId: "",
    rangeDays: 28,
    loading: false,
    error: "",
    summary: null,
    daily: [],
    posts: []
  },
  publishingQueueItemIds: new Set()
};

const SCHEDULE_HORIZON_DAYS = 365;
const SCHEDULE_JITTER_MINUTES = 5;
const SCHEDULE_JITTER_MS = SCHEDULE_JITTER_MINUTES * 60_000;
const PAGE_STATUS_REFRESH_INTERVAL_MS = 60_000;
const EMOJI_RECENT_DISPLAY_LIMIT = 5;
const EMOJI_RECENT_STORAGE_LIMIT = 10;
const EMOJI_FREQUENT_DISPLAY_LIMIT = 10;
const THEME_STORAGE_KEY = "omelette-theme";
const FALLBACK_FRAME_PATTERN_FAMILIES = [
  { key: "shapes", label: "Shapes" },
  { key: "lines", label: "Stripes and lines" },
  { key: "geometry", label: "Geometry and tiling" },
  { key: "gradients", label: "Gradients" },
  { key: "textures", label: "Textures" },
  { key: "cute", label: "Cute and crafty motifs" }
];
const FALLBACK_FRAME_PATTERN_ALIASES = {
  dots: "circles",
  stripes: "horizontal-stripes"
};
const FALLBACK_FRAME_PATTERNS = [
  { name: "circles", label: "Circles", family: "shapes", description: "Repeated circular dots across the frame", locked: false }
];
const FALLBACK_FRAME_WORKING_SETTINGS = {
  builderMode: "basic",
  backgroundBand: 48,
  borderMode: "custom",
  recipeShuffleSeed: "",
  selectedPatternNames: ["circles"],
  pattern_mode: "circles",
  border_width: 24,
  borderColors: ["#2F6BFF", "#1E3A8A", "#60A5FA"],
  backgroundColors: ["#F6F4EF", "#FFF1C7", "#E8F2FF"],
  patternColors: ["#1E3A8A", "#2F6BFF", "#0F766E"],
  patternDensity: 52,
  profileId: "",
  backgroundAssetId: "",
  frameAssetId: "",
  cornerAssetId: "",
  iconCorner: "top-right",
  iconPlacement: "half-overlap",
  iconScalePercent: 34,
  iconOpacityPercent: 100
};
const FRAME_RUNTIME_DEFAULTS = window.omeletteRuntime?.frameMakerDefaults || {};
const FRAME_PATTERN_FAMILIES = Array.isArray(FRAME_RUNTIME_DEFAULTS.families) && FRAME_RUNTIME_DEFAULTS.families.length
  ? FRAME_RUNTIME_DEFAULTS.families.map((family) => ({ ...family }))
  : FALLBACK_FRAME_PATTERN_FAMILIES;
const FRAME_PATTERN_ALIASES = {
  ...FALLBACK_FRAME_PATTERN_ALIASES,
  ...(FRAME_RUNTIME_DEFAULTS.aliases || {})
};
const DEFAULT_FRAME_PATTERNS = Array.isArray(FRAME_RUNTIME_DEFAULTS.patterns) && FRAME_RUNTIME_DEFAULTS.patterns.length
  ? FRAME_RUNTIME_DEFAULTS.patterns.map((pattern) => ({ ...pattern }))
  : FALLBACK_FRAME_PATTERNS;
const DEFAULT_FRAME_WORKING_SETTINGS = {
  ...FALLBACK_FRAME_WORKING_SETTINGS,
  ...(FRAME_RUNTIME_DEFAULTS.workingSettings || {})
};
const archiveSettingsApi = window.OmeletteArchiveSettings || {};
const normalizeArchiveSettings = typeof archiveSettingsApi.normalizeArchiveSettings === "function"
  ? archiveSettingsApi.normalizeArchiveSettings
  : (archive) => ({
      enabled: false,
      profile: "advanced",
      transferMode: "copy",
      customDirectory: "",
      autoClearDays: 0,
      lastAutoClearAt: "",
      ...(archive || {})
    });
let persistFrameSettingsTimer = null;
let pageStatusRefreshTimer = null;
let scheduleAutoRefreshTimer = null;
let pendingScheduleAutoRefresh = false;

function appendUniqueIds(target = [], ids = []) {
  return [...new Set([...(Array.isArray(target) ? target : []), ...ids.filter(Boolean)])];
}

function markRendererDeletions({ queueItemIds = [], scheduleSlotIds = [], categoryIds = [] } = {}) {
  state.data.__deleteQueueItemIds = appendUniqueIds(state.data.__deleteQueueItemIds, queueItemIds);
  state.data.__deleteScheduleSlotIds = appendUniqueIds(state.data.__deleteScheduleSlotIds, scheduleSlotIds);
  state.data.__deleteCategoryIds = appendUniqueIds(state.data.__deleteCategoryIds, categoryIds);
}

function readStoredTheme() {
  try {
    const value = window.localStorage.getItem(THEME_STORAGE_KEY);
    return value === "dark" || value === "light" ? value : "";
  } catch {
    return "";
  }
}

function writeStoredTheme(theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {}
}

function normalizeFramePatternEntry(pattern = {}) {
  const normalizedName = FRAME_PATTERN_ALIASES[pattern.name] || pattern.name || DEFAULT_FRAME_PATTERNS[0].name;
  const fallback = DEFAULT_FRAME_PATTERNS.find((entry) => entry.name === normalizedName);
  return {
    name: normalizedName,
    label: pattern.label || fallback?.label || normalizedName,
    family: pattern.family || fallback?.family || "custom",
    description: pattern.description || fallback?.description || "",
    locked: Boolean(pattern.locked)
  };
}

function getFramePatternLibrary() {
  const patterns = state.frameMakerPatterns.length ? state.frameMakerPatterns : DEFAULT_FRAME_PATTERNS;
  return patterns.map((pattern) => normalizeFramePatternEntry(pattern));
}

function normalizeSelectedFramePatternNames(patternNames = [], patterns = getFramePatternLibrary(), fallbackName = "") {
  const availableNames = new Set(patterns.map((pattern) => pattern.name));
  const source = Array.isArray(patternNames) ? patternNames : [patternNames];
  const normalized = source
    .map((name) => FRAME_PATTERN_ALIASES[name] || name || "")
    .filter((name, index, collection) => Boolean(name) && availableNames.has(name) && collection.indexOf(name) === index);
  const fallbackPattern = FRAME_PATTERN_ALIASES[fallbackName] || fallbackName || patterns[0]?.name || DEFAULT_FRAME_PATTERNS[0].name;
  if (!normalized.length && fallbackPattern) {
    normalized.push(fallbackPattern);
  }
  return normalized;
}

function resolveFramePatternSelection(settings = state.frameSettings) {
  const patterns = getFramePatternLibrary();
  const selectedPatternNames = normalizeSelectedFramePatternNames(
    settings.selectedPatternNames || [settings.pattern_mode],
    patterns,
    settings.pattern_mode
  );
  const primaryPattern = selectedPatternNames[0] || patterns[0]?.name || DEFAULT_FRAME_PATTERNS[0].name;
  return {
    patterns,
    primaryPattern,
    selectedPatternNames
  };
}

function syncVisibleFramePatternControls(settings = state.frameSettings) {
  const selection = resolveFramePatternSelection(settings);
  const selectedNames = new Set(selection.selectedPatternNames);
  if (elements.framePattern) {
    elements.framePattern.value = selection.primaryPattern;
  }
  if (elements.framePatternGroups) {
    elements.framePatternGroups
      .querySelectorAll("[data-frame-pattern-name]")
      .forEach((button) => {
        const patternName = button.getAttribute("data-frame-pattern-name") || "";
        const isActive = selectedNames.has(patternName);
        button.classList.toggle("is-active", isActive);
        button.setAttribute("aria-pressed", isActive ? "true" : "false");
      });
  }
}

function drawDiamond(context, x, y, size) {
  context.beginPath();
  context.moveTo(x, y - size);
  context.lineTo(x + size, y);
  context.lineTo(x, y + size);
  context.lineTo(x - size, y);
  context.closePath();
  context.fill();
}

function drawStar(context, x, y, outerRadius, innerRadius) {
  context.beginPath();
  for (let point = 0; point < 10; point += 1) {
    const angle = -Math.PI / 2 + point * (Math.PI / 5);
    const radius = point % 2 === 0 ? outerRadius : innerRadius;
    const px = x + Math.cos(angle) * radius;
    const py = y + Math.sin(angle) * radius;
    if (point === 0) {
      context.moveTo(px, py);
    } else {
      context.lineTo(px, py);
    }
  }
  context.closePath();
  context.fill();
}

function drawHeart(context, x, y, size) {
  const topCurveHeight = size * 0.3;
  context.beginPath();
  context.moveTo(x, y + size * 0.3);
  context.bezierCurveTo(x, y, x - size * 0.55, y - topCurveHeight, x - size * 0.55, y + size * 0.08);
  context.bezierCurveTo(x - size * 0.55, y + size * 0.45, x - size * 0.12, y + size * 0.62, x, y + size * 0.88);
  context.bezierCurveTo(x + size * 0.12, y + size * 0.62, x + size * 0.55, y + size * 0.45, x + size * 0.55, y + size * 0.08);
  context.bezierCurveTo(x + size * 0.55, y - topCurveHeight, x, y, x, y + size * 0.3);
  context.closePath();
  context.fill();
}

function resolveTheme(themeOverride) {
  if (themeOverride === "dark" || themeOverride === "light") {
    return themeOverride;
  }
  const stored = readStoredTheme();
  if (stored) {
    return stored;
  }
  const current = state.data?.settings?.theme;
  return current === "dark" || current === "light" ? current : "light";
}

function randomIntInclusive(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function computePublishAtIso(scheduledAt) {
  const baseMs = new Date(scheduledAt).getTime();
  if (!Number.isFinite(baseMs)) {
    return new Date().toISOString();
  }
  const jitter = randomIntInclusive(-SCHEDULE_JITTER_MS, SCHEDULE_JITTER_MS);
  return new Date(baseMs + jitter).toISOString();
}

function assignSlotPublishTime(slot) {
  slot.publishAt = computePublishAtIso(slot.scheduledAt);
}

function makeEmoji(emoji, name, keywords = []) {
  return { emoji, name, keywords };
}

function normalizeEmojiKeywords(name, keywords = []) {
  const derived = String(name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const provided = Array.isArray(keywords)
    ? keywords
      .map((value) => String(value || "").toLowerCase())
      .flatMap((value) => value.split(/[^a-z0-9]+/))
      .filter(Boolean)
    : [];
  return [...new Set([...derived, ...provided])];
}

function normalizeEmojiEntry(entry = {}) {
  const emoji = typeof entry?.emoji === "string" ? entry.emoji.trim() : "";
  if (!emoji) {
    return null;
  }
  const name = String(entry?.name || emoji).trim() || emoji;
  return makeEmoji(emoji, name, normalizeEmojiKeywords(name, entry?.keywords));
}

function normalizeEmojiCategories(categories = []) {
  return Array.isArray(categories)
    ? categories
      .map((category) => ({
        id: String(category?.id || "").trim(),
        label: String(category?.label || "").trim(),
        emojis: Array.isArray(category?.emojis)
          ? category.emojis.map(normalizeEmojiEntry).filter(Boolean)
          : []
      }))
      .filter((category) => category.id && category.label && category.emojis.length)
    : [];
}

const EMOJI_CATEGORIES = [
  { id: "recent", label: "Recent", emojis: [] },
  { id: "frequent", label: "Most Used", emojis: [] },
  { id: "all", label: "All", emojis: [] },
  ...normalizeEmojiCategories(window.OmeletteEmojiCatalog || [])
];

const elements = {};

Object.assign(elements, {
  settingsForm: document.querySelector("#settings-form"),
  settingsToken: document.querySelector("#settings-token"),
  settingsAppId: document.querySelector("#settings-app-id"),
  settingsAppSecret: document.querySelector("#settings-app-secret"),
  settingsRedirectUri: document.querySelector("#settings-redirect-uri"),
  settingsArchiveEnabled: document.querySelector("#settings-archive-enabled"),
  settingsArchiveMode: document.querySelector("#settings-archive-mode"),
  settingsArchiveTransferMode: document.querySelector("#settings-archive-transfer-mode"),
  settingsArchiveDirectory: document.querySelector("#settings-archive-directory"),
  settingsArchiveChooseDirectory: document.querySelector("#settings-archive-choose-directory"),
  settingsArchiveAutoClearDays: document.querySelector("#settings-archive-autoclear-days"),
  settingsArchiveTransferRow: document.querySelector("#settings-archive-transfer-row"),
  settingsArchiveDirectoryRow: document.querySelector("#settings-archive-directory-row"),
  settingsArchiveChooseRow: document.querySelector("#settings-archive-choose-row"),
  settingsArchiveAutoClearRow: document.querySelector("#settings-archive-autoclear-row"),
  settingsArchiveBasicNote: document.querySelector("#settings-archive-basic-note"),
  settingsArchiveAdvancedNote: document.querySelector("#settings-archive-advanced-note"),
  archiveSettingsModal: document.querySelector("#archive-settings-modal"),
  archiveSettingsEnabled: document.querySelector("#archive-settings-enabled"),
  archiveSettingsMode: document.querySelector("#archive-settings-mode"),
  archiveSettingsTransferMode: document.querySelector("#archive-settings-transfer-mode"),
  archiveSettingsDirectory: document.querySelector("#archive-settings-directory"),
  archiveSettingsChooseDirectory: document.querySelector("#archive-settings-choose-directory"),
  archiveSettingsStatus: document.querySelector("#archive-settings-status"),
  archiveSettingsAutoClearDays: document.querySelector("#archive-settings-autoclear-days"),
  archiveSettingsTransferRow: document.querySelector("#archive-settings-transfer-row"),
  archiveSettingsDirectoryRow: document.querySelector("#archive-settings-directory-row"),
  archiveSettingsChooseRow: document.querySelector("#archive-settings-choose-row"),
  archiveSettingsAutoClearRow: document.querySelector("#archive-settings-autoclear-row"),
  archiveSettingsBasicNote: document.querySelector("#archive-settings-basic-note"),
  archiveSettingsAdvancedNote: document.querySelector("#archive-settings-advanced-note"),
  archiveSettingsSaveButton: document.querySelector("#archive-settings-save-button"),
  closeArchiveSettingsButton: document.querySelector("#close-archive-settings-button"),
  startOnboardingButton: document.querySelector("#start-onboarding-button"),
  retestOnboardingButton: document.querySelector("#retest-onboarding-button"),
  refreshOnboardingPagesButton: document.querySelector("#refresh-onboarding-pages-button"),
  saveOnboardingPagesButton: document.querySelector("#save-onboarding-pages-button"),
  onboardingStatus: document.querySelector("#onboarding-status"),
  onboardingWizardSummary: document.querySelector("#onboarding-wizard-summary"),
  onboardingStepList: document.querySelector("#onboarding-step-list"),
  onboardingDiagnosticsBody: document.querySelector("#onboarding-diagnostics-body"),
  onboardingPageSelection: document.querySelector("#onboarding-page-selection"),
  onboardingPageList: document.querySelector("#onboarding-page-list"),
  connectionStatus: document.querySelector("#connection-status"),
  archivePanel: document.querySelector("#archive-panel"),
  archiveModeIndicator: document.querySelector("#archive-mode-indicator"),
  archiveSummary: document.querySelector("#archive-summary"),
  archiveDirectory: document.querySelector("#archive-directory"),
  archiveFileCount: document.querySelector("#archive-file-count"),
  archiveSize: document.querySelector("#archive-size"),
  archiveEnableButton: document.querySelector("#archive-enable-button"),
  archiveDisableButton: document.querySelector("#archive-disable-button"),
  archiveSettingsButton: document.querySelector("#archive-settings-button"),
  archiveClearButton: document.querySelector("#archive-clear-button"),
  openCommentGeneratorSettings: document.querySelector("#open-comment-generator-settings"),
  commentGeneratorModal: document.querySelector("#comment-generator-modal"),
  commentGeneratorStatus: document.querySelector("#comment-generator-status"),
  commentGeneratorList: document.querySelector("#comment-generator-list"),
  commentGeneratorAddBucket: document.querySelector("#comment-generator-add-bucket"),
  closeCommentGeneratorButton: document.querySelector("#close-comment-generator-button"),
  exportBackupButton: document.querySelector("#export-backup-button"),
  importBackupButton: document.querySelector("#import-backup-button"),
  testConnectionButton: document.querySelector("#test-connection-button"),
  scheduleScreenButton: document.querySelector("#schedule-screen-button"),
  metricsScreenButton: document.querySelector("#metrics-screen-button"),
  frameMakerToolbarButton: document.querySelector("#frame-maker-toolbar-button"),
  commentGeneratorToolbarButton: document.querySelector("#comment-generator-toolbar-button"),
  replyManagerToolbarButton: document.querySelector("#reply-manager-toolbar-button"),
  themeToggleButton: document.querySelector("#theme-toggle-button"),
  openSettingsButton: document.querySelector("#open-settings-button"),
  closeSettingsButton: document.querySelector("#close-settings-button"),
  pageStatusBanner: document.querySelector("#page-status-banner"),
  bannerStatusMessage: document.querySelector("#banner-status-message"),
  schedulerStatusMessage: document.querySelector("#scheduler-status-message"),
  settingsModal: document.querySelector("#settings-modal"),
  settingsModalTitle: document.querySelector("#settings-modal-title"),
  categoryForm: document.querySelector("#category-form"),
  openCategoryWizard: document.querySelector("#open-category-wizard"),
  closeCategoryModal: document.querySelector("#close-category-modal"),
  categoryModal: document.querySelector("#category-modal"),
  categoryModalTitle: document.querySelector("#category-modal-title"),
  categoryPage: document.querySelector("#category-page"),
  categoryName: document.querySelector("#category-name"),
  categoryColor: document.querySelector("#category-color"),
  categoryCue: document.querySelector("#category-cue"),
  categoryList: document.querySelector("#category-list"),
  composerModal: document.querySelector("#composer-modal"),
  closeComposerButton: document.querySelector("#close-composer-button"),
  queueForm: document.querySelector("#queue-form"),
  queueTitle: document.querySelector("#queue-title"),
  queueSubmitButton: document.querySelector("#queue-submit-button"),
  queueCancelButton: document.querySelector("#queue-cancel-button"),
  activeCategoryBanner: document.querySelector("#active-category-banner"),
  queueType: document.querySelector("#queue-type"),
  queueText: document.querySelector("#queue-text"),
  queueUseFrame: document.querySelector("#queue-use-frame"),
  queueFrameProfile: document.querySelector("#queue-frame-profile"),
  queueFirstComment: document.querySelector("#queue-first-comment"),
  queuePosition: document.querySelector("#queue-position"),
  pickMediaButton: document.querySelector("#pick-media-button"),
  openEmojiButton: document.querySelector("#open-emoji-button"),
  openFrameButton: document.querySelector("#open-frame-button"),
  mediaPath: document.querySelector("#media-path"),
  mediaPreview: document.querySelector("#media-preview"),
  generateCommentButton: document.querySelector("#generate-comment-button"),
  queueList: document.querySelector("#queue-list"),
  queueSummary: document.querySelector("#queue-summary"),
  queueDrawer: document.querySelector("#queue-drawer"),
  queueDrawerTitle: document.querySelector("#queue-drawer-title"),
  closeQueueDrawer: document.querySelector("#close-queue-drawer"),
  postEditorModal: document.querySelector("#post-editor-modal"),
  postEditorTitle: document.querySelector("#post-editor-title"),
  closePostEditor: document.querySelector("#close-post-editor"),
  postEditorForm: document.querySelector("#post-editor-form"),
  postEditorCategoryBanner: document.querySelector("#post-editor-category-banner"),
  postEditorType: document.querySelector("#post-editor-type"),
  postEditorText: document.querySelector("#post-editor-text"),
  postEditorPickMedia: document.querySelector("#post-editor-pick-media"),
  postEditorOpenEmoji: document.querySelector("#post-editor-open-emoji"),
  postEditorMediaPath: document.querySelector("#post-editor-media-path"),
  postEditorUseFrame: document.querySelector("#post-editor-use-frame"),
  postEditorFrameProfile: document.querySelector("#post-editor-frame-profile"),
  postEditorOpenFrame: document.querySelector("#post-editor-open-frame"),
  postEditorMediaPreview: document.querySelector("#post-editor-media-preview"),
  postEditorGenerateComment: document.querySelector("#post-editor-generate-comment"),
  postEditorFirstComment: document.querySelector("#post-editor-first-comment"),
  postEditorPosition: document.querySelector("#post-editor-position"),
  postEditorPublish: document.querySelector("#post-editor-publish"),
  postEditorDelete: document.querySelector("#post-editor-delete"),
  slotRecurringTime: document.querySelector("#slot-recurring-time"),
  slotRecurringTimePicker: document.querySelector("#slot-recurring-time-picker"),
  slotRecurringDaily: document.querySelector("#slot-recurring-daily"),
  recurringWeekdays: [...document.querySelectorAll("[data-weekday]")],
  previousRange: document.querySelector("#previous-range"),
  nextRange: document.querySelector("#next-range"),
  todayRange: document.querySelector("#today-range"),
  monthViewButton: document.querySelector("#month-view-button"),
  weekViewButton: document.querySelector("#week-view-button"),
  rangeTitle: document.querySelector("#range-title"),
  rangeSubtitle: document.querySelector("#range-subtitle"),
  monthView: document.querySelector("#month-view"),
  weekView: document.querySelector("#week-view"),
  metricsScreen: document.querySelector("#metrics-screen"),
  metricsPageSelect: document.querySelector("#metrics-page-select"),
  metricsRangeSelect: document.querySelector("#metrics-range-select"),
  metricsRefreshButton: document.querySelector("#metrics-refresh-button"),
  metricsStatus: document.querySelector("#metrics-status"),
  metricsSummaryGrid: document.querySelector("#metrics-summary-grid"),
  metricsDailyTable: document.querySelector("#metrics-daily-table"),
  metricsPostsTable: document.querySelector("#metrics-posts-table"),
  dayDetailModal: document.querySelector("#day-detail-modal"),
  dayDetailTitle: document.querySelector("#day-detail-title"),
  dayDetailSubtitle: document.querySelector("#day-detail-subtitle"),
  dayDetailList: document.querySelector("#day-detail-list"),
  dayDetailOpenWeek: document.querySelector("#day-detail-open-week"),
  dayDetailJumpToday: document.querySelector("#day-detail-jump-today"),
  closeDayDetailButton: document.querySelector("#close-day-detail-button"),
  emojiModal: document.querySelector("#emoji-modal"),
  closeEmojiButton: document.querySelector("#close-emoji-button"),
  emojiSearch: document.querySelector("#emoji-search"),
  emojiTabs: document.querySelector("#emoji-tabs"),
  emojiGrid: document.querySelector("#emoji-grid"),
  frameModal: document.querySelector("#frame-modal"),
  closeFrameButton: document.querySelector("#close-frame-button"),
  frameResetButton: document.querySelector("#frame-reset-button"),
  frameRandomizeButton: document.querySelector("#frame-randomize-button"),
  previewFrameButton: document.querySelector("#preview-frame-button"),
  processFrameButton: document.querySelector("#process-frame-button"),
  frameStatus: document.querySelector("#frame-status"),
  framePreview: document.querySelector("#frame-preview"),
  frameBuilderMode: document.querySelector("#frame-builder-mode"),
  frameBuilderHelp: document.querySelector("#frame-builder-help"),
  frameAdvancedSection: document.querySelector("#frame-advanced-section"),
  frameBackgroundBand: document.querySelector("#frame-background-band"),
  frameBorderToggle: document.querySelector("#frame-border-toggle"),
  frameBorderMode: document.querySelector("#frame-border-mode"),
  framePatternDensity: document.querySelector("#frame-pattern-density"),
  framePatternGroups: document.querySelector("#frame-pattern-groups"),
  framePatternFamilyShapes: document.querySelector("#frame-pattern-family-shapes"),
  framePatternFamilyLines: document.querySelector("#frame-pattern-family-lines"),
  framePatternFamilyGeometry: document.querySelector("#frame-pattern-family-geometry"),
  framePatternFamilyGradients: document.querySelector("#frame-pattern-family-gradients"),
  framePatternFamilyTextures: document.querySelector("#frame-pattern-family-textures"),
  framePatternFamilyCute: document.querySelector("#frame-pattern-family-cute"),
  frameProfile: document.querySelector("#frame-profile"),
  frameProfileName: document.querySelector("#frame-profile-name"),
  frameProfileSaveButton: document.querySelector("#frame-profile-save"),
  frameProfileLockButton: document.querySelector("#frame-profile-lock"),
  framePattern: document.querySelector("#frame-pattern"),
  framePatternLockButton: document.querySelector("#frame-pattern-lock"),
  framePalette: document.querySelector("#frame-palette"),
  framePaletteName: document.querySelector("#frame-palette-name"),
  framePaletteColors: document.querySelector("#frame-palette-colors"),
  framePaletteAddButton: document.querySelector("#frame-palette-add"),
  framePaletteLockButton: document.querySelector("#frame-palette-lock"),
  frameBackgroundAsset: document.querySelector("#frame-background-asset"),
  frameBackgroundImportButton: document.querySelector("#frame-background-import"),
  frameFrameAsset: document.querySelector("#frame-frame-asset"),
  frameFrameImportButton: document.querySelector("#frame-frame-import"),
  frameCornerAsset: document.querySelector("#frame-corner-asset"),
  frameCornerImportButton: document.querySelector("#frame-corner-import"),
  frameIconFileInput: document.querySelector("#frame-icon-file-input"),
  frameIconCorner: document.querySelector("#frame-icon-corner"),
  frameIconPlacement: document.querySelector("#frame-icon-placement"),
  frameIconScale: document.querySelector("#frame-icon-scale"),
  frameIconOpacity: document.querySelector("#frame-icon-opacity"),
  frameBorderWidth: document.querySelector("#frame-border-width"),
  frameBorderWidthValue: document.querySelector("#frame-border-width-value"),
  frameLogoACorner: document.querySelector("#frame-logo-a-corner"),
  frameLogoBCorner: document.querySelector("#frame-logo-b-corner")
});

const FRAME_RECIPE_SLOT_NUMBERS = [1, 2, 3];
const FRAME_BACKGROUND_BAND_MULTIPLIERS = [2, 3, 4, 5];
elements.frameRecipeColorInputs = FRAME_RECIPE_SLOT_NUMBERS.map((slot) => document.querySelector(`#frame-recipe-color-${slot}`));
elements.frameRecipeColorPickers = FRAME_RECIPE_SLOT_NUMBERS.map((slot) => document.querySelector(`#frame-recipe-color-${slot}-picker`));
elements.frameBackgroundBandOptions = Array.from(document.querySelectorAll("[data-frame-background-multiplier]"));
elements.frameBackgroundBandValue = document.querySelector("#frame-background-band-value");

const createArchiveUi = window.OmeletteArchiveUI?.createArchiveUi;
const createArchiveController = window.OmeletteArchiveController?.createArchiveController;
const createSettingsController = window.OmeletteSettingsController?.createSettingsController;

if (typeof createArchiveUi !== "function") {
  throw new Error("OmeletteArchiveUI.createArchiveUi is not available.");
}
if (typeof createArchiveController !== "function") {
  throw new Error("OmeletteArchiveController.createArchiveController is not available.");
}
if (typeof createSettingsController !== "function") {
  throw new Error("OmeletteSettingsController.createSettingsController is not available.");
}

const archiveUi = createArchiveUi({
  elements,
  getArchiveSettings,
  requestFrame: (callback) => requestAnimationFrame(callback),
  state
});

const archiveController = createArchiveController({
  archiveUi,
  elements,
  getArchiveSettings,
  persist,
  render,
  renderArchivePanel,
  renderSettings,
  setStatusMessage,
  state,
  windowObject: window
});

const settingsController = createSettingsController({
  archiveController,
  archiveUi,
  elements,
  persist,
  render,
  renderArchivePanel,
  renderPageStatusBanner,
  state,
  windowObject: window
});

function bindThemeToggle() {
  if (!elements.themeToggleButton || elements.themeToggleButton.dataset.themeBound === "true") {
    return;
  }
  elements.themeToggleButton.dataset.themeBound = "true";
  elements.themeToggleButton.addEventListener("click", () => {
    onToggleTheme().catch((error) => {
      console.error("Theme toggle failed", error);
    });
  });
}

bindThemeToggle();

function bindCalendarControls() {
  if (elements.monthViewButton && elements.monthViewButton.dataset.bound !== "true") {
    elements.monthViewButton.dataset.bound = "true";
    elements.monthViewButton.addEventListener("click", () => setViewMode("month"));
  }
  if (elements.weekViewButton && elements.weekViewButton.dataset.bound !== "true") {
    elements.weekViewButton.dataset.bound = "true";
    elements.weekViewButton.addEventListener("click", () => setViewMode("week"));
  }
  if (elements.previousRange && elements.previousRange.dataset.bound !== "true") {
    elements.previousRange.dataset.bound = "true";
    elements.previousRange.addEventListener("click", () => shiftRange(-1));
  }
  if (elements.nextRange && elements.nextRange.dataset.bound !== "true") {
    elements.nextRange.dataset.bound = "true";
    elements.nextRange.addEventListener("click", () => shiftRange(1));
  }
  if (elements.todayRange && elements.todayRange.dataset.bound !== "true") {
    elements.todayRange.dataset.bound = "true";
    elements.todayRange.addEventListener("click", resetRangeToToday);
  }
  if (elements.closeDayDetailButton && elements.closeDayDetailButton.dataset.bound !== "true") {
    elements.closeDayDetailButton.dataset.bound = "true";
    elements.closeDayDetailButton.addEventListener("click", closeDayDetailModal);
  }
  if (elements.dayDetailOpenWeek && elements.dayDetailOpenWeek.dataset.bound !== "true") {
    elements.dayDetailOpenWeek.dataset.bound = "true";
    elements.dayDetailOpenWeek.addEventListener("click", () => {
      if (state.dayDetailDate) {
        state.selectedDate = state.dayDetailDate;
        state.visibleDate = startOfWeek(new Date(`${state.dayDetailDate}T00:00:00`));
      }
      state.viewMode = "week";
      closeDayDetailModal();
      renderScheduler();
    });
  }
  if (elements.dayDetailJumpToday && elements.dayDetailJumpToday.dataset.bound !== "true") {
    elements.dayDetailJumpToday.dataset.bound = "true";
    elements.dayDetailJumpToday.addEventListener("click", () => {
      closeDayDetailModal();
      resetRangeToToday();
    });
  }
}

bindCalendarControls();

function bindArchiveControls() {
  archiveUi.bindControls({
    onClearArchive: archiveController.clearArchive,
    onCloseSettings: closeArchiveSettingsModal,
    onChooseDirectoryFromModal: archiveController.chooseModalDirectory,
    onDisable: archiveController.onDisableFromSidebar,
    onEnable: archiveController.onEnableFromSidebar,
    onOpenSettings: openArchiveSettings,
    onSaveSettings: archiveController.saveSettings,
    onSettingsEnabledChange: archiveController.onSettingsEnabledChange
  });
}

bindArchiveControls();

function bindFrameMakerControls() {
  if (elements.frameMakerToolbarButton && elements.frameMakerToolbarButton.dataset.bound !== "true") {
    elements.frameMakerToolbarButton.dataset.bound = "true";
    elements.frameMakerToolbarButton.addEventListener("click", () => {
      openFrameMakerPanel().catch((error) => {
        console.error("Frame Maker open failed", error);
        setStatusMessage(error?.message || "Frame Maker could not be opened.");
      });
    });
  }
  if (elements.closeFrameButton && elements.closeFrameButton.dataset.bound !== "true") {
    elements.closeFrameButton.dataset.bound = "true";
    elements.closeFrameButton.addEventListener("click", closeFrameModal);
  }
  if (elements.frameResetButton && elements.frameResetButton.dataset.bound !== "true") {
    elements.frameResetButton.dataset.bound = "true";
    elements.frameResetButton.addEventListener("click", () => {
      onResetFrameSettings().catch((error) => {
        console.error("Frame reset failed", error);
        elements.frameStatus.textContent = error?.message || "Could not reset the frame.";
      });
    });
  }
  if (elements.frameRandomizeButton && elements.frameRandomizeButton.dataset.bound !== "true") {
    elements.frameRandomizeButton.dataset.bound = "true";
    elements.frameRandomizeButton.addEventListener("click", () => {
      onRandomizeFrame().catch((error) => {
        console.error("Frame randomize failed", error);
        elements.frameStatus.textContent = error?.message || "Could not generate a random frame.";
      });
    });
  }
  if (elements.frameBorderToggle && elements.frameBorderToggle.dataset.bound !== "true") {
    elements.frameBorderToggle.dataset.bound = "true";
    elements.frameBorderToggle.addEventListener("click", () => {
      state.frameSettings.borderMode = state.frameSettings.borderMode === "none" ? "custom" : "none";
      if (elements.frameBorderMode) {
        elements.frameBorderMode.value = state.frameSettings.borderMode;
      }
      syncFrameControls({ renderPreview: false });
      schedulePersistFrameSettings();
      setFramePreviewPendingStatus();
    });
  }
  if (elements.previewFrameButton && elements.previewFrameButton.dataset.bound !== "true") {
    elements.previewFrameButton.dataset.bound = "true";
    elements.previewFrameButton.addEventListener("click", () => {
      onPreviewFrame().catch((error) => {
        console.error("Frame preview failed", error);
        elements.frameStatus.textContent = error?.message || "Frame preview failed.";
      });
    });
  }
  if (elements.processFrameButton && elements.processFrameButton.dataset.bound !== "true") {
    elements.processFrameButton.dataset.bound = "true";
    elements.processFrameButton.addEventListener("click", () => {
      onProcessFrame().catch((error) => {
        console.error("Frame confirm failed", error);
        elements.frameStatus.textContent = error?.message || "Frame confirm failed.";
      });
    });
  }
  if (elements.framePatternGroups && elements.framePatternGroups.dataset.bound !== "true") {
    elements.framePatternGroups.dataset.bound = "true";
    elements.framePatternGroups.addEventListener("click", (event) => {
      const button = event.target.closest("[data-frame-pattern-name]");
      if (!button) {
        return;
      }
      onFramePatternChange(button.getAttribute("data-frame-pattern-name") || "").catch((error) => {
        console.error("Frame pattern change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change pattern.";
      });
    });
  }
  if (elements.frameBuilderMode && elements.frameBuilderMode.dataset.bound !== "true") {
    elements.frameBuilderMode.dataset.bound = "true";
    elements.frameBuilderMode.addEventListener("change", () => {
      onFrameBuilderModeChange().catch((error) => {
        console.error("Frame builder mode change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change Frame Maker mode.";
      });
    });
  }
  [
    elements.frameBorderMode,
    elements.frameBorderWidth,
    ...elements.frameRecipeColorInputs,
    ...elements.frameRecipeColorPickers,
    elements.framePatternDensity,
    elements.frameIconCorner,
    elements.frameIconPlacement,
    elements.frameIconScale,
    elements.frameIconOpacity
  ].forEach((control) => {
    if (!control || control.dataset.bound === "true") {
      return;
    }
    control.dataset.bound = "true";
    control.addEventListener(control.type === "text" ? "change" : "input", () => {
      const defaults = defaultFrameSettings();
      const linkedColors = sanitizeFrameRecipeColors(
        collectRecipeColors(
          elements.frameRecipeColorInputs,
          elements.frameRecipeColorPickers,
          resolveLinkedFrameRecipeColors(state.frameSettings, defaults),
          defaults.borderColors
        ),
        defaults.borderColors
      );
      syncRecipeColorControls(elements.frameRecipeColorInputs, elements.frameRecipeColorPickers, linkedColors);
      state.frameSettings = collectFrameSettings();
      syncFrameBorderWidthLabel(state.frameSettings.border_width);
      renderFrameBuilderState();
      schedulePersistFrameSettings();
      setFramePreviewPendingStatus();
    });
  });
  elements.frameBackgroundBandOptions.forEach((button) => {
    if (!button || button.dataset.bound === "true") {
      return;
    }
    button.dataset.bound = "true";
    button.addEventListener("click", () => {
      const borderWidth = clampFrameBorderWidth(elements.frameBorderWidth?.value, defaultFrameSettings().border_width);
      const multiplier = Number(button.dataset.frameBackgroundMultiplier) || FRAME_BACKGROUND_BAND_MULTIPLIERS[0];
      syncFrameBackgroundControls(multiplier, borderWidth);
      state.frameSettings = collectFrameSettings();
      renderFrameBuilderState();
      schedulePersistFrameSettings();
      setFramePreviewPendingStatus();
    });
  });
  if (elements.framePalette && elements.framePalette.dataset.bound !== "true") {
    elements.framePalette.dataset.bound = "true";
    elements.framePalette.addEventListener("change", () => {
      onFramePaletteChange().catch((error) => {
        console.error("Frame palette change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change palette.";
      });
    });
  }
  if (elements.framePaletteAddButton && elements.framePaletteAddButton.dataset.bound !== "true") {
    elements.framePaletteAddButton.dataset.bound = "true";
    elements.framePaletteAddButton.addEventListener("click", () => {
      onAddFramePalette().catch((error) => {
        console.error("Add frame palette failed", error);
        elements.frameStatus.textContent = error?.message || "Could not save palette.";
      });
    });
  }
  if (elements.framePaletteLockButton && elements.framePaletteLockButton.dataset.bound !== "true") {
    elements.framePaletteLockButton.dataset.bound = "true";
    elements.framePaletteLockButton.addEventListener("click", () => {
      onLockFramePalette().catch((error) => {
        console.error("Lock frame palette failed", error);
        elements.frameStatus.textContent = error?.message || "Could not pin palette.";
      });
    });
  }
  if (elements.framePatternLockButton && elements.framePatternLockButton.dataset.bound !== "true") {
    elements.framePatternLockButton.dataset.bound = "true";
    elements.framePatternLockButton.addEventListener("click", () => {
      onLockFramePattern().catch((error) => {
        console.error("Lock frame pattern failed", error);
        elements.frameStatus.textContent = error?.message || "Could not pin pattern.";
      });
    });
  }
  if (elements.frameProfile && elements.frameProfile.dataset.bound !== "true") {
    elements.frameProfile.dataset.bound = "true";
    elements.frameProfile.addEventListener("change", () => {
      onFrameProfileChange().catch((error) => {
        console.error("Frame profile change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not load profile.";
      });
    });
  }
  if (elements.frameProfileSaveButton && elements.frameProfileSaveButton.dataset.bound !== "true") {
    elements.frameProfileSaveButton.dataset.bound = "true";
    elements.frameProfileSaveButton.addEventListener("click", () => {
      onSaveFrameProfile().catch((error) => {
        console.error("Save frame profile failed", error);
        elements.frameStatus.textContent = error?.message || "Could not save profile.";
      });
    });
  }
  if (elements.frameProfileLockButton && elements.frameProfileLockButton.dataset.bound !== "true") {
    elements.frameProfileLockButton.dataset.bound = "true";
    elements.frameProfileLockButton.addEventListener("click", () => {
      onLockFrameProfile().catch((error) => {
        console.error("Lock frame profile failed", error);
        elements.frameStatus.textContent = error?.message || "Could not pin profile.";
      });
    });
  }
  if (elements.queueFrameProfile && elements.queueFrameProfile.dataset.bound !== "true") {
    elements.queueFrameProfile.dataset.bound = "true";
    elements.queueFrameProfile.addEventListener("change", () => {
      onSavedFrameProfileSelect("composer").catch((error) => {
        console.error("Composer saved frame profile change failed", error);
        setStatusMessage(error?.message || "Could not load saved frame recipe.");
      });
    });
  }
  if (elements.postEditorFrameProfile && elements.postEditorFrameProfile.dataset.bound !== "true") {
    elements.postEditorFrameProfile.dataset.bound = "true";
    elements.postEditorFrameProfile.addEventListener("change", () => {
      onSavedFrameProfileSelect("editor").catch((error) => {
        console.error("Editor saved frame profile change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not load saved frame recipe.";
      });
    });
  }
  if (elements.frameBackgroundAsset && elements.frameBackgroundAsset.dataset.bound !== "true") {
    elements.frameBackgroundAsset.dataset.bound = "true";
    elements.frameBackgroundAsset.addEventListener("change", () => {
      onFrameGraphicChange("background").catch((error) => {
        console.error("Background graphic change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change background graphic.";
      });
    });
  }
  if (elements.frameFrameAsset && elements.frameFrameAsset.dataset.bound !== "true") {
    elements.frameFrameAsset.dataset.bound = "true";
    elements.frameFrameAsset.addEventListener("change", () => {
      onFrameGraphicChange("frame").catch((error) => {
        console.error("Frame overlay change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change frame overlay.";
      });
    });
  }
  if (elements.frameCornerAsset && elements.frameCornerAsset.dataset.bound !== "true") {
    elements.frameCornerAsset.dataset.bound = "true";
    elements.frameCornerAsset.addEventListener("change", () => {
      onFrameGraphicChange("corner").catch((error) => {
        console.error("Corner icon change failed", error);
        elements.frameStatus.textContent = error?.message || "Could not change corner icon.";
      });
    });
  }
  if (elements.frameBackgroundImportButton && elements.frameBackgroundImportButton.dataset.bound !== "true") {
    elements.frameBackgroundImportButton.dataset.bound = "true";
    elements.frameBackgroundImportButton.addEventListener("click", () => {
      onImportFrameGraphics("background").catch((error) => {
        console.error("Background import failed", error);
        elements.frameStatus.textContent = error?.message || "Could not import background.";
      });
    });
  }
  if (elements.frameFrameImportButton && elements.frameFrameImportButton.dataset.bound !== "true") {
    elements.frameFrameImportButton.dataset.bound = "true";
    elements.frameFrameImportButton.addEventListener("click", () => {
      onImportFrameGraphics("frame").catch((error) => {
        console.error("Frame overlay import failed", error);
        elements.frameStatus.textContent = error?.message || "Could not import frame overlay.";
      });
    });
  }
  if (elements.frameCornerImportButton && elements.frameCornerImportButton.dataset.bound !== "true") {
    elements.frameCornerImportButton.dataset.bound = "true";
    elements.frameCornerImportButton.addEventListener("click", () => {
      if (elements.frameIconFileInput) {
        elements.frameIconFileInput.value = "";
        elements.frameIconFileInput.click();
        return;
      }
      onImportFrameGraphics("corner").catch((error) => {
        console.error("Corner icon import failed", error);
        elements.frameStatus.textContent = error?.message || "Could not import corner icon.";
      });
    });
  }
  if (elements.frameIconFileInput && elements.frameIconFileInput.dataset.bound !== "true") {
    elements.frameIconFileInput.dataset.bound = "true";
    elements.frameIconFileInput.addEventListener("change", () => {
      onImportIconFromFileInput().catch((error) => {
        console.error("Corner icon file input import failed", error);
        elements.frameStatus.textContent = error?.message || "Could not import corner icon.";
      });
    });
  }
}

bindFrameMakerControls();

async function bootstrap() {
  const rawState = await window.schedulerApi.loadState();
  state.data = normalizeState(rawState);
  state.data.settings.theme = resolveTheme(rawState?.settings?.theme);
  state.viewMode = state.data.settings.calendarViewMode === "week" ? "week" : "month";
  if (syncRollingCategorySlots()) {
    await persist();
  }
  state.selectedDate = toDateKey(new Date());
  state.visibleDate = state.viewMode === "month" ? startOfMonth(new Date()) : startOfWeek(new Date());
  if (state.data.scheduleSlots.length > 0) {
    const firstSlotDate = new Date(state.data.scheduleSlots[0].scheduledAt);
    state.selectedDate = toDateKey(firstSlotDate);
    state.visibleDate = state.viewMode === "month" ? startOfMonth(firstSlotDate) : startOfWeek(firstSlotDate);
  }
  if (state.data.categories.length > 0) {
    state.activeCategoryId = state.data.categories[0].id;
  }
  state.metrics.selectedPageId = state.data.settings.defaultPageId || state.data.settings.pages[0]?.id || "";
  await Promise.all([loadFrameMakerResources(), loadCommentFields()]);
  await archiveController.refreshInfo();
  bindEvents();
  syncDefaults();
  render();
  if (!state.data.settings.pages.length) {
    state.onboardingRequired = true;
    openSettingsModal();
    if (elements.onboardingStatus) {
      elements.onboardingStatus.textContent = "Connect Facebook to start using Omelette.";
    }
    render();
  }
  settingsController.refreshPageStatuses().catch(() => {});
  startPageStatusRefreshLoop();
  startScheduleAutoRefreshLoop();
}

function normalizeRecentEmojis(recentEmojis) {
  return Array.isArray(recentEmojis)
    ? recentEmojis
      .filter((entry) => typeof entry === "string" && entry.trim())
      .slice(0, EMOJI_RECENT_STORAGE_LIMIT)
    : [];
}

function normalizeEmojiUsage(emojiUsage) {
  if (!emojiUsage || typeof emojiUsage !== "object" || Array.isArray(emojiUsage)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(emojiUsage)
      .map(([emoji, count]) => [String(emoji || "").trim(), Math.max(0, Math.round(Number(count) || 0))])
      .filter(([emoji, count]) => emoji && count > 0)
  );
}

function normalizeState(data) {
  const rawSettings = data?.settings || {};
  const normalizedArchive = normalizeArchiveSettings(data?.settings?.archive || {});
  const recentEmojis = normalizeRecentEmojis(rawSettings.recentEmojis);
  const emojiUsage = normalizeEmojiUsage(rawSettings.emojiUsage);
  return {
    settings: {
      graphVersion: "v22.0",
      systemUserToken: "",
      appId: "",
      appSecret: "",
      redirectUri: "https://www.facebook.com/connect/login_success.html",
      theme: "light",
      calendarViewMode: "month",
      archive: {
        enabled: false,
        mode: "copy",
        directory: ""
      },
      defaultPageId: "",
      recentEmojis: [],
      emojiUsage: {},
      pages: [],
      ...rawSettings,
      archive: normalizedArchive,
      recentEmojis,
      emojiUsage
    },
    categories: Array.isArray(data?.categories) ? data.categories.map(normalizeCategory) : [],
    queueItems: Array.isArray(data?.queueItems) ? data.queueItems.map(normalizeQueueItem) : [],
    scheduleSlots: Array.isArray(data?.scheduleSlots) ? data.scheduleSlots.map(normalizeScheduleSlot) : []
  };
}

function normalizeCategory(category) {
  const weekdays = Array.isArray(category?.schedule?.weekdays)
    ? category.schedule.weekdays.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 0 && value <= 6)
    : [];
  return {
    id: category?.id || crypto.randomUUID(),
    pageId: category?.pageId || "",
    name: category?.name || "Untitled Category",
    color: category?.color || "#2563eb",
    cue: category?.cue || "Queue",
    schedule: {
      time: category?.schedule?.time || "07:30",
      weekdays
    }
  };
}

function on(element, eventName, handler) {
  if (!element) {
    return;
  }
  element.addEventListener(eventName, handler);
}

function getArchiveSettings() {
  return normalizeArchiveSettings(state.data?.settings?.archive || {});
}

function normalizeQueueItem(item = {}) {
  const type = item?.type || "text";
  const normalizedMedia = normalizeQueueItemMedia({
    type,
    useFrame: Boolean(item?.useFrame),
    mediaPath: item?.mediaPath || "",
    finalMediaPath: item?.finalMediaPath || "",
    frameSettings: item?.frameSettings || null
  });
  return {
    ...item,
    id: item?.id || crypto.randomUUID(),
    pageId: item?.pageId || "",
    categoryId: item?.categoryId || "",
    type: normalizedMedia.type,
    text: item?.text || "",
    firstComment: item?.firstComment || "",
    status: item?.status || "queued",
    createdAt: item?.createdAt || new Date().toISOString(),
    publishedAt: item?.publishedAt || "",
    publishedObjectId: item?.publishedObjectId || "",
    publishedPostId: item?.publishedPostId || "",
    publishedCommentId: item?.publishedCommentId || "",
    facebookScheduledObjectId: item?.facebookScheduledObjectId || "",
    facebookScheduledPostId: item?.facebookScheduledPostId || "",
    facebookScheduledAt: item?.facebookScheduledAt || "",
    facebookScheduledPublishTime: item?.facebookScheduledPublishTime || "",
    livePostResolvedAt: item?.livePostResolvedAt || "",
    firstCommentStatus: item?.firstComment ? item?.firstCommentStatus || "pending" : "none",
    firstCommentRetryCount: Number(item?.firstCommentRetryCount) || 0,
    nextFirstCommentRetryAt: item?.nextFirstCommentRetryAt || "",
    lastFirstCommentAttemptAt: item?.lastFirstCommentAttemptAt || "",
    firstCommentLastTargets: Array.isArray(item?.firstCommentLastTargets) ? item.firstCommentLastTargets : [],
    firstCommentLastError: item?.firstCommentLastError || "",
    errorMessage: item?.errorMessage || "",
    ...normalizedMedia
  };
}

function normalizeScheduleSlot(slot = {}) {
  return {
    ...slot,
    id: slot?.id || crypto.randomUUID(),
    pageId: slot?.pageId || "",
    categoryId: slot?.categoryId || "",
    scheduledAt: slot?.scheduledAt || new Date().toISOString(),
    publishAt: slot?.publishAt || slot?.scheduledAt || new Date().toISOString(),
    status: slot?.status || "scheduled",
    assignedQueueItemId: slot?.assignedQueueItemId || "",
    publishedObjectId: slot?.publishedObjectId || "",
    publishedPostId: slot?.publishedPostId || "",
    publishedCommentId: slot?.publishedCommentId || "",
    facebookScheduledObjectId: slot?.facebookScheduledObjectId || "",
    facebookScheduledPostId: slot?.facebookScheduledPostId || "",
    facebookScheduledAt: slot?.facebookScheduledAt || "",
    facebookScheduledPublishTime: slot?.facebookScheduledPublishTime || "",
    livePostResolvedAt: slot?.livePostResolvedAt || "",
    errorMessage: slot?.errorMessage || "",
    retryCount: Number(slot?.retryCount) || 0,
    nextRetryAt: slot?.nextRetryAt || "",
    lastAttemptAt: slot?.lastAttemptAt || ""
  };
}

function getFrameMakerBridge() {
  const api = window.schedulerApi || {};
  const directFrameMakerApi = window.frameMakerApi || {};
  const directFrameImportApi = window.frameImportApi || {};
  return {
    getConfig: directFrameMakerApi.getConfig || api.frameMaker?.getConfig,
    getPatterns: directFrameMakerApi.getPatterns || api.frameMaker?.getPatterns,
    getPalettes: directFrameMakerApi.getPalettes || api.frameMaker?.getPalettes,
    getGraphics: directFrameMakerApi.getGraphics || api.frameMaker?.getGraphics || api.getFrameMakerGraphics,
    getProfiles: directFrameMakerApi.getProfiles || api.frameMaker?.getProfiles,
    addPalette: directFrameMakerApi.addPalette || api.frameMaker?.addPalette,
    lockPalette: directFrameMakerApi.lockPalette || api.frameMaker?.lockPalette,
    addPattern: directFrameMakerApi.addPattern || api.frameMaker?.addPattern,
    lockPattern: directFrameMakerApi.lockPattern || api.frameMaker?.lockPattern,
    setSelectedPalette: directFrameMakerApi.setSelectedPalette || api.frameMaker?.setSelectedPalette,
    setSelectedPattern: directFrameMakerApi.setSelectedPattern || api.frameMaker?.setSelectedPattern,
    importGraphics: directFrameImportApi.importGraphics || directFrameMakerApi.importGraphics || api.frameMaker?.importGraphics || api.importFrameGraphics,
    setSelectedGraphic: directFrameMakerApi.setSelectedGraphic || api.frameMaker?.setSelectedGraphic,
    setBuilderMode: directFrameMakerApi.setBuilderMode || api.frameMaker?.setBuilderMode,
    setWorkingSettings: directFrameMakerApi.setWorkingSettings || api.frameMaker?.setWorkingSettings,
    saveProfile: directFrameMakerApi.saveProfile || api.frameMaker?.saveProfile,
    setSelectedProfile: directFrameMakerApi.setSelectedProfile || api.frameMaker?.setSelectedProfile,
    lockProfile: directFrameMakerApi.lockProfile || api.frameMaker?.lockProfile
  };
}

function describeFrameMakerBridge() {
  const api = window.schedulerApi || {};
  const directFrameMakerApi = window.frameMakerApi || {};
  const directFrameImportApi = window.frameImportApi || {};
  const schedulerKeys = Object.keys(api).sort();
  const frameMakerKeys = Object.keys(directFrameMakerApi).sort();
  const frameImportKeys = Object.keys(directFrameImportApi).sort();
  const nestedKeys = Object.keys(api.frameMaker || {}).sort();
  return `schedulerApi keys: ${schedulerKeys.join(", ") || "(none)"} | frameMakerApi keys: ${frameMakerKeys.join(", ") || "(none)"} | frameImportApi keys: ${frameImportKeys.join(", ") || "(none)"} | schedulerApi.frameMaker keys: ${nestedKeys.join(", ") || "(none)"}`;
}

function buildSessionFrameAssets(type, mediaResult = {}) {
  const paths = Array.isArray(mediaResult.paths) && mediaResult.paths.length
    ? mediaResult.paths
    : mediaResult.path
      ? [mediaResult.path]
      : [];
  return paths
    .filter(Boolean)
    .map((filePath, index) => ({
      id: `${type}-session-${Date.now()}-${index}`,
      name: String(filePath).split(/[/\\]/).pop() || `${type}-${index + 1}`,
      path: filePath,
      source: "session-import",
      uploadedAt: new Date().toISOString()
    }));
}

async function onImportIconFromFileInput() {
  const files = Array.from(elements.frameIconFileInput?.files || []);
  if (!files.length) {
    elements.frameStatus.textContent = "Import cancelled.";
    return;
  }
  const assets = files
    .map((file, index) => {
      const filePath = file.path || "";
      if (!filePath) {
        return null;
      }
      return {
        id: `corner-file-${Date.now()}-${index}`,
        name: file.name || `icon-${index + 1}`,
        path: filePath,
        source: "file-input",
        uploadedAt: new Date().toISOString()
      };
    })
    .filter(Boolean);
  if (!assets.length) {
    throw new Error("Selected files did not expose usable local paths.");
  }
  state.frameMakerCornerIcons = [...state.frameMakerCornerIcons, ...assets];
  state.frameSettings.cornerAssetId = assets[0].id;
  renderFrameGraphicOptions("corner");
  renderGeneratedFramePreview();
  elements.frameStatus.textContent = `${assets.length} corner icon${assets.length === 1 ? "" : "s"} imported for this session.`;
}

function renderArchiveSettingsState() {
  archiveUi.renderSettingsState();
}

function renderArchiveModalState() {
  archiveUi.renderModalState();
}

function setArchiveModalStatus(message) {
  archiveUi.setModalStatus(message);
}

function bindEvents() {
  on(elements.settingsForm, "submit", settingsController.submitSettings);
  on(elements.exportBackupButton, "click", onExportBackup);
  on(elements.importBackupButton, "click", onImportBackup);
  on(elements.testConnectionButton, "click", settingsController.testConnection);
  on(elements.startOnboardingButton, "click", settingsController.startOnboarding);
  on(elements.retestOnboardingButton, "click", settingsController.testConnection);
  on(elements.refreshOnboardingPagesButton, "click", settingsController.refreshOnboardingPages);
  on(elements.saveOnboardingPagesButton, "click", settingsController.saveOnboardingSelection);
  on(elements.onboardingPageList, "change", settingsController.onOnboardingWizardChange);
  on(elements.settingsArchiveChooseDirectory, "click", archiveController.chooseSettingsDirectory);
  bindArchiveControls();
  on(elements.settingsArchiveMode, "change", renderArchiveSettingsState);
  on(elements.scheduleScreenButton, "click", () => setActiveScreen("schedule"));
  on(elements.metricsScreenButton, "click", () => setActiveScreen("metrics"));
  bindThemeToggle();
  on(elements.commentGeneratorToolbarButton, "click", openCommentGeneratorPanel);
  on(elements.replyManagerToolbarButton, "click", openReplyManager);
  on(elements.openCommentGeneratorSettings, "click", openCommentGeneratorPanel);
  on(elements.commentGeneratorAddBucket, "click", onAddCommentBucket);
  on(elements.closeCommentGeneratorButton, "click", closeCommentGeneratorPanel);
  on(elements.commentGeneratorList, "click", onCommentGeneratorListClick);
  on(elements.commentGeneratorList, "change", onCommentGeneratorListChange);
  on(elements.openSettingsButton, "click", openSettingsModal);
  on(elements.closeSettingsButton, "click", closeSettingsModal);
  on(elements.categoryForm, "submit", onCategorySubmit);
  on(elements.openCategoryWizard, "click", openCategoryModal);
  on(elements.closeCategoryModal, "click", closeCategoryModal);
  on(elements.slotRecurringTimePicker, "click", openRecurringTimePicker);
  on(elements.slotRecurringDaily, "change", onDailyScheduleToggle);
  elements.recurringWeekdays.forEach((checkbox) => {
    on(checkbox, "change", syncDailyScheduleToggle);
  });
  on(elements.queueForm, "submit", onQueueSubmit);
  on(elements.queueCancelButton, "click", () => closeComposerModal());
  on(elements.closeComposerButton, "click", () => closeComposerModal());
  on(elements.postEditorForm, "submit", onPostEditorSubmit);
  on(elements.postEditorPublish, "click", onPublishEditedPostNow);
  on(elements.closePostEditor, "click", closePostEditor);
  on(elements.postEditorDelete, "click", onDeleteEditedPost);
  on(elements.pickMediaButton, "click", onPickMedia);
  on(elements.openEmojiButton, "click", openEmojiModal);
  on(elements.openFrameButton, "click", openFrameModal);
  on(elements.queueUseFrame, "change", onQueueUseFrameChange);
  on(elements.generateCommentButton, "click", onGenerateComment);
  on(elements.postEditorPickMedia, "click", onPickEditorMedia);
  on(elements.postEditorOpenEmoji, "click", openEmojiModal);
  on(elements.postEditorOpenFrame, "click", openFrameModalForEditor);
  on(elements.postEditorGenerateComment, "click", onGenerateEditorComment);
  on(elements.previousRange, "click", () => shiftRange(-1));
  on(elements.nextRange, "click", () => shiftRange(1));
  on(elements.todayRange, "click", resetRangeToToday);
  bindCalendarControls();
  on(elements.metricsRefreshButton, "click", onRefreshMetrics);
  on(elements.metricsPageSelect, "change", onMetricsPageChange);
  on(elements.metricsRangeSelect, "change", onMetricsRangeChange);
  on(elements.closeQueueDrawer, "click", closeQueueDrawer);
  bindCalendarControls();
  on(elements.closeEmojiButton, "click", closeEmojiModal);
  on(elements.emojiSearch, "input", onEmojiSearch);
  bindFrameMakerControls();
  bindTextFieldTracking();
  renderEmojiGrid();
}

function openSettingsModal() {
  elements.settingsModal.classList.remove("hidden");
  if (elements.settingsModalTitle) {
    elements.settingsModalTitle.textContent = state.onboardingRequired ? "Connect Facebook" : "Settings";
  }
  settingsController.loadOnboardingConfig().catch(() => {});
  settingsController.loadOnboardingDiagnostics().catch(() => {});
}

async function openReplyManager() {
  try {
    await window.schedulerApi.openReplyManager();
  } catch (error) {
    setStatusMessage(error?.message || "Could not open Reply Manager.");
  }
}

function closeSettingsModal() {
  if (state.onboardingRequired && !state.data.settings.pages.length) {
    if (elements.onboardingStatus) {
      elements.onboardingStatus.textContent = "Connect Facebook to start using Omelette.";
    }
    return;
  }
  elements.settingsModal.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

function openArchiveSettings() {
  archiveUi.openSettings();
}

function closeArchiveSettingsModal() {
  archiveUi.closeSettings();
}

function openCommentGeneratorPanel() {
  closeSettingsModal();
  setCommentGeneratorStatus("");
  elements.commentGeneratorModal?.classList.remove("hidden");
  requestAnimationFrame(() => {
    const firstInput = elements.commentGeneratorList?.querySelector("[data-comment-bucket-name]");
    firstInput?.focus();
  });
}

function closeCommentGeneratorPanel() {
  elements.commentGeneratorModal?.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

function openQueueComposer(categoryId) {
  state.activeCategoryId = categoryId || state.activeCategoryId;
  resetQueueForm();
  renderFormOptions();
  renderQueueFormHeader();
  renderMediaPreview();
  elements.composerModal?.classList.remove("hidden");
  requestAnimationFrame(() => {
    elements.queueText?.focus();
  });
}

function closeComposerModal({ reset = true } = {}) {
  if (reset) {
    resetQueueForm();
  }
  elements.composerModal?.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

function openQueueDrawer(categoryId) {
  state.activeCategoryId = categoryId || state.activeCategoryId;
  renderQueueList();
  elements.queueDrawer.classList.remove("hidden");
}

function closeQueueDrawer() {
  elements.queueDrawer.classList.add("hidden");
}

function openDayDetailModal(dateKey) {
  state.dayDetailDate = dateKey;
  renderDayDetailModal();
  elements.dayDetailModal?.classList.remove("hidden");
}

function closeDayDetailModal() {
  elements.dayDetailModal?.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

function openEmojiModal() {
  elements.emojiSearch.value = state.emojiSearchQuery;
  renderEmojiTabs();
  renderEmojiGrid();
  elements.emojiModal.classList.remove("hidden");
}

function closeEmojiModal() {
  elements.emojiModal.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

function onEmojiSearch(event) {
  state.emojiSearchQuery = event.target.value.trim().toLowerCase();
  renderEmojiTabs();
  renderEmojiGrid();
}

function bindTextFieldTracking() {
  [
    elements.queueText,
    elements.queueFirstComment,
    elements.postEditorText,
    elements.postEditorFirstComment
  ].forEach((field) => {
    field.addEventListener("focus", () => {
      state.activeTextFieldId = field.id;
    });
    field.addEventListener("click", () => {
      state.activeTextFieldId = field.id;
    });
  });
}

function renderEmojiGrid() {
  const emojis = getVisibleEmojiEntries();
  elements.emojiGrid.innerHTML = "";
  if (!emojis.length) {
    elements.emojiGrid.innerHTML = `<div class="card"><div class="muted">${getEmptyEmojiStateMessage()}</div></div>`;
    return;
  }
  emojis.forEach((emoji) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "emoji-button";
    button.innerHTML = `
      <span class="emoji-glyph">${emoji.emoji}</span>
      <span class="emoji-name">${escapeHtml(emoji.name)}</span>
    `;
    button.title = emoji.name;
    button.addEventListener("click", () => insertEmoji(emoji.emoji));
    elements.emojiGrid.appendChild(button);
  });
}

function renderEmojiTabs() {
  elements.emojiTabs.innerHTML = "";
  EMOJI_CATEGORIES.forEach((category) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `emoji-tab${category.id === state.activeEmojiCategory ? " is-active" : ""}`;
    button.textContent = category.label;
    button.addEventListener("click", () => {
      state.activeEmojiCategory = category.id;
      renderEmojiTabs();
      renderEmojiGrid();
    });
    elements.emojiTabs.appendChild(button);
  });
}

function getVisibleEmojiEntries() {
  const allEntries = buildAllEmojiEntries();
  const query = state.emojiSearchQuery;
  if (query) {
    return allEntries.filter((entry) => `${entry.name} ${entry.keywords.join(" ")}`.toLowerCase().includes(query));
  }

  if (state.activeEmojiCategory === "recent") {
    return buildRecentEmojiEntries(allEntries);
  }

  if (state.activeEmojiCategory === "frequent") {
    return buildFrequentEmojiEntries(allEntries);
  }

  if (state.activeEmojiCategory === "all") {
    return allEntries;
  }

  return (EMOJI_CATEGORIES.find((entry) => entry.id === state.activeEmojiCategory)?.emojis || []);
}

function getEmptyEmojiStateMessage() {
  if (state.emojiSearchQuery) {
    return "No emoji matched your search.";
  }
  if (state.activeEmojiCategory === "frequent") {
    return "Your 10 most-used emoji will appear here after you use them.";
  }
  if (state.activeEmojiCategory === "recent") {
    return "Your 5 most recent emoji will appear here after you use them.";
  }
  return "No emoji are available in this category.";
}

function resolveEmojiEntry(allEntries, emoji) {
  return allEntries.find((entry) => entry.emoji === emoji) || makeEmoji(emoji, `Emoji ${emoji}`, []);
}

function buildRecentEmojiEntries(allEntries) {
  return normalizeRecentEmojis(state.data.settings.recentEmojis)
    .slice(0, EMOJI_RECENT_DISPLAY_LIMIT)
    .map((emoji) => resolveEmojiEntry(allEntries, emoji))
    .filter(Boolean);
}

function buildFrequentEmojiEntries(allEntries) {
  const usage = normalizeEmojiUsage(state.data.settings.emojiUsage);
  const recentRank = new Map(
    normalizeRecentEmojis(state.data.settings.recentEmojis).map((emoji, index) => [emoji, index])
  );
  return Object.entries(usage)
    .sort((left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1];
      }
      const leftRank = recentRank.has(left[0]) ? recentRank.get(left[0]) : Number.MAX_SAFE_INTEGER;
      const rightRank = recentRank.has(right[0]) ? recentRank.get(right[0]) : Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) {
        return leftRank - rightRank;
      }
      return left[0].localeCompare(right[0]);
    })
    .slice(0, EMOJI_FREQUENT_DISPLAY_LIMIT)
    .map(([emoji]) => resolveEmojiEntry(allEntries, emoji))
    .filter(Boolean);
}

function buildAllEmojiEntries() {
  const seen = new Set();
  const entries = [];
  EMOJI_CATEGORIES
    .filter((category) => !["recent", "frequent", "all"].includes(category.id))
    .forEach((category) => {
      category.emojis.forEach((entry) => {
        if (seen.has(entry.emoji)) {
          return;
        }
        seen.add(entry.emoji);
        entries.push(entry);
      });
    });
  return entries;
}

async function insertEmoji(emoji) {
  const field = document.getElementById(state.activeTextFieldId) || elements.queueText;
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  const prefix = field.value.slice(0, start);
  const suffix = field.value.slice(end);
  const spacerBefore = prefix && !/\s$/.test(prefix) ? " " : "";
  const spacerAfter = suffix && !/^\s/.test(suffix) ? " " : "";
  field.value = `${prefix}${spacerBefore}${emoji}${spacerAfter}${suffix}`;
  const nextCursor = prefix.length + spacerBefore.length + emoji.length + spacerAfter.length;
  field.focus();
  field.setSelectionRange(nextCursor, nextCursor);
  state.activeTextFieldId = field.id;
  await trackEmojiUsage(emoji);
  renderEmojiTabs();
  renderEmojiGrid();
}

async function trackEmojiUsage(emoji) {
  const recentEmojis = normalizeRecentEmojis(state.data.settings.recentEmojis);
  const emojiUsage = normalizeEmojiUsage(state.data.settings.emojiUsage);
  state.data.settings.recentEmojis = [emoji, ...recentEmojis.filter((entry) => entry !== emoji)].slice(0, EMOJI_RECENT_STORAGE_LIMIT);
  state.data.settings.emojiUsage = {
    ...emojiUsage,
    [emoji]: (emojiUsage[emoji] || 0) + 1
  };
  await persist();
}

async function setActiveScreen(screen) {
  state.activeScreen = screen;
  render();
  if (screen === "schedule") {
    await refreshScheduleScreenState("screen-change");
    return;
  }
  if (screen === "metrics" && state.metrics.selectedPageId && !state.metrics.summary && !state.metrics.loading) {
    await loadMetrics();
  }
}

function openPostEditor(queueItemId) {
  const item = state.data.queueItems.find((entry) => entry.id === queueItemId);
  if (!item) {
    return;
  }
  closeDayDetailModal();
  closeQueueDrawer();
  const category = categoryById(item.categoryId);
  state.editingPostId = item.id;
  state.activeCategoryId = item.categoryId;
  state.editorFrameSourcePath = item.mediaPath || "";
  state.editorFramePreviewPath = item.useFrame ? item.finalMediaPath || "" : "";
  state.editorFrameOutputPath = item.useFrame && item.finalMediaPath && item.finalMediaPath !== item.mediaPath ? item.finalMediaPath : "";
  state.editorMediaPath = item.finalMediaPath || item.mediaPath || "";
  state.editorFrameSettings = item.frameSettings || defaultFrameSettings();
  renderSavedFrameProfileSelectors();
  elements.postEditorTitle.textContent = "Edit Post";
  elements.postEditorCategoryBanner.textContent = category
    ? `${category.name} | ${destinationNameForId(category.pageId)}`
    : "Category";
  elements.postEditorType.value = item.type;
  elements.postEditorText.value = item.text || "";
  elements.postEditorUseFrame.checked = Boolean(item.useFrame);
  elements.postEditorFirstComment.value = item.firstComment || "";
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  elements.postEditorGenerateComment.disabled = false;
  elements.postEditorPosition.value = "keep";
  renderEditorMediaPreview();
  elements.postEditorModal.classList.remove("hidden");
}

function closePostEditor() {
  elements.postEditorModal.classList.add("hidden");
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  state.editingPostId = "";
  state.editorMediaPath = "";
  state.editorFrameSourcePath = "";
  state.editorFramePreviewPath = "";
  state.editorFrameOutputPath = "";
  state.editorFrameSettings = {};
  renderSavedFrameProfileSelectors();
  flushPendingScheduleAutoRefresh();
}

function syncDefaults() {
  elements.slotRecurringTime.value = "07:30";
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
  state.frameSettings = defaultFrameSettings();
  state.editorFrameSettings = defaultFrameSettings();
  syncFrameControls();
}

async function persist() {
  state.data = normalizeState(await window.schedulerApi.saveState(state.data));
  state.data.settings.theme = resolveTheme(state.data.settings.theme);
}

async function onToggleTheme() {
  const nextTheme = resolveTheme() === "dark" ? "light" : "dark";
  state.data.settings.theme = nextTheme;
  applyTheme(nextTheme);
  try {
    await persist();
  } catch (error) {
    console.error("Failed to persist theme preference", error);
  }
}

async function onExportBackup() {
  elements.connectionStatus.textContent = "Exporting backup...";
  try {
    const result = await window.schedulerApi.exportBackup();
    if (result?.canceled) {
      elements.connectionStatus.textContent = "Backup export canceled.";
      return;
    }
    elements.connectionStatus.textContent = `Backup exported to ${result.path}`;
  } catch (error) {
    elements.connectionStatus.textContent = error.message || "Backup export failed.";
  }
}

async function onImportBackup() {
  elements.connectionStatus.textContent = "Importing backup...";
  try {
    const result = await window.schedulerApi.importBackup();
    if (result?.canceled) {
      elements.connectionStatus.textContent = "Backup import canceled.";
      return;
    }
    state.data = normalizeState(await window.schedulerApi.loadState());
    if (syncRollingCategorySlots()) {
      await persist();
    }
    if (!state.data.categories.some((category) => category.id === state.activeCategoryId)) {
      state.activeCategoryId = state.data.categories[0]?.id || "";
    }
    closePostEditor();
    closeQueueDrawer();
    await Promise.all([loadFrameMakerResources(), loadCommentFields()]);
    render();
    elements.connectionStatus.textContent = `Backup imported from ${result.path}`;
  } catch (error) {
    elements.connectionStatus.textContent = error.message || "Backup import failed.";
  }
}

async function onRefreshMetrics() {
  await loadMetrics();
}

function onMetricsPageChange() {
  state.metrics.selectedPageId = elements.metricsPageSelect.value;
  state.metrics.summary = null;
  state.metrics.daily = [];
  state.metrics.posts = [];
  state.metrics.error = "";
  renderMetrics();
}

function onMetricsRangeChange() {
  state.metrics.rangeDays = Number(elements.metricsRangeSelect.value) || 28;
}

async function onCategorySubmit(event) {
  event.preventDefault();
  const name = elements.categoryName.value.trim();
  const pageId = elements.categoryPage.value;
  const time = elements.slotRecurringTime.value;
  const weekdays = elements.recurringWeekdays.filter((checkbox) => checkbox.checked).map((checkbox) => Number(checkbox.dataset.weekday));
  if (!name || !pageId || !time || weekdays.length === 0) {
    return;
  }
  const existing = state.data.categories.find((category) => category.id === state.editingCategoryId);
  const categoryId = existing?.id || crypto.randomUUID();
  const nextCategory = {
    id: categoryId,
    pageId,
    name,
    color: elements.categoryColor.value,
    cue: elements.categoryCue.value.trim() || "Queue",
    schedule: {
      time,
      weekdays
    }
  };
  if (existing) {
    Object.assign(existing, nextCategory);
    state.data.scheduleSlots = state.data.scheduleSlots.filter((slot) => slot.categoryId !== categoryId || slot.status === "published");
  } else {
    state.data.categories.push(nextCategory);
  }
  appendUniqueScheduleSlots(buildRecurringSlots(pageId, categoryId));
  state.activeCategoryId = categoryId;
  await persist();
  elements.categoryForm.reset();
  elements.categoryColor.value = "#2563eb";
  state.editingCategoryId = "";
  closeCategoryModal();
  render();
}

function onDailyScheduleToggle() {
  const isDaily = Boolean(elements.slotRecurringDaily?.checked);
  elements.recurringWeekdays.forEach((checkbox) => {
    checkbox.checked = isDaily;
  });
}

function syncDailyScheduleToggle() {
  if (!elements.slotRecurringDaily) {
    return;
  }
  elements.slotRecurringDaily.checked = elements.recurringWeekdays.every((checkbox) => checkbox.checked);
}

function openRecurringTimePicker() {
  if (!elements.slotRecurringTime) {
    return;
  }
  elements.slotRecurringTime.focus();
  if (typeof elements.slotRecurringTime.showPicker === "function") {
    try {
      elements.slotRecurringTime.showPicker();
      return;
    } catch {}
  }
  elements.slotRecurringTime.click();
}

async function deleteCategory(categoryId) {
  const queueItemIds = state.data.queueItems
    .filter((item) => item.categoryId === categoryId)
    .map((item) => item.id);
  const scheduleSlotIds = state.data.scheduleSlots
    .filter((slot) => slot.categoryId === categoryId)
    .map((slot) => slot.id);
  markRendererDeletions({ categoryIds: [categoryId], queueItemIds, scheduleSlotIds });
  state.data.categories = state.data.categories.filter((category) => category.id !== categoryId);
  state.data.queueItems = state.data.queueItems.filter((item) => item.categoryId !== categoryId);
  state.data.scheduleSlots = state.data.scheduleSlots.filter((slot) => slot.categoryId !== categoryId);
  if (state.selectedSlotId) {
    const selectedSlot = state.data.scheduleSlots.find((slot) => slot.id === state.selectedSlotId);
    if (!selectedSlot) {
      state.selectedSlotId = "";
    }
  }
  if (state.activeCategoryId === categoryId) {
    state.activeCategoryId = state.data.categories[0]?.id || "";
  }
  await persist();
  render();
}

async function loadMetrics() {
  if (!state.metrics.selectedPageId) {
    state.metrics.error = "Add and connect a Page first.";
    renderMetrics();
    return;
  }

  state.metrics.loading = true;
  state.metrics.error = "";
  renderMetrics();

  try {
    const payload = await window.schedulerApi.fetchMetricsOverview({
      pageId: state.metrics.selectedPageId,
      days: state.metrics.rangeDays,
      postLimit: 12
    });
    state.metrics.summary = payload.summary || null;
    state.metrics.daily = Array.isArray(payload.daily) ? payload.daily : [];
    state.metrics.posts = Array.isArray(payload.posts) ? payload.posts : [];
  } catch (error) {
    state.metrics.error = error.message || "Metrics could not be loaded.";
    state.metrics.summary = null;
    state.metrics.daily = [];
    state.metrics.posts = [];
  } finally {
    state.metrics.loading = false;
    renderMetrics();
  }
}

function openCategoryModal(categoryId = "") {
  state.editingCategoryId = categoryId;
  const category = state.data.categories.find((entry) => entry.id === categoryId);
  elements.categoryModalTitle.textContent = category ? "Edit Category" : "New Category";
  if (category) {
    setSelectOptions(elements.categoryPage, availableDestinations(), category.pageId || "", "Add a destination first");
    elements.categoryPage.value = category.pageId || "";
    elements.categoryName.value = category.name || "";
    elements.categoryColor.value = category.color || "#2563eb";
    elements.categoryCue.value = category.cue || "";
    elements.slotRecurringTime.value = category.schedule?.time || "07:30";
    const weekdays = new Set(category.schedule?.weekdays || []);
    elements.recurringWeekdays.forEach((checkbox) => {
      checkbox.checked = weekdays.has(Number(checkbox.dataset.weekday));
    });
    syncDailyScheduleToggle();
  } else {
    elements.categoryForm.reset();
    elements.categoryColor.value = "#2563eb";
    elements.categoryCue.value = "Queue";
    elements.slotRecurringTime.value = "07:30";
    if (elements.slotRecurringDaily) {
      elements.slotRecurringDaily.checked = false;
    }
    elements.recurringWeekdays.forEach((checkbox) => {
      checkbox.checked = false;
    });
    setSelectOptions(elements.categoryPage, availableDestinations(), state.data.settings.defaultPageId, "Add a destination first");
  }
  elements.categoryModal.classList.remove("hidden");
}

function closeCategoryModal() {
  elements.categoryModal.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

async function onPickMedia() {
  state.activeMediaTarget = "composer";
  const result = await window.schedulerApi.pickMedia({});
  if (result.canceled) {
    return;
  }
  state.frameSourcePath = result.path;
  state.draftMediaPath = result.path;
  state.framePreviewPath = "";
  state.frameOutputPath = "";
  renderMediaPreview();
  if (elements.queueUseFrame.checked && isImagePath(result.path)) {
    await generateFrameForComposer().catch((error) => {
      setStatusMessage(error?.message || "Frame generation failed.");
    });
  }
}

async function onPickEditorMedia() {
  state.activeMediaTarget = "editor";
  const result = await window.schedulerApi.pickMedia({ archive: getArchiveSettings() });
  if (result.canceled) {
    return;
  }
  state.editorFrameSourcePath = result.path;
  state.editorMediaPath = result.path;
  if (result.archiveInfo) {
    archiveController.syncInfo(result.archiveInfo, true);
    renderArchivePanel();
  }
  state.editorFramePreviewPath = "";
  state.editorFrameOutputPath = "";
  renderEditorMediaPreview();
  if (elements.postEditorUseFrame.checked && isImagePath(result.path)) {
    openFrameModalForEditor();
  }
}

async function onGenerateComment() {
  elements.generateCommentButton.disabled = true;
  try {
    const result = await window.schedulerApi.generateComment({
      askAuntieMode: "always",
      askAuntieProbability: 1,
      includeEmporium: true
    });
    elements.queueFirstComment.value = result.comment || "";
  } finally {
    elements.generateCommentButton.disabled = false;
  }
}

async function onGenerateEditorComment() {
  elements.postEditorGenerateComment.disabled = true;
  try {
    const result = await window.schedulerApi.generateComment({
      askAuntieMode: "always",
      askAuntieProbability: 1,
      includeEmporium: true
    });
    elements.postEditorFirstComment.value = result.comment || "";
  } finally {
    elements.postEditorGenerateComment.disabled = false;
  }
}

async function archiveDraftMediaForSubmit() {
  const sourcePath = state.frameSourcePath || state.draftMediaPath;
  if (!sourcePath) {
    return "";
  }
  const archiveSettings = getArchiveSettings();
  if (!archiveSettings.enabled) {
    return sourcePath;
  }
  const result = await window.schedulerApi.archiveMedia([sourcePath], archiveSettings);
  if (result.archiveInfo) {
    archiveController.syncInfo(result.archiveInfo, true);
    renderArchivePanel();
  }
  const archivedPath = result.path || result.paths?.[0] || sourcePath;
  if (state.frameSourcePath === sourcePath) {
    state.frameSourcePath = archivedPath;
  }
  if (state.draftMediaPath === sourcePath) {
    state.draftMediaPath = archivedPath;
  }
  return archivedPath;
}

async function onQueueSubmit(event) {
  event.preventDefault();
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  const pageId = activeCategory?.pageId || "";
  const categoryId = activeCategory?.id || "";
  const text = elements.queueText.value.trim();
  const type = elements.queueType.value;
  if (!pageId || !categoryId || !text) {
    setStatusMessage(!activeCategory ? "Choose a category before adding a queue item." : "Post text is required before adding to the queue.");
    return;
  }
  try {
    if (elements.queueUseFrame.checked && isImagePath(state.frameSourcePath || state.draftMediaPath)) {
      await applyFrameRecipeToTarget("composer");
    }
    const archivedMediaPath = await archiveDraftMediaForSubmit();

    const existing = state.data.queueItems.find((item) => item.id === state.editingQueueItemId);
    const normalizedMedia = normalizeQueueItemMedia({
      type,
      useFrame: elements.queueUseFrame.checked,
      mediaPath: archivedMediaPath || state.frameSourcePath || state.draftMediaPath,
      finalMediaPath: state.frameOutputPath || state.draftMediaPath,
      frameSettings: state.frameSettings
    });
    const payload = {
      id: existing?.id || crypto.randomUUID(),
      pageId,
      categoryId,
      type: normalizedMedia.type,
      text,
      mediaPath: normalizedMedia.mediaPath,
      finalMediaPath: normalizedMedia.finalMediaPath,
      useFrame: normalizedMedia.useFrame,
      frameSettings: normalizedMedia.frameSettings,
      firstComment: elements.queueFirstComment.value.trim(),
      status: existing?.status || "queued",
      createdAt: existing?.createdAt || new Date().toISOString(),
      publishedAt: existing?.publishedAt || "",
      publishedObjectId: existing?.publishedObjectId || "",
      publishedPostId: existing?.publishedPostId || "",
      publishedCommentId: existing?.publishedCommentId || "",
      facebookScheduledObjectId: existing?.facebookScheduledObjectId || "",
      facebookScheduledPostId: existing?.facebookScheduledPostId || "",
      facebookScheduledAt: existing?.facebookScheduledAt || "",
      facebookScheduledPublishTime: existing?.facebookScheduledPublishTime || "",
      livePostResolvedAt: existing?.livePostResolvedAt || "",
      firstCommentStatus: elements.queueFirstComment.value.trim() ? existing?.firstCommentStatus || "pending" : "none",
      firstCommentRetryCount: existing?.firstCommentRetryCount || 0,
      nextFirstCommentRetryAt: existing?.nextFirstCommentRetryAt || "",
      lastFirstCommentAttemptAt: existing?.lastFirstCommentAttemptAt || "",
      firstCommentLastTargets: existing?.firstCommentLastTargets || [],
      firstCommentLastError: existing?.firstCommentLastError || "",
      errorMessage: "",
      order: existing?.order ?? nextQueueOrder()
    };

    if (existing) {
      Object.assign(existing, payload);
    } else {
      insertQueueItem(payload, elements.queuePosition.value);
    }

    await persist();
    resetQueueForm();
    closeComposerModal({ reset: false });
    render();
    setStatusMessage(existing ? "Queue item updated." : `Queue item added to ${activeCategory.name}.`);
  } catch (error) {
    console.error("Queue submit failed", error);
    setStatusMessage(error?.message || "Could not add the item to the queue.");
  }
}

async function publishQueueItemNow(queueItemId) {
  state.publishingQueueItemIds.add(queueItemId);
  setStatusMessage("Publishing selected item...");
  renderQueueList();
  try {
    await window.schedulerApi.publishQueueItemNow(queueItemId);
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage("Selected item published.");
    render();
  } catch (error) {
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage(error.message || "Selected item failed to publish.");
    render();
  } finally {
    state.publishingQueueItemIds.delete(queueItemId);
    renderQueueList();
  }
}

function setViewMode(mode) {
  const anchorDate = resolveCalendarAnchorDate();
  state.viewMode = mode;
  state.data.settings.calendarViewMode = mode;
  state.selectedDate = toDateKey(anchorDate);
  state.visibleDate = mode === "month"
    ? startOfMonth(anchorDate)
    : startOfWeek(anchorDate);
  renderScheduler();
  persist().catch((error) => {
    console.error("Failed to persist calendar view mode", error);
  });
}

function shiftRange(step) {
  const current = ensureValidDate(state.visibleDate, resolveCalendarAnchorDate());
  state.visibleDate = state.viewMode === "month" ? addMonths(current, step) : addDays(current, step * 7);
  renderScheduler();
}

function resetRangeToToday() {
  const today = new Date();
  state.selectedDate = toDateKey(today);
  state.visibleDate = state.viewMode === "month" ? startOfMonth(today) : startOfWeek(today);
  renderScheduler();
}

function openFrameModal() {
  state.activeMediaTarget = "composer";
  generateFrameForComposer().catch((error) => {
    setStatusMessage(error?.message || "Frame generation failed.");
  });
}

function onQueueUseFrameChange() {
  if (!elements.queueUseFrame.checked) {
    state.framePreviewPath = "";
    state.frameOutputPath = "";
    state.draftMediaPath = state.frameSourcePath || state.draftMediaPath;
    renderMediaPreview();
    setStatusMessage("Frame removed. The source image will be used.");
    return;
  }
  if (state.frameSourcePath && isImagePath(state.frameSourcePath)) {
    generateFrameForComposer().catch((error) => {
      setStatusMessage(error?.message || "Frame generation failed.");
    });
  }
}

async function generateFrameForComposer() {
  state.activeMediaTarget = "composer";
  if (!state.frameSourcePath || !isImagePath(state.frameSourcePath)) {
    setStatusMessage("Choose an image before generating a frame.");
    return null;
  }
  await ensureFrameProfilesLoaded();
  const selectedProfileId = elements.queueFrameProfile?.value || state.frameSettings.profileId || "";
  if (selectedProfileId) {
    state.frameSettings = settingsFromFrameProfile(selectedProfileId, state.frameSettings);
  }
  state.frameSettings = {
    ...state.frameSettings,
    recipeShuffleSeed: `${Date.now()}-${Math.random()}`
  };
  setStatusMessage("Generating frame...");
  const result = await applyFrameRecipeToTarget("composer");
  renderMediaPreview();
  setStatusMessage(`Frame generated${result?.usedPattern ? ` (${result.usedPattern})` : ""}.`);
  return result;
}

async function ensureFrameProfilesLoaded() {
  if (state.frameMakerProfiles.length > 0) {
    return;
  }
  const frameMaker = getFrameMakerBridge();
  if (typeof frameMaker.getProfiles === "function") {
    state.frameMakerProfiles = await frameMaker.getProfiles();
    renderSavedFrameProfileSelectors();
  }
}

function openFrameModalForEditor() {
  state.activeMediaTarget = "editor";
  if (!state.editorFrameSourcePath || !isImagePath(state.editorFrameSourcePath)) {
    elements.frameStatus.textContent = "Choose an image first. Videos and text posts cannot be framed.";
    return;
  }
  state.frameSettings = { ...(state.editorFrameSettings || defaultFrameSettings()) };
  syncFrameControls();
  elements.frameModal.classList.remove("hidden");
}

async function openFrameMakerPanel() {
  state.activeMediaTarget = "composer";
  if (
    state.frameMakerPatterns.length === 0
    && state.frameMakerPalettes.length === 0
    && state.frameMakerProfiles.length === 0
  ) {
    await loadFrameMakerResources().catch((error) => {
      console.error("Frame Maker resources failed to load", error);
    });
  }
  state.frameSettings = { ...(state.frameSettings || defaultFrameSettings()) };
  elements.frameStatus.textContent =
    "Frame Maker workspace open. Adjust the recipe rails, then click Generate Preview.";
  syncFrameControls();
  elements.frameModal.classList.remove("hidden");
}

function closeFrameModal() {
  elements.frameModal.classList.add("hidden");
  flushPendingScheduleAutoRefresh();
}

async function loadFrameMakerResources() {
  let frameConfig = null;
  const frameMaker = getFrameMakerBridge();
  try {
    frameConfig = typeof frameMaker.getConfig === "function" ? await frameMaker.getConfig() : null;
  } catch {}
  try {
    state.frameMakerPatterns = typeof frameMaker.getPatterns === "function" ? await frameMaker.getPatterns() : [];
  } catch {
    state.frameMakerPatterns = [];
  }
  try {
    state.frameMakerPalettes = typeof frameMaker.getPalettes === "function" ? await frameMaker.getPalettes() : [];
  } catch {
    state.frameMakerPalettes = [];
  }
  try {
    state.frameMakerBackgrounds = typeof frameMaker.getGraphics === "function" ? await frameMaker.getGraphics("background") : [];
  } catch {
    state.frameMakerBackgrounds = [];
  }
  try {
    state.frameMakerFrames = typeof frameMaker.getGraphics === "function" ? await frameMaker.getGraphics("frame") : [];
  } catch {
    state.frameMakerFrames = [];
  }
  try {
    state.frameMakerCornerIcons = typeof frameMaker.getGraphics === "function" ? await frameMaker.getGraphics("corner") : [];
  } catch {
    state.frameMakerCornerIcons = [];
  }
  try {
  state.frameMakerProfiles = typeof frameMaker.getProfiles === "function" ? await frameMaker.getProfiles() : [];
  } catch {
    state.frameMakerProfiles = [];
  }
  if (frameConfig) {
    const selectedPatternNames = Array.isArray(state.frameSettings.selectedPatternNames) && state.frameSettings.selectedPatternNames.length
      ? state.frameSettings.selectedPatternNames
      : Array.isArray(frameConfig.workingSettings?.selectedPatternNames) && frameConfig.workingSettings.selectedPatternNames.length
        ? frameConfig.workingSettings.selectedPatternNames
        : [state.frameSettings.pattern_mode || frameConfig.selectedPattern || defaultFrameSettings().pattern_mode];
    state.frameSettings = {
      ...defaultFrameSettings(),
      ...(frameConfig.workingSettings || {}),
      ...state.frameSettings,
      builderMode: state.frameSettings.builderMode || frameConfig.builderMode || "basic",
      selectedPatternNames,
      pattern_mode: FRAME_PATTERN_ALIASES[selectedPatternNames[0] || state.frameSettings.pattern_mode || frameConfig.selectedPattern] || state.frameSettings.pattern_mode || frameConfig.selectedPattern || defaultFrameSettings().pattern_mode,
      backgroundAssetId: "",
      frameAssetId: "",
      cornerAssetId: state.frameSettings.cornerAssetId || frameConfig.selectedCornerIconId || "",
      profileId: state.frameSettings.profileId || frameConfig.selectedProfileId || ""
    };
  }
  const patternSelection = resolveFramePatternSelection(state.frameSettings);
  state.frameSettings.selectedPatternNames = patternSelection.selectedPatternNames;
  state.frameSettings.pattern_mode = patternSelection.primaryPattern;
  if (!state.frameSettings.cornerAssetId && state.frameMakerCornerIcons.length) {
    state.frameSettings.cornerAssetId = state.frameMakerCornerIcons[0].id;
  }
  renderFramePatternOptions();
  renderFramePaletteOptions();
  renderFrameGraphicOptions("corner");
  renderFrameProfileOptions();
  renderFrameBuilderState();
}

function renderFramePatternOptions() {
  const patterns = getFramePatternLibrary();
  const selection = resolveFramePatternSelection(state.frameSettings);
  if (elements.framePattern) {
    elements.framePattern.innerHTML = "";
    patterns.forEach((pattern) => {
      const option = document.createElement("option");
      option.value = pattern.name;
      option.textContent = formatFramePatternLabel(pattern.name, Boolean(pattern.locked));
      option.title = pattern.description || "";
      elements.framePattern.appendChild(option);
    });
  }
  if (elements.framePatternGroups) {
    elements.framePatternGroups.innerHTML = "";
    FRAME_PATTERN_FAMILIES.forEach((family) => {
      const familyPatterns = patterns.filter((pattern) => pattern.family === family.key);
      if (!familyPatterns.length) {
        return;
      }
      const group = document.createElement("section");
      group.className = "frame-pattern-group";
      const title = document.createElement("div");
      title.className = "frame-pattern-group-title";
      title.textContent = family.label;
      group.appendChild(title);
      const buttonGrid = document.createElement("div");
      buttonGrid.className = "frame-pattern-button-grid";
      familyPatterns.forEach((pattern) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "frame-pattern-button";
        button.dataset.framePatternName = pattern.name;
        button.textContent = formatFramePatternLabel(pattern.name, Boolean(pattern.locked));
        button.title = pattern.description || "";
        buttonGrid.appendChild(button);
      });
      group.appendChild(buttonGrid);
      elements.framePatternGroups.appendChild(group);
    });
  }
  state.frameSettings.selectedPatternNames = selection.selectedPatternNames;
  state.frameSettings.pattern_mode = selection.primaryPattern;
  syncVisibleFramePatternControls(state.frameSettings);
}

function renderFramePaletteOptions() {
  const select = elements.framePalette;
  if (!select) {
    return;
  }
  select.innerHTML = "";
  if (state.frameMakerPalettes.length === 0) {
    const fallback = document.createElement("option");
    fallback.value = "";
    fallback.textContent = "Default palette";
    select.appendChild(fallback);
  } else {
    state.frameMakerPalettes.forEach((palette) => {
      const option = document.createElement("option");
      option.value = palette.name;
      option.textContent = palette.locked ? `${palette.name} (Pinned)` : palette.name;
      select.appendChild(option);
    });
  }
  const paletteValue = state.frameSettings.paletteName || select.options[0]?.value || "";
  select.value = paletteValue;
  state.frameSettings.paletteName = paletteValue;
}

function renderFrameGraphicOptions(type) {
  const select = type === "background"
    ? elements.frameBackgroundAsset
    : type === "frame"
      ? elements.frameFrameAsset
      : elements.frameCornerAsset;
  if (!select) {
    return;
  }
  const items = type === "background"
    ? state.frameMakerBackgrounds
    : type === "frame"
      ? state.frameMakerFrames
      : state.frameMakerCornerIcons;
  const selectedKey = type === "background"
    ? "backgroundAssetId"
    : type === "frame"
      ? "frameAssetId"
      : "cornerAssetId";
  select.innerHTML = "";
  const noneOption = document.createElement("option");
  noneOption.value = "";
  noneOption.textContent = `No ${type === "corner" ? "corner icon" : type}`;
  select.appendChild(noneOption);
  items.forEach((item) => {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.name;
    option.title = item.path || "";
    select.appendChild(option);
  });
  select.value = state.frameSettings[selectedKey] || "";
}

function renderFrameProfileOptions() {
  const select = elements.frameProfile;
  if (!select) {
    return;
  }
  select.innerHTML = "";
  const noneOption = document.createElement("option");
  noneOption.value = "";
  noneOption.textContent = "Current working recipe";
  select.appendChild(noneOption);
  state.frameMakerProfiles.forEach((profile) => {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.locked ? `${profile.name} (Pinned)` : profile.name;
    select.appendChild(option);
  });
  select.value = state.frameSettings.profileId || "";
  renderSavedFrameProfileSelectors();
}

function renderSavedFrameProfileSelectors() {
  [
    { select: elements.queueFrameProfile, selectedId: state.frameSettings.profileId || "", placeholder: "No saved frame recipe" },
    { select: elements.postEditorFrameProfile, selectedId: state.editorFrameSettings?.profileId || "", placeholder: "No saved frame recipe" }
  ].forEach(({ select, selectedId, placeholder }) => {
    if (!select) {
      return;
    }
    select.innerHTML = "";
    const noneOption = document.createElement("option");
    noneOption.value = "";
    noneOption.textContent = placeholder;
    select.appendChild(noneOption);
    state.frameMakerProfiles.forEach((profile) => {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = profile.locked ? `${profile.name} (Pinned)` : profile.name;
      select.appendChild(option);
    });
    select.value = selectedId || "";
  });
}

function frameProfileById(profileId) {
  return state.frameMakerProfiles.find((entry) => entry.id === profileId) || null;
}

function settingsFromFrameProfile(profileId, fallbackSettings = {}) {
  const profile = frameProfileById(profileId);
  if (!profile) {
    return {
      ...defaultFrameSettings(),
      ...(fallbackSettings || {}),
      profileId: ""
    };
  }
  return {
    ...defaultFrameSettings(),
    ...profile.settings,
    profileId: profile.id
  };
}

function renderFrameBuilderState() {
  if (elements.frameBuilderHelp) {
    elements.frameBuilderHelp.textContent = "Build a frame recipe with three linked color slots. Each run picks one of your selected patterns.";
  }
  const borderDisabled = (elements.frameBorderMode?.value || state.frameSettings.borderMode) === "none";
  if (elements.frameBorderToggle) {
    elements.frameBorderToggle.textContent = borderDisabled ? "Border Off" : "Border On";
    elements.frameBorderToggle.classList.toggle("is-soft-danger", borderDisabled);
    elements.frameBorderToggle.classList.toggle("is-soft-enabled", !borderDisabled);
  }
}

function schedulePersistFrameSettings() {
  const frameMaker = getFrameMakerBridge();
  if (typeof frameMaker.setWorkingSettings !== "function") {
    return;
  }
  if (persistFrameSettingsTimer) {
    window.clearTimeout(persistFrameSettingsTimer);
  }
  persistFrameSettingsTimer = window.setTimeout(() => {
    persistFrameSettingsTimer = null;
    const settings = collectFrameSettings();
    state.frameSettings = settings;
    frameMaker.setWorkingSettings(settings).catch((error) => {
      console.error("Persist frame settings failed", error);
    });
  }, 200);
}

function formatFramePatternLabel(name, locked = false) {
  const normalizedName = FRAME_PATTERN_ALIASES[name] || name;
  const match = getFramePatternLibrary().find((pattern) => pattern.name === normalizedName);
  const base = match?.label || normalizedName;
  return locked ? `${base} (Pinned)` : base;
}

function normalizeHexColor(value, fallback = "#000000") {
  const raw = String(value || "").trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    return `#${raw.toUpperCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    return `#${raw.split("").map((char) => `${char}${char}`).join("").toUpperCase()}`;
  }
  return fallback;
}

function randomHexColor() {
  const bytes = Array.from({ length: 3 }, () => Math.floor(Math.random() * 256));
  return `#${bytes.map((value) => value.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function framePatternUsesGradient(patternName) {
  const normalizedPattern = FRAME_PATTERN_ALIASES[patternName] || patternName || "";
  return normalizedPattern === "top-to-bottom-gradient" || normalizedPattern === "side-to-side-gradient";
}

function resolveExecutedFramePatterns(settings = {}, seedInput = "") {
  const selection = resolveFramePatternSelection(settings);
  const random = createFrameRecipeRandom([
    seedInput,
    selection.selectedPatternNames.join(",")
  ].join("|"));
  return [selection.selectedPatternNames[Math.floor(random() * selection.selectedPatternNames.length)] || selection.primaryPattern];
}

function createFrameRecipeRandom(seedInput) {
  let seed = 0;
  const source = String(seedInput || "omelette-frame-recipe");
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

function createFrameRecipeShuffleSeed() {
  if (typeof crypto?.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function clampFrameBorderWidth(value, fallback = defaultFrameSettings().border_width) {
  return Math.max(10, Math.min(25, Number(value) || fallback));
}

function resolveFrameBackgroundMultiplier(backgroundBand, borderWidth) {
  const safeBorderWidth = clampFrameBorderWidth(borderWidth);
  const ratio = Math.max(0, Number(backgroundBand) || 0) / safeBorderWidth;
  return FRAME_BACKGROUND_BAND_MULTIPLIERS.reduce((closest, candidate) => (
    Math.abs(candidate - ratio) < Math.abs(closest - ratio) ? candidate : closest
  ), FRAME_BACKGROUND_BAND_MULTIPLIERS[0]);
}

function currentFrameBackgroundMultiplier() {
  const activeButton = elements.frameBackgroundBandOptions.find((button) => button.classList.contains("is-active"));
  if (activeButton) {
    return Number(activeButton.dataset.frameBackgroundMultiplier) || FRAME_BACKGROUND_BAND_MULTIPLIERS[0];
  }
  return resolveFrameBackgroundMultiplier(state.frameSettings.backgroundBand, state.frameSettings.border_width);
}

function sanitizeFrameRecipeColors(values = [], fallback = []) {
  return FRAME_RECIPE_SLOT_NUMBERS.map((_, index) => normalizeHexColor(values[index], fallback[index] || "#000000"));
}

function resolveLinkedFrameRecipeColors(settings = {}, defaults = defaultFrameSettings()) {
  const groups = [
    sanitizeFrameRecipeColors(settings.borderColors, defaults.borderColors),
    sanitizeFrameRecipeColors(settings.backgroundColors, defaults.backgroundColors),
    sanitizeFrameRecipeColors(settings.patternColors, defaults.patternColors)
  ];
  const uniqueColors = [];
  groups.flat().forEach((color) => {
    if (!uniqueColors.includes(color)) {
      uniqueColors.push(color);
    }
  });
  return FRAME_RECIPE_SLOT_NUMBERS.map((_, index) => uniqueColors[index] || defaults.borderColors[index] || "#000000");
}

function syncRecipeColorControls(inputs = [], pickers = [], colors = []) {
  colors.forEach((color, index) => {
    if (inputs[index]) {
      inputs[index].value = color;
    }
    if (pickers[index]) {
      pickers[index].value = color;
    }
  });
}

function collectRecipeColors(inputs = [], pickers = [], currentColors = [], fallbackColors = []) {
  return FRAME_RECIPE_SLOT_NUMBERS.map((_, index) => {
    const input = inputs[index];
    const picker = pickers[index];
    const fallback = currentColors[index] || fallbackColors[index] || "#000000";
    const nextColor = input?.matches(":focus")
      ? input.value
      : picker?.value || input?.value || fallback;
    return normalizeHexColor(nextColor, fallback);
  });
}

function syncFrameBorderWidthLabel(value) {
  if (elements.frameBorderWidthValue) {
    elements.frameBorderWidthValue.textContent = `${String(value)} px`;
  }
}

function syncFrameBackgroundControls(multiplier, borderWidth) {
  elements.frameBackgroundBandOptions.forEach((button) => {
    const buttonMultiplier = Number(button.dataset.frameBackgroundMultiplier) || FRAME_BACKGROUND_BAND_MULTIPLIERS[0];
    const isActive = buttonMultiplier === multiplier;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-pressed", isActive ? "true" : "false");
  });
  if (elements.frameBackgroundBandValue) {
    elements.frameBackgroundBandValue.textContent = `${multiplier}x the border width (${multiplier * borderWidth} px)`;
  }
}

function setFramePreviewPendingStatus(message = "Recipe updated. Click Generate Preview to refresh the preview.") {
  if (elements.frameStatus) {
    elements.frameStatus.textContent = message;
  }
}

function resolvePreviewFrameRecipe(settings = {}) {
  const defaults = defaultFrameSettings();
  const borderColors = sanitizeFrameRecipeColors(settings.borderColors, defaults.borderColors);
  const backgroundColors = sanitizeFrameRecipeColors(settings.backgroundColors, defaults.backgroundColors);
  const patternColors = sanitizeFrameRecipeColors(settings.patternColors, defaults.patternColors);
  const seedInput = [
    settings.pattern_mode,
    normalizeSelectedFramePatternNames(settings.selectedPatternNames || [settings.pattern_mode]).join(","),
    settings.borderMode,
    settings.recipeShuffleSeed,
    settings.backgroundBand,
    settings.border_width,
    settings.patternDensity,
    borderColors.join(","),
    backgroundColors.join(","),
    patternColors.join(",")
  ].join("|");
  const random = createFrameRecipeRandom(seedInput);
  const executedPatterns = resolveExecutedFramePatterns(settings, seedInput);
  const pickIndex = (indices, colors, usedColors = new Set()) => {
    const preferred = indices.filter((index) => !usedColors.has(colors[index]));
    const pool = preferred.length ? preferred : indices;
    return pool[Math.floor(random() * pool.length)];
  };
  const indices = [0, 1, 2];
  const borderIndex = pickIndex(indices, borderColors);
  const usedColors = new Set([borderColors[borderIndex]]);
  const backgroundIndex = pickIndex(indices.filter((index) => index !== borderIndex), backgroundColors, usedColors);
  usedColors.add(backgroundColors[backgroundIndex]);
  const patternIndex = pickIndex(indices.filter((index) => index !== borderIndex && index !== backgroundIndex), patternColors, usedColors);
  const usesGradient = executedPatterns.some((patternName) => framePatternUsesGradient(patternName));
  return {
    executedPatterns,
    backgroundColor: backgroundColors[backgroundIndex],
    borderColor: borderColors[borderIndex],
    patternColor: patternColors[patternIndex],
    patternGradientColor: usesGradient ? backgroundColors[backgroundIndex] : patternColors[patternIndex]
  };
}

function backgroundBandPixels(value) {
  return Math.max(0, Math.min(125, Number(value) || 0));
}

function drawPatternOverlay(context, width, height, pattern, patternColor, density = 52) {
  const normalizedPattern = FRAME_PATTERN_ALIASES[pattern] || pattern || "circles";
  context.fillStyle = patternColor;
  context.strokeStyle = patternColor;
  const normalizedDensity = Math.max(10, Math.min(100, Number(density) || 52));
  const spacing = Math.max(14, 62 - normalizedDensity * 0.42);
  const size = Math.max(8, 30 - normalizedDensity * 0.18);
  if (normalizedPattern === "horizontal-stripes") {
    const stripeHeight = Math.max(8, 34 - normalizedDensity * 0.22);
    for (let y = 0; y < height; y += stripeHeight * 2) {
      context.fillRect(0, y, width, stripeHeight);
    }
    return;
  }
  if (normalizedPattern === "vertical-stripes") {
    const stripeWidth = Math.max(8, 34 - normalizedDensity * 0.22);
    for (let x = 0; x < width; x += stripeWidth * 2) {
      context.fillRect(x, 0, stripeWidth, height);
    }
    return;
  }
  if (normalizedPattern === "diagonal-stripes") {
    const stripeWidth = Math.max(10, 30 - normalizedDensity * 0.16);
    context.save();
    context.translate(width / 2, height / 2);
    context.rotate(-Math.PI / 4);
    for (let x = -width - height; x < width + height; x += stripeWidth * 2) {
      context.fillRect(x, -height * 1.5, stripeWidth, height * 3);
    }
    context.restore();
    return;
  }
  if (normalizedPattern === "cross-lines") {
    const lineGap = Math.max(14, 54 - normalizedDensity * 0.36);
    const lineWidth = Math.max(1, 5 - normalizedDensity * 0.03);
    context.lineWidth = lineWidth;
    context.beginPath();
    for (let y = 0; y <= height; y += lineGap) {
      context.moveTo(0, y);
      context.lineTo(width, y);
    }
    for (let x = 0; x <= width; x += lineGap) {
      context.moveTo(x, 0);
      context.lineTo(x, height);
    }
    context.stroke();
    return;
  }
  if (normalizedPattern === "checkerboard") {
    const tileSize = Math.max(16, 46 - normalizedDensity * 0.22);
    for (let row = 0; row < height / tileSize + 1; row += 1) {
      for (let column = row % 2; column < width / tileSize + 1; column += 2) {
        context.fillRect(column * tileSize, row * tileSize, tileSize, tileSize);
      }
    }
    return;
  }
  if (normalizedPattern === "lattice") {
    const tile = Math.max(20, 56 - normalizedDensity * 0.26);
    context.lineWidth = Math.max(2, 7 - normalizedDensity * 0.04);
    for (let y = -tile; y < height + tile * 2; y += tile * 2) {
      for (let x = -tile; x < width + tile * 2; x += tile * 2) {
        context.beginPath();
        context.moveTo(x + tile, y);
        context.lineTo(x + tile * 2, y + tile);
        context.lineTo(x + tile, y + tile * 2);
        context.lineTo(x, y + tile);
        context.closePath();
        context.stroke();
      }
    }
    return;
  }
  if (normalizedPattern === "hexagons") {
    const tile = Math.max(18, 42 - normalizedDensity * 0.18);
    const hexWidth = tile * 1.7;
    const hexHeight = tile * 1.5;
    context.lineWidth = Math.max(2, 6 - normalizedDensity * 0.03);
    for (let row = 0; row < height / hexHeight + 2; row += 1) {
      const offset = row % 2 === 0 ? 0 : hexWidth / 2;
      for (let x = -hexWidth; x < width + hexWidth; x += hexWidth) {
        const centerX = x + offset;
        const centerY = row * hexHeight;
        context.beginPath();
        context.moveTo(centerX - hexWidth * 0.25, centerY - hexHeight * 0.5);
        context.lineTo(centerX + hexWidth * 0.25, centerY - hexHeight * 0.5);
        context.lineTo(centerX + hexWidth * 0.5, centerY);
        context.lineTo(centerX + hexWidth * 0.25, centerY + hexHeight * 0.5);
        context.lineTo(centerX - hexWidth * 0.25, centerY + hexHeight * 0.5);
        context.lineTo(centerX - hexWidth * 0.5, centerY);
        context.closePath();
        context.stroke();
      }
    }
    return;
  }
  if (normalizedPattern === "chevrons") {
    const step = Math.max(24, 72 - normalizedDensity * 0.34);
    const amplitude = Math.max(10, step * 0.32);
    context.lineWidth = Math.max(3, 8 - normalizedDensity * 0.04);
    for (let y = -step; y <= height + step; y += step) {
      context.beginPath();
      for (let x = -step; x <= width + step; x += step) {
        if (x === -step) {
          context.moveTo(x, y);
        }
        context.lineTo(x + step / 2, y + amplitude);
        context.lineTo(x + step, y);
      }
      context.stroke();
    }
    return;
  }
  if (normalizedPattern === "sunburst") {
    const cx = width / 2;
    const cy = height / 2;
    const spokeCount = Math.max(14, Math.round(normalizedDensity / 3));
    context.save();
    context.translate(cx, cy);
    for (let spoke = 0; spoke < spokeCount; spoke += 1) {
      const startAngle = (Math.PI * 2 * spoke) / spokeCount;
      const endAngle = startAngle + Math.PI / spokeCount;
      context.globalAlpha = 0.1 + (spoke % 2) * 0.08;
      context.beginPath();
      context.moveTo(0, 0);
      context.arc(0, 0, Math.max(width, height), startAngle, endAngle);
      context.closePath();
      context.fill();
    }
    context.restore();
    context.globalAlpha = 1;
    return;
  }
  if (normalizedPattern === "concentric-rings") {
    const cx = width / 2;
    const cy = height / 2;
    const ringGap = Math.max(18, 66 - normalizedDensity * 0.3);
    context.save();
    context.lineWidth = Math.max(8, 22 - normalizedDensity * 0.12);
    for (let radius = ringGap; radius < Math.max(width, height); radius += ringGap) {
      context.globalAlpha = Math.max(0.12, 0.4 - radius / Math.max(width, height) * 0.25);
      context.beginPath();
      context.arc(cx, cy, radius, 0, Math.PI * 2);
      context.stroke();
    }
    context.restore();
    context.globalAlpha = 1;
    return;
  }
  if (normalizedPattern === "speckles") {
    const count = Math.max(90, normalizedDensity * 7);
    const dotSize = Math.max(2, 7 - normalizedDensity * 0.03);
    for (let index = 0; index < count; index += 1) {
      const x = ((index * 47) % 1000) / 1000 * width;
      const y = ((index * 91) % 1000) / 1000 * height;
      const radius = dotSize * (0.35 + ((index * 17) % 100) / 100);
      context.globalAlpha = 0.18 + (((index * 13) % 100) / 100) * 0.42;
      context.beginPath();
      context.arc(x, y, radius, 0, Math.PI * 2);
      context.fill();
    }
    context.globalAlpha = 1;
    return;
  }
  if (normalizedPattern === "woven-dash") {
    const gap = Math.max(20, 58 - normalizedDensity * 0.34);
    const dash = Math.max(10, 26 - normalizedDensity * 0.12);
    context.lineCap = "round";
    context.lineWidth = Math.max(2, 7 - normalizedDensity * 0.04);
    for (let y = gap / 2; y < height + gap; y += gap) {
      for (let x = gap / 2; x < width + gap; x += gap) {
        context.beginPath();
        context.moveTo(x - dash / 2, y);
        context.lineTo(x + dash / 2, y);
        context.stroke();
        context.beginPath();
        context.moveTo(x, y - dash / 2);
        context.lineTo(x, y + dash / 2);
        context.stroke();
      }
    }
    return;
  }
  if (normalizedPattern === "confetti") {
    const count = Math.max(50, normalizedDensity * 2);
    for (let index = 0; index < count; index += 1) {
      const x = ((index * 47) % 1000) / 1000 * width;
      const y = ((index * 89) % 1000) / 1000 * height;
      const bitWidth = Math.max(3, 8 - normalizedDensity * 0.02 + (index % 3));
      const bitHeight = Math.max(6, 12 - normalizedDensity * 0.04 + (index % 4));
      context.save();
      context.globalAlpha = 0.26 + ((index % 4) * 0.14);
      context.translate(x, y);
      context.rotate(((index * 31) % 360) * Math.PI / 180);
      context.fillRect(-bitWidth / 2, -bitHeight / 2, bitWidth, bitHeight);
      context.restore();
    }
    context.globalAlpha = 1;
    return;
  }
  if (normalizedPattern === "zig-zag") {
    const step = Math.max(18, 54 - normalizedDensity * 0.24);
    const amplitude = Math.max(8, step * 0.34);
    context.lineWidth = Math.max(2, 6 - normalizedDensity * 0.03);
    for (let y = 0; y < height + step; y += step) {
      context.beginPath();
      for (let x = -step; x <= width + step * 2; x += step) {
        if (x === -step) {
          context.moveTo(x, y + step);
        }
        context.lineTo(x + step * 0.5, y + step - amplitude);
        context.lineTo(x + step, y + step);
      }
      context.stroke();
    }
    return;
  }
  if (normalizedPattern === "wave-lines") {
    const step = Math.max(20, 64 - normalizedDensity * 0.28);
    const amplitude = Math.max(6, step * 0.22);
    context.lineWidth = Math.max(2, 6 - normalizedDensity * 0.03);
    for (let y = step / 2; y < height + step; y += step) {
      context.beginPath();
      context.moveTo(0, y);
      for (let x = 0; x < width + step * 2; x += step * 2) {
        context.bezierCurveTo(
          x + step * 0.4,
          y - amplitude,
          x + step * 0.9,
          y - amplitude,
          x + step,
          y
        );
        context.bezierCurveTo(
          x + step * 1.4,
          y + amplitude,
          x + step * 1.9,
          y + amplitude,
          x + step * 2,
          y
        );
      }
      context.stroke();
    }
    return;
  }
  for (let y = spacing / 2; y < height + spacing; y += spacing) {
    for (let x = spacing / 2; x < width + spacing; x += spacing) {
      if (normalizedPattern === "grid-dots") {
        context.beginPath();
        context.arc(x, y, size / 2.3, 0, Math.PI * 2);
        context.fill();
        context.globalAlpha = 0.65;
        context.beginPath();
        context.arc(x + spacing / 2, y + spacing / 2, size / 3.2, 0, Math.PI * 2);
        context.fill();
        context.globalAlpha = 1;
      } else if (normalizedPattern === "squares") {
        context.fillRect(x - size / 2, y - size / 2, size, size);
      } else if (normalizedPattern === "triangles") {
        context.beginPath();
        context.moveTo(x, y - size / 1.1);
        context.lineTo(x - size / 1.1, y + size / 1.1);
        context.lineTo(x + size / 1.1, y + size / 1.1);
        context.closePath();
        context.fill();
      } else if (normalizedPattern === "diamonds") {
        drawDiamond(context, x, y, size / 1.35);
      } else if (normalizedPattern === "plus-signs") {
        const arm = size * 0.24;
        const stem = size * 0.78;
        context.fillRect(x - arm / 2, y - stem / 2, arm, stem);
        context.fillRect(x - stem / 2, y - arm / 2, stem, arm);
      } else if (normalizedPattern === "hearts") {
        drawHeart(context, x, y - size * 0.4, size * 0.7);
      } else if (normalizedPattern === "stars") {
        drawStar(context, x, y, size * 0.52, size * 0.24);
      } else if (normalizedPattern === "scallops") {
        context.beginPath();
        context.arc(x, y, size * 0.48, Math.PI, 0, false);
        context.stroke();
      } else {
        context.beginPath();
        context.arc(x, y, size / 2, 0, Math.PI * 2);
        context.fill();
      }
    }
  }
}

function drawGradientOverlay(context, width, height, pattern, primaryColor, secondaryColor) {
  const normalizedPattern = FRAME_PATTERN_ALIASES[pattern] || pattern || "";
  if (!framePatternUsesGradient(normalizedPattern)) {
    return false;
  }
  const gradient = normalizedPattern === "side-to-side-gradient"
    ? context.createLinearGradient(0, 0, width, 0)
    : context.createLinearGradient(0, 0, 0, height);
  gradient.addColorStop(0, primaryColor);
  gradient.addColorStop(1, secondaryColor);
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  return true;
}

function drawFramePatternExecution(context, width, height, patterns = [], patternColor, patternGradientColor, density = 52) {
  patterns.forEach((patternName) => {
    if (!drawGradientOverlay(context, width, height, patternName, patternColor, patternGradientColor)) {
      drawPatternOverlay(context, width, height, patternName, patternColor, density);
    }
  });
}

async function renderGeneratedFramePreview() {
  if (!elements.framePreview) {
    return;
  }
  const settings = collectFrameSettings();
  state.frameSettings = { ...state.frameSettings, ...settings };
  syncFrameBorderWidthLabel(settings.border_width);
  renderFrameBuilderState();
  const recipeExecution = resolvePreviewFrameRecipe(settings);
  const canvas = document.createElement("canvas");
  const width = 760;
  const height = 960;
  canvas.width = width;
  canvas.height = height;
  canvas.className = "frame-preview-canvas";
  const context = canvas.getContext("2d");
  const backgroundBand = backgroundBandPixels(settings.backgroundBand);
  const borderThickness = settings.borderMode === "none" ? 0 : clampFrameBorderWidth(settings.border_width, 24);
  const baseWidth = 310;
  const baseHeight = 500;
  const outerWidth = baseWidth + (backgroundBand + borderThickness) * 2;
  const outerHeight = baseHeight + (backgroundBand + borderThickness) * 2;
  const previewScale = Math.min((width - 80) / outerWidth, (height - 80) / outerHeight, 1);
  const scaledOuterWidth = outerWidth * previewScale;
  const scaledOuterHeight = outerHeight * previewScale;
  const scaledBackgroundBand = backgroundBand * previewScale;
  const scaledBorderThickness = borderThickness * previewScale;
  const outerX = (width - scaledOuterWidth) / 2;
  const outerY = (height - scaledOuterHeight) / 2;
  const borderX = outerX + scaledBackgroundBand;
  const borderY = outerY + scaledBackgroundBand;
  const borderWidth = scaledOuterWidth - scaledBackgroundBand * 2;
  const borderHeight = scaledOuterHeight - scaledBackgroundBand * 2;
  const imageX = borderX + scaledBorderThickness;
  const imageY = borderY + scaledBorderThickness;
  const imageWidth = borderWidth - scaledBorderThickness * 2;
  const imageHeight = borderHeight - scaledBorderThickness * 2;

  context.clearRect(0, 0, width, height);
  context.fillStyle = "#FFFFFF";
  context.fillRect(0, 0, width, height);

  if (backgroundBand > 0) {
    context.fillStyle = recipeExecution.backgroundColor;
    context.fillRect(outerX, outerY, scaledOuterWidth, scaledOuterHeight);
    context.save();
    context.beginPath();
    context.rect(outerX, outerY, scaledOuterWidth, scaledOuterHeight);
    context.clip();
    drawFramePatternExecution(
      context,
      width,
      height,
      recipeExecution.executedPatterns,
      recipeExecution.patternColor,
      recipeExecution.patternGradientColor,
      settings.patternDensity
    );
    context.clearRect(borderX, borderY, borderWidth, borderHeight);
    context.fillStyle = recipeExecution.backgroundColor;
    context.fillRect(outerX, outerY, scaledOuterWidth, scaledOuterHeight);
    context.beginPath();
    context.rect(outerX, outerY, scaledOuterWidth, scaledOuterHeight);
    context.clip();
    drawFramePatternExecution(
      context,
      width,
      height,
      recipeExecution.executedPatterns,
      recipeExecution.patternColor,
      recipeExecution.patternGradientColor,
      settings.patternDensity
    );
    context.clearRect(borderX, borderY, borderWidth, borderHeight);
    context.restore();
  }

  if (borderThickness > 0) {
    context.fillStyle = recipeExecution.borderColor;
    context.fillRect(borderX, borderY, borderWidth, borderHeight);
  }

  context.fillStyle = "#FFFFFF";
  context.fillRect(imageX, imageY, imageWidth, imageHeight);
  context.strokeStyle = "rgba(15, 23, 42, 0.12)";
  context.lineWidth = 2;
  context.strokeRect(imageX, imageY, imageWidth, imageHeight);
  context.fillStyle = "#CBD5E1";
  context.font = "600 20px Segoe UI";
  context.textAlign = "center";
  context.fillText("Preview Base Image", width / 2, height / 2);

  const iconAsset = state.frameMakerCornerIcons.find((entry) => entry.id === settings.cornerAssetId);
  if (iconAsset?.path) {
    const iconImage = new Image();
    iconImage.src = toFileUrl(iconAsset.path);
    await new Promise((resolve) => {
      iconImage.onload = resolve;
      iconImage.onerror = resolve;
    });
    if (iconImage.complete && iconImage.naturalWidth > 0) {
      const baseUnit = Math.min(imageWidth, imageHeight);
      let iconSize = Math.max(28, baseUnit * ((Number(settings.iconScalePercent) || 34) / 100));
      if (settings.iconPlacement === "all-out" && backgroundBand > 0) {
        iconSize = Math.min(iconSize, Math.max(24, scaledBackgroundBand * 1.35));
      }
      if ((settings.iconPlacement === "half-overlap" || settings.iconPlacement === "all-out") && backgroundBand === 0) {
        settings.iconPlacement = "all-in";
      }
      const imageRight = imageX + imageWidth;
      const imageBottom = imageY + imageHeight;
      const outerRight = outerX + scaledOuterWidth;
      const outerBottom = outerY + scaledOuterHeight;
      let iconX = imageX;
      let iconY = imageY;
      if (settings.iconPlacement === "half-overlap") {
        if (settings.iconCorner.includes("right")) {
          iconX = imageRight - iconSize / 2;
        } else {
          iconX = imageX - iconSize / 2;
        }
        if (settings.iconCorner.includes("bottom")) {
          iconY = imageBottom - iconSize / 2;
        } else {
          iconY = imageY - iconSize / 2;
        }
      } else if (settings.iconPlacement === "all-out") {
        if (settings.iconCorner.includes("right")) {
          iconX = outerRight - iconSize;
        } else {
          iconX = outerX;
        }
        if (settings.iconCorner.includes("bottom")) {
          iconY = outerBottom - iconSize;
        } else {
          iconY = outerY;
        }
      } else {
        if (settings.iconCorner.includes("right")) {
          iconX = imageRight - iconSize;
        } else {
          iconX = imageX;
        }
        if (settings.iconCorner.includes("bottom")) {
          iconY = imageBottom - iconSize;
        } else {
          iconY = imageY;
        }
      }
      context.save();
      context.globalAlpha = Math.max(0, Math.min(1, (Number(settings.iconOpacityPercent) || 100) / 100));
      context.drawImage(iconImage, iconX, iconY, iconSize, iconSize);
      context.restore();
    }
  }

  elements.framePreview.innerHTML = "";
  elements.framePreview.appendChild(canvas);
}

async function onFramePatternChange(nextPatternName = "") {
  const patternName = FRAME_PATTERN_ALIASES[nextPatternName] || nextPatternName || elements.framePattern.value;
  const selection = resolveFramePatternSelection(state.frameSettings);
  if (!patternName) {
    syncVisibleFramePatternControls(state.frameSettings);
    return;
  }
  const isSelected = selection.selectedPatternNames.includes(patternName);
  const selectedPatternNames = isSelected
    ? (selection.selectedPatternNames.length > 1
        ? selection.selectedPatternNames.filter((name) => name !== patternName)
        : selection.selectedPatternNames)
    : [...selection.selectedPatternNames, patternName];
  state.frameSettings.selectedPatternNames = normalizeSelectedFramePatternNames(
    selectedPatternNames,
    selection.patterns,
    selection.primaryPattern
  );
  state.frameSettings.pattern_mode = state.frameSettings.selectedPatternNames[0];
  syncVisibleFramePatternControls(state.frameSettings);
  renderFrameBuilderState();
  schedulePersistFrameSettings();
  setFramePreviewPendingStatus("Pattern selection updated. Click Generate Preview to refresh the preview.");
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.setSelectedPattern !== "function") {
      throw new Error("Frame Maker pattern selection is not available in this build.");
    }
    await frameMaker.setSelectedPattern(state.frameSettings.pattern_mode);
  } catch (error) {
    console.error(error);
    elements.frameStatus.textContent = error.message || "Unable to update pattern selection.";
  }
}

async function onFrameBuilderModeChange() {
  const builderMode = elements.frameBuilderMode.value === "advanced" ? "advanced" : "basic";
  state.frameSettings.builderMode = builderMode;
  renderFrameBuilderState();
  schedulePersistFrameSettings();
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.setBuilderMode !== "function") {
      throw new Error("Frame Maker builder mode is not available in this build.");
    }
    await frameMaker.setBuilderMode(builderMode);
    elements.frameStatus.textContent = builderMode === "advanced"
      ? "Advanced Frame Maker tools enabled."
      : "Basic Frame Maker tools enabled.";
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not change Frame Maker mode.";
  }
}

async function onResetFrameSettings() {
  state.frameSettings = defaultFrameSettings();
  syncFrameControls();
  schedulePersistFrameSettings();
  elements.frameStatus.textContent = "Frame recipe reset to the first-load defaults.";
}

async function onRandomizeFrame() {
  const patterns = getFramePatternLibrary();
  const randomCorners = ["", ...state.frameMakerCornerIcons.map((entry) => entry.id)];
  const pick = (items) => items[Math.floor(Math.random() * items.length)] || "";
  const shuffledPatternNames = patterns
    .map((pattern) => pattern.name)
    .sort(() => Math.random() - 0.5);
  const selectedPatternNames = shuffledPatternNames.slice(0, Math.max(1, Math.min(3, Math.floor(Math.random() * 3) + 1)));
  const primaryPattern = selectedPatternNames[0] || defaultFrameSettings().pattern_mode;
  const linkedColors = FRAME_RECIPE_SLOT_NUMBERS.map(() => randomHexColor());
  const borderWidth = Math.floor(Math.random() * 16) + 10;
  const backgroundMultiplier = pick(FRAME_BACKGROUND_BAND_MULTIPLIERS);
  state.frameSettings = {
    ...defaultFrameSettings(),
    selectedPatternNames,
    pattern_mode: primaryPattern,
    backgroundBand: borderWidth * backgroundMultiplier,
    borderMode: Math.random() < 0.2 ? "none" : "custom",
    border_width: borderWidth,
    borderColors: linkedColors.slice(),
    backgroundColors: linkedColors.slice(),
    patternColors: linkedColors.slice(),
    patternDensity: Math.floor(Math.random() * 91) + 10,
    backgroundAssetId: "",
    frameAssetId: "",
    cornerAssetId: pick(randomCorners),
    iconCorner: pick(["top-left", "top-right", "bottom-left", "bottom-right"]),
    iconPlacement: pick(["all-in", "half-overlap", "all-out"]),
    iconScalePercent: Math.floor(Math.random() * 91) + 10,
    iconOpacityPercent: Math.floor(Math.random() * 101),
    profileId: ""
  };
  syncFrameControls();
  schedulePersistFrameSettings();
  elements.frameStatus.textContent = "Random frame recipe generated from the available options.";
}

async function onFramePaletteChange() {
  const paletteName = elements.framePalette.value;
  state.frameSettings.paletteName = paletteName;
  state.frameSettings.palette_name = paletteName;
  renderGeneratedFramePreview();
  schedulePersistFrameSettings();
  if (!paletteName) {
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.setSelectedPalette !== "function") {
      throw new Error("Frame Maker palette selection is not available in this build.");
    }
    await frameMaker.setSelectedPalette(paletteName);
  } catch (error) {
    console.error(error);
    elements.frameStatus.textContent = error.message || "Unable to select palette.";
  }
}

async function onAddFramePalette() {
  const name = elements.framePaletteName.value.trim();
  const colors = (elements.framePaletteColors.value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!name || !colors.length) {
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.addPalette !== "function" || typeof frameMaker.getPalettes !== "function") {
      throw new Error("Frame Maker palette editing is not available in this build.");
    }
    await frameMaker.addPalette(name, colors);
    state.frameMakerPalettes = await frameMaker.getPalettes();
    state.frameSettings.paletteName = name;
    elements.framePaletteName.value = "";
    elements.framePaletteColors.value = "";
    renderFramePaletteOptions();
    elements.framePalette.value = name;
  } catch (error) {
    console.error(error);
    elements.frameStatus.textContent = error.message || "Could not save palette.";
  }
}

async function onLockFramePalette() {
  const paletteName = elements.framePalette.value;
  if (!paletteName) {
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.lockPalette !== "function" || typeof frameMaker.getPalettes !== "function") {
      throw new Error("Frame Maker palette pinning is not available in this build.");
    }
    await frameMaker.lockPalette(paletteName);
    state.frameMakerPalettes = await frameMaker.getPalettes();
    renderFramePaletteOptions();
    elements.framePalette.value = paletteName;
    elements.frameStatus.textContent = `Pinned palette ${paletteName}.`;
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not pin palette.";
  }
}

async function onLockFramePattern() {
  const patternName = elements.framePattern.value;
  if (!patternName) {
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.lockPattern !== "function" || typeof frameMaker.getPatterns !== "function") {
      throw new Error("Frame Maker pattern pinning is not available in this build.");
    }
    await frameMaker.lockPattern(patternName);
    state.frameMakerPatterns = await frameMaker.getPatterns();
    renderFramePatternOptions();
    elements.framePattern.value = patternName;
    elements.frameStatus.textContent = `Pinned pattern ${patternName}.`;
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not pin pattern.";
  }
}

async function onImportFrameGraphics(type) {
  try {
    elements.frameStatus.textContent = `Importing ${type === "corner" ? "corner icon" : type} graphic...`;
    const frameMaker = getFrameMakerBridge();
    let importedAssets = [];
    if (typeof frameMaker.importGraphics === "function") {
      const result = await frameMaker.importGraphics(type);
      if (result?.canceled) {
        elements.frameStatus.textContent = "Import cancelled.";
        return;
      }
      importedAssets = Array.isArray(result.assets) ? result.assets : [];
    } else if (typeof window.schedulerApi?.pickMedia === "function") {
      const result = await window.schedulerApi.pickMedia({});
      if (result?.canceled) {
        elements.frameStatus.textContent = "Import cancelled.";
        return;
      }
      importedAssets = buildSessionFrameAssets(type, result);
    } else {
      throw new Error(`Frame Maker graphic importing is not available in this build. ${describeFrameMakerBridge()}`);
    }
    if (type === "background") {
      state.frameMakerBackgrounds = [...state.frameMakerBackgrounds, ...importedAssets];
      state.frameSettings.backgroundAssetId = importedAssets[0]?.id || state.frameSettings.backgroundAssetId || "";
    } else if (type === "frame") {
      state.frameMakerFrames = [...state.frameMakerFrames, ...importedAssets];
      state.frameSettings.frameAssetId = importedAssets[0]?.id || state.frameSettings.frameAssetId || "";
    } else {
      state.frameMakerCornerIcons = [...state.frameMakerCornerIcons, ...importedAssets];
      state.frameSettings.cornerAssetId = importedAssets[0]?.id || state.frameSettings.cornerAssetId || "";
    }
    renderFrameGraphicOptions(type);
    elements.frameStatus.textContent = `${importedAssets.length} ${type === "corner" ? "corner icon" : type} asset${importedAssets.length === 1 ? "" : "s"} imported${typeof frameMaker.importGraphics === "function" ? "." : " for this session."}`;
    renderGeneratedFramePreview();
    schedulePersistFrameSettings();
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not import graphic.";
  }
}

async function onFrameGraphicChange(type) {
  const select = type === "background"
    ? elements.frameBackgroundAsset
    : type === "frame"
      ? elements.frameFrameAsset
      : elements.frameCornerAsset;
  const selectedId = select?.value || "";
  const selectedKey = type === "background"
    ? "backgroundAssetId"
    : type === "frame"
      ? "frameAssetId"
      : "cornerAssetId";
  state.frameSettings[selectedKey] = selectedId;
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.setSelectedGraphic !== "function") {
      throw new Error("Frame Maker graphic selection is not available in this build.");
    }
    await frameMaker.setSelectedGraphic(type, selectedId);
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not update selected graphic.";
  }
  renderGeneratedFramePreview();
  schedulePersistFrameSettings();
}

async function onSaveFrameProfile() {
  const name = elements.frameProfileName.value.trim();
  if (!name) {
    elements.frameStatus.textContent = "Choose a profile name first.";
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.saveProfile !== "function" || typeof frameMaker.getProfiles !== "function") {
      throw new Error(`Frame Maker profiles are not available in this runtime. Restart Omelette and try again. ${describeFrameMakerBridge()}`);
    }
    const profile = await frameMaker.saveProfile(name, collectFrameSettings());
    state.frameMakerProfiles = await frameMaker.getProfiles();
    state.frameSettings.profileId = profile?.id || "";
    elements.frameProfileName.value = "";
    renderFrameProfileOptions();
    elements.frameProfile.value = state.frameSettings.profileId;
    elements.frameStatus.textContent = `Saved recipe ${name}.`;
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not save recipe.";
  }
}

async function onFrameProfileChange() {
  const profileId = elements.frameProfile.value;
  state.frameSettings.profileId = profileId;
  if (!profileId) {
    syncFrameControls();
    schedulePersistFrameSettings();
    return;
  }
  const profile = state.frameMakerProfiles.find((entry) => entry.id === profileId);
  if (!profile) {
    return;
  }
  state.frameSettings = {
    ...defaultFrameSettings(),
    ...profile.settings,
    profileId: profile.id
  };
  syncFrameControls();
  schedulePersistFrameSettings();
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.setSelectedProfile !== "function") {
      throw new Error("Frame Maker profile selection is not available in this build.");
    }
    await frameMaker.setSelectedProfile(profileId);
    elements.frameStatus.textContent = `Loaded recipe ${profile.name}.`;
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not load recipe.";
  }
}

async function onSavedFrameProfileSelect(target) {
  const isEditor = target === "editor";
  const select = isEditor ? elements.postEditorFrameProfile : elements.queueFrameProfile;
  const profileId = select?.value || "";
  const nextSettings = settingsFromFrameProfile(
    profileId,
    isEditor ? state.editorFrameSettings : state.frameSettings
  );
  if (isEditor) {
    state.editorFrameSettings = nextSettings;
    state.editorFrameOutputPath = "";
    state.editorFramePreviewPath = "";
    state.editorMediaPath = state.editorFrameSourcePath || state.editorMediaPath;
    renderEditorMediaPreview();
  } else {
    state.frameSettings = nextSettings;
    state.frameOutputPath = "";
    state.framePreviewPath = "";
    state.draftMediaPath = state.frameSourcePath || state.draftMediaPath;
    renderMediaPreview();
  }
  schedulePersistFrameSettings();
}

async function applyFrameRecipeToTarget(target) {
  const isEditor = target === "editor";
  const sourcePath = isEditor ? state.editorFrameSourcePath : state.frameSourcePath;
  if (!sourcePath || !isImagePath(sourcePath)) {
    return null;
  }
  const settings = isEditor ? state.editorFrameSettings : state.frameSettings;
  const result = await window.schedulerApi.processFrame({
    inputPath: sourcePath,
    settings
  });
  if (isEditor) {
    state.editorFramePreviewPath = result.outputPath;
    state.editorFrameOutputPath = result.outputPath;
    state.editorMediaPath = result.outputPath;
  } else {
    state.framePreviewPath = result.outputPath;
    state.frameOutputPath = result.outputPath;
  }
  return result;
}

async function onLockFrameProfile() {
  const profileId = elements.frameProfile.value;
  if (!profileId) {
    elements.frameStatus.textContent = "Select a saved profile first.";
    return;
  }
  try {
    const frameMaker = getFrameMakerBridge();
    if (typeof frameMaker.lockProfile !== "function" || typeof frameMaker.getProfiles !== "function") {
      throw new Error("Frame Maker profile pinning is not available in this build.");
    }
    await frameMaker.lockProfile(profileId);
    state.frameMakerProfiles = await frameMaker.getProfiles();
    renderFrameProfileOptions();
    elements.frameProfile.value = profileId;
    const profile = state.frameMakerProfiles.find((entry) => entry.id === profileId);
    elements.frameStatus.textContent = `Pinned profile ${profile?.name || "selection"}.`;
  } catch (error) {
    elements.frameStatus.textContent = error.message || "Could not pin recipe.";
  }
}

async function onPreviewFrame() {
  const sourcePath = state.activeMediaTarget === "editor" ? state.editorFrameSourcePath : state.frameSourcePath;
  const recipeShuffleSeed = createFrameRecipeShuffleSeed();
  if (!sourcePath) {
    state.frameSettings = {
      ...collectFrameSettings(),
      recipeShuffleSeed
    };
    renderGeneratedFramePreview();
    elements.frameStatus.textContent = "Recipe preview generated with a fresh color shuffle.";
    return;
  }
  state.frameSettings = {
    ...collectFrameSettings(),
    recipeShuffleSeed
  };
  schedulePersistFrameSettings();
  elements.frameStatus.textContent = "Rendering recipe preview...";
  const result = await window.schedulerApi.previewFrame({
    inputPath: sourcePath,
    settings: state.frameSettings
  });
  if (state.activeMediaTarget === "editor") {
    state.editorFramePreviewPath = result.outputPath;
    state.editorFrameSettings = { ...state.frameSettings };
    renderImageInto(elements.framePreview, result.outputPath, "Framed preview");
    renderEditorMediaPreview();
  } else {
    state.framePreviewPath = result.outputPath;
    renderImageInto(elements.framePreview, result.outputPath, "Framed preview");
    renderMediaPreview();
  }
  elements.frameStatus.textContent = `Recipe preview ready (${result.usedPattern}).`;
}

async function onProcessFrame() {
  const sourcePath = state.activeMediaTarget === "editor" ? state.editorFrameSourcePath : state.frameSourcePath;
  if (!sourcePath) {
    return;
  }
  state.frameSettings = collectFrameSettings();
  schedulePersistFrameSettings();
  elements.frameStatus.textContent = "Applying frame recipe...";
  const result = await applyFrameRecipeToTarget(state.activeMediaTarget);
  if (state.activeMediaTarget === "editor") {
    state.editorFrameSettings = { ...state.frameSettings };
    renderImageInto(elements.framePreview, result.outputPath, "Framed preview");
    renderEditorMediaPreview();
  } else {
    renderImageInto(elements.framePreview, result.outputPath, "Framed preview");
    renderMediaPreview();
  }
  elements.frameStatus.textContent = "Frame recipe applied to this item.";
  closeFrameModal();
}

async function editQueueItem(queueItemId) {
  openPostEditor(queueItemId);
}

async function onPostEditorSubmit(event) {
  event.preventDefault();
  const item = state.data.queueItems.find((entry) => entry.id === state.editingPostId);
  if (!item) {
    return;
  }
  if (elements.postEditorUseFrame.checked && isImagePath(state.editorFrameSourcePath || state.editorMediaPath)) {
    await applyFrameRecipeToTarget("editor");
  }
  const normalizedMedia = normalizeQueueItemMedia({
    type: elements.postEditorType.value,
    useFrame: elements.postEditorUseFrame.checked,
    mediaPath: state.editorFrameSourcePath || state.editorMediaPath,
    finalMediaPath: state.editorFrameOutputPath || state.editorMediaPath,
    frameSettings: state.editorFrameSettings || defaultFrameSettings()
  });
  item.type = normalizedMedia.type;
  item.text = elements.postEditorText.value.trim();
  item.useFrame = normalizedMedia.useFrame;
  item.firstComment = elements.postEditorFirstComment.value.trim();
  item.mediaPath = normalizedMedia.mediaPath;
  item.finalMediaPath = normalizedMedia.finalMediaPath;
  item.frameSettings = normalizedMedia.frameSettings;
  item.firstCommentStatus = item.firstComment ? "pending" : "none";
  item.firstCommentRetryCount = 0;
  item.nextFirstCommentRetryAt = "";
  item.lastFirstCommentAttemptAt = "";
  item.firstCommentLastTargets = [];
  item.firstCommentLastError = "";
  item.errorMessage = "";
  if (elements.postEditorPosition.value === "top") {
    await moveQueueItemToPosition(item.id, "top");
  } else if (elements.postEditorPosition.value === "bottom") {
    await moveQueueItemToPosition(item.id, "bottom");
  }
  await persist();
  closePostEditor();
  render();
}

async function onDeleteEditedPost() {
  if (!state.editingPostId) {
    return;
  }
  const id = state.editingPostId;
  closePostEditor();
  await deleteQueueItem(id);
}

async function onPublishEditedPostNow() {
  if (!state.editingPostId) {
    return;
  }
  await publishQueueItemNow(state.editingPostId);
}

async function deleteQueueItem(queueItemId) {
  const scheduleSlotIds = state.data.scheduleSlots
    .filter((slot) => slot.assignedQueueItemId === queueItemId)
    .map((slot) => slot.id);
  markRendererDeletions({ queueItemIds: [queueItemId], scheduleSlotIds });
  state.data.queueItems = state.data.queueItems.filter((item) => item.id !== queueItemId);
  state.data.scheduleSlots = state.data.scheduleSlots.filter((slot) => slot.assignedQueueItemId !== queueItemId);
  if (state.editingQueueItemId === queueItemId) {
    resetQueueForm();
  }
  await persist();
  render();
}

async function deleteSlot(slotId) {
  markRendererDeletions({ scheduleSlotIds: [slotId] });
  state.data.scheduleSlots = state.data.scheduleSlots.filter((slot) => slot.id !== slotId);
  if (state.selectedSlotId === slotId) {
    state.selectedSlotId = "";
  }
  await persist();
  render();
}

async function moveQueueItem(dragId, targetId) {
  if (!dragId || !targetId || dragId === targetId) {
    return;
  }
  const ordered = queuedItemsSorted();
  const dragIndex = ordered.findIndex((item) => item.id === dragId);
  const targetIndex = ordered.findIndex((item) => item.id === targetId);
  if (dragIndex < 0 || targetIndex < 0) {
    return;
  }
  const reordered = [...ordered];
  const [moved] = reordered.splice(dragIndex, 1);
  reordered.splice(targetIndex, 0, moved);
  reordered.forEach((item, index) => {
    const match = state.data.queueItems.find((entry) => entry.id === item.id);
    match.order = index + 1;
  });
  await persist();
  renderQueueList();
}

async function moveQueueItemToPosition(queueItemId, position) {
  const queued = queuedItemsSorted().filter((item) => item.id !== queueItemId);
  const current = state.data.queueItems.find((item) => item.id === queueItemId);
  if (!current) {
    return;
  }
  const reordered = position === "top" ? [current, ...queued] : [...queued, current];
  reordered.forEach((item, index) => {
    const match = state.data.queueItems.find((entry) => entry.id === item.id);
    match.order = index + 1;
  });
}

async function moveSlot(slotId, dateKey, hourOverride) {
  const slot = state.data.scheduleSlots.find((entry) => entry.id === slotId);
  if (!slot) {
    return;
  }
  const current = new Date(slot.scheduledAt);
  const [year, month, day] = dateKey.split("-").map(Number);
  current.setFullYear(year, month - 1, day);
  if (Number.isInteger(hourOverride)) {
    current.setHours(hourOverride, current.getMinutes(), 0, 0);
  }
  slot.scheduledAt = current.toISOString();
  slot.status = "scheduled";
  slot.errorMessage = "";
  slot.facebookScheduledObjectId = "";
  slot.facebookScheduledPostId = "";
  slot.facebookScheduledAt = "";
  slot.facebookScheduledPublishTime = "";
  slot.livePostResolvedAt = "";
  assignSlotPublishTime(slot);
  await persist();
  state.selectedDate = dateKey;
  render();
}

function render() {
  applyTheme();
  document.body.classList.toggle("onboarding-required", Boolean(state.onboardingRequired));
  renderSettings();
  renderArchivePanel();
  renderPageStatusBanner();
  renderSchedulerHealth();
  renderScreenState();
  renderCategories();
  renderFormOptions();
  renderQueueFormHeader();
  renderQueueList();
  renderScheduler();
  renderMetrics();
  renderMediaPreview();
  renderEditorMediaPreview();
  flushPendingScheduleAutoRefresh();
}

function renderScreenState() {
  const showingMetrics = state.activeScreen === "metrics";
  elements.scheduleScreenButton?.classList.toggle("is-active", !showingMetrics);
  elements.metricsScreenButton?.classList.toggle("is-active", showingMetrics);
  document.querySelector(".sidebar")?.classList.toggle("hidden", showingMetrics);
  document.querySelector(".workspace")?.classList.toggle("hidden", showingMetrics);
  elements.metricsScreen?.classList.toggle("hidden", !showingMetrics);
}

function renderSchedulerHealth() {
  if (!elements.schedulerStatusMessage) {
    return;
  }
  const retrying = state.data.scheduleSlots.filter((slot) => slot.status === "retrying").length;
  const failed = state.data.scheduleSlots.filter((slot) => slot.status === "failed").length;
  const waiting = state.data.scheduleSlots.filter((slot) => slot.status === "awaiting-content").length;
  const facebookScheduled = state.data.scheduleSlots.filter((slot) => slot.status === "facebook-scheduled").length;

  if (failed > 0) {
    elements.schedulerStatusMessage.textContent = `${failed} slot${failed === 1 ? "" : "s"} need manual attention. Check failed items in the queue or calendar.`;
    return;
  }
  if (retrying > 0) {
    elements.schedulerStatusMessage.textContent = `${retrying} slot${retrying === 1 ? "" : "s"} retrying automatically.`;
    return;
  }
  if (waiting > 0) {
    elements.schedulerStatusMessage.textContent = `${waiting} slot${waiting === 1 ? "" : "s"} waiting for queued content.`;
    return;
  }
  if (facebookScheduled > 0) {
    elements.schedulerStatusMessage.textContent = `${facebookScheduled} slot${facebookScheduled === 1 ? "" : "s"} scheduled inside Facebook. Omelette will add promo comments after they go live.`;
    return;
  }
  elements.schedulerStatusMessage.textContent = "Scheduler health looks clear.";
}

function renderMetrics() {
  if (state.activeScreen !== "metrics") {
    return;
  }

  if (state.metrics.loading) {
    elements.metricsStatus.textContent = "Loading metrics...";
  } else if (state.metrics.error) {
    elements.metricsStatus.textContent = state.metrics.error;
  } else if (state.metrics.summary) {
    elements.metricsStatus.textContent = `Showing ${state.metrics.rangeDays} days for ${state.metrics.summary.pageName}.`;
  } else {
    elements.metricsStatus.textContent = "Select a Page and refresh metrics.";
  }

  renderMetricsSummary();
  renderMetricsDailyTable();
  renderMetricsPostsTable();
}

function renderMetricsSummary() {
  elements.metricsSummaryGrid.innerHTML = "";
  const summary = state.metrics.summary;
  if (!summary) {
    return;
  }

  const cards = [
    {
      label: "Followers",
      value: summary.followersCount ?? summary.fanCount,
      sublabel: "Current Page followers"
    },
    {
      label: `Impressions (${state.metrics.rangeDays}d)`,
      value: summary.totals?.page_impressions,
      sublabel: `Today: ${formatMetricValue(summary.latest?.page_impressions)}`
    },
    {
      label: `Reach (${state.metrics.rangeDays}d)`,
      value: summary.totals?.page_impressions_unique,
      sublabel: `Today: ${formatMetricValue(summary.latest?.page_impressions_unique)}`
    },
    {
      label: `Engagement (${state.metrics.rangeDays}d)`,
      value: summary.totals?.page_post_engagements,
      sublabel: `Today: ${formatMetricValue(summary.latest?.page_post_engagements)}`
    }
  ];

  cards.forEach((card) => {
    const node = document.createElement("article");
    node.className = "metric-card";
    node.innerHTML = `
      <span class="muted">${escapeHtml(card.label)}</span>
      <strong>${escapeHtml(formatMetricValue(card.value))}</strong>
      ${card.sublabel ? `<span class="muted">${escapeHtml(card.sublabel)}</span>` : ""}
    `;
    elements.metricsSummaryGrid.appendChild(node);
  });
}

function renderMetricsDailyTable() {
  const rows = [...(state.metrics.daily || [])].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  if (rows.length === 0) {
    elements.metricsDailyTable.innerHTML = `<div class="card"><div class="muted">No daily metrics loaded yet.</div></div>`;
    return;
  }

  elements.metricsDailyTable.innerHTML = `
    <table class="metrics-table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Impressions</th>
          <th>Reach</th>
          <th>Engagement</th>
        </tr>
      </thead>
      <tbody>
        ${rows.map((row) => `
          <tr>
            <td>${escapeHtml(formatMetricsDate(row.date))}</td>
            <td>${escapeHtml(formatMetricValue(row.page_impressions))}</td>
            <td>${escapeHtml(formatMetricValue(row.page_impressions_unique))}</td>
            <td>${escapeHtml(formatMetricValue(row.page_post_engagements))}</td>
          </tr>
        `).join("")}
      </tbody>
    </table>
  `;
}

function renderMetricsPostsTable() {
  const posts = state.metrics.posts || [];
  if (posts.length === 0) {
    elements.metricsPostsTable.innerHTML = `<div class="card"><div class="muted">No recent post metrics loaded yet.</div></div>`;
    return;
  }

  elements.metricsPostsTable.innerHTML = `
    <table class="metrics-table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Post</th>
          <th>Reactions</th>
          <th>Comments</th>
          <th>Shares</th>
          <th>Impressions</th>
          <th>Reach</th>
          <th>Engaged</th>
        </tr>
      </thead>
      <tbody>
        ${posts.map((post) => {
          const permalinkUrl = safeExternalUrl(post.permalinkUrl);
          return `
          <tr>
            <td>${escapeHtml(formatMetricsDate(post.createdTime))}</td>
            <td class="post-preview-cell">
              <div class="post-preview-title">${escapeHtml(post.messagePreview || "Untitled post")}</div>
              ${permalinkUrl ? `<div><a href="${escapeHtml(permalinkUrl)}" target="_blank" rel="noreferrer">Open post</a></div>` : ""}
            </td>
            <td>${escapeHtml(formatMetricValue(post.reactions))}</td>
            <td>${escapeHtml(formatMetricValue(post.comments))}</td>
            <td>${escapeHtml(formatMetricValue(post.shares))}</td>
            <td>${escapeHtml(formatMetricValue(post.insights?.post_impressions))}</td>
            <td>${escapeHtml(formatMetricValue(post.insights?.post_impressions_unique))}</td>
            <td>${escapeHtml(formatMetricValue(post.insights?.post_engaged_users))}</td>
          </tr>
        `;
        }).join("")}
      </tbody>
    </table>
  `;
}

function renderSettings() {
  if (elements.settingsToken) {
    elements.settingsToken.value = "";
  }
  if (elements.settingsAppId) {
    elements.settingsAppId.value = state.data.settings.appId || "";
  }
  if (elements.settingsAppSecret) {
    elements.settingsAppSecret.value = elements.settingsAppSecret.value || "";
  }
  if (elements.settingsRedirectUri) {
    elements.settingsRedirectUri.value = state.data.settings.redirectUri || "";
  }
  renderArchiveSettingsState();
  settingsController.renderOnboardingWizard();
  setSelectOptions(elements.metricsPageSelect, state.data.settings.pages, state.metrics.selectedPageId || state.data.settings.defaultPageId, "Add a Page first");
  state.metrics.selectedPageId = elements.metricsPageSelect.value || "";
  elements.metricsRangeSelect.value = String(state.metrics.rangeDays || 28);
  renderCommentFields();
}

function renderArchivePanel() {
  archiveUi.renderPanel();
}

async function loadCommentFields() {
  try {
    const fields = await window.schedulerApi.commentGenerator.getFields();
    state.commentFields = Array.isArray(fields) ? fields : [];
  } catch {
    state.commentFields = [];
  }
  renderCommentFields();
}

function renderCommentFields() {
  if (!elements.commentGeneratorList) {
    return;
  }
  if (!state.commentFields.length) {
    elements.commentGeneratorList.innerHTML = `<div class="card"><div class="muted">No buckets yet. Add Bucket to start building your comment generator.</div></div>`;
    return;
  }
  elements.commentGeneratorList.innerHTML = state.commentFields.map(renderCommentBucketCard).join("");
}

function renderCommentBucketCard(field) {
  const includeProbability = Math.max(0, Math.min(100, Number(field?.includeProbability) || 0));
  const entries = Array.isArray(field?.entries) ? field.entries : [];
  return `
    <article class="comment-bucket-card" data-comment-bucket-id="${Number(field.id) || 0}">
      <div class="comment-bucket-grid">
        <label class="comment-bucket-name-field">
          <input type="text" value="${escapeHtml(field.name || "")}" data-comment-bucket-name="${Number(field.id) || 0}" />
        </label>
        <div class="comment-bucket-controls">
          <button class="button button-secondary ${field.alwaysInclude ? "is-enabled" : "is-danger"}" type="button" data-comment-action="toggle-always" data-bucket-id="${Number(field.id) || 0}">
            Always On
          </button>
          <input class="comment-probability-input" type="number" min="0" max="100" step="1" value="${includeProbability}" data-comment-bucket-probability="${Number(field.id) || 0}" />
          <span class="muted">% of time added to comment</span>
          <button class="button button-secondary" type="button" data-comment-action="remove-bucket" data-bucket-id="${Number(field.id) || 0}">Delete Bucket</button>
        </div>
      </div>
      <div class="comment-entry-list">
        ${entries.length ? entries.map((entry) => renderCommentEntryCard(field.id, entry)).join("") : `<div class="muted">No entries yet. Add one below.</div>`}
      </div>
      <div class="row compact-row">
        <button class="button button-secondary" type="button" data-comment-action="add-entry" data-bucket-id="${Number(field.id) || 0}">Add Entry</button>
      </div>
    </article>
  `;
}

function renderCommentEntryCard(bucketId, entry) {
  return `
    <article class="comment-entry-card" data-comment-entry-id="${Number(entry.id) || 0}">
      <div class="row compact-row">
        <strong>${escapeHtml(entry.label || "Entry")}</strong>
        <button class="button button-secondary" type="button" data-comment-action="remove-entry" data-bucket-id="${Number(bucketId) || 0}" data-entry-id="${Number(entry.id) || 0}">Remove Entry</button>
      </div>
      <textarea rows="4" placeholder="Your text here" data-comment-entry-text="${Number(bucketId) || 0}:${Number(entry.id) || 0}">${escapeHtml(entry.text || "")}</textarea>
    </article>
  `;
}

function setCommentGeneratorStatus(message) {
  if (elements.commentGeneratorStatus) {
    elements.commentGeneratorStatus.textContent = String(message || "").trim() || "Buckets save automatically as you edit them.";
  }
}

async function onAddCommentBucket() {
  try {
    const created = await window.schedulerApi.commentGenerator.addField("", []);
    await loadCommentFields();
    setCommentGeneratorStatus("Bucket added.");
    requestAnimationFrame(() => {
      const input = elements.commentGeneratorList?.querySelector(`[data-comment-bucket-name="${Number(created?.id) || 0}"]`);
      input?.focus();
      input?.select();
    });
  } catch (error) {
    console.error(error);
    setCommentGeneratorStatus(error?.message || "Unable to add comment bucket.");
  }
}

function parseCommentEntryKey(value) {
  const [bucketIdRaw, entryIdRaw] = String(value || "").split(":");
  return {
    bucketId: Number(bucketIdRaw),
    entryId: Number(entryIdRaw)
  };
}

async function onCommentGeneratorListClick(event) {
  if (!(event.target instanceof Element)) {
    return;
  }
  const button = event.target.closest("[data-comment-action]");
  if (!button) {
    return;
  }
  const action = button.dataset.commentAction;
  const bucketId = Number(button.dataset.bucketId);
  const entryId = Number(button.dataset.entryId);
  try {
    if (action === "toggle-always" && bucketId) {
      const bucket = state.commentFields.find((entry) => Number(entry.id) === bucketId);
      const nextAlwaysInclude = !bucket?.alwaysInclude;
      await window.schedulerApi.commentGenerator.updateField(bucketId, {
        alwaysInclude: nextAlwaysInclude,
        includeProbability: nextAlwaysInclude ? 100 : 100
      });
      await loadCommentFields();
      setCommentGeneratorStatus(nextAlwaysInclude ? "Bucket set to always on." : "Bucket no longer forced on.");
      return;
    }
    if (action === "add-entry" && bucketId) {
      const created = await window.schedulerApi.commentGenerator.addEntry(bucketId, {});
      await loadCommentFields();
      setCommentGeneratorStatus("Entry added.");
      requestAnimationFrame(() => {
        const input = elements.commentGeneratorList?.querySelector(`[data-comment-entry-label="${bucketId}:${Number(created?.id) || 0}"]`);
        input?.focus();
        input?.select();
      });
      return;
    }
    if (action === "remove-bucket" && bucketId) {
      await window.schedulerApi.commentGenerator.removeField(bucketId);
      await loadCommentFields();
      setCommentGeneratorStatus("Bucket removed.");
      return;
    }
    if (action === "remove-entry" && bucketId && entryId) {
      await window.schedulerApi.commentGenerator.removeEntry(bucketId, entryId);
      await loadCommentFields();
      setCommentGeneratorStatus("Entry removed.");
    }
  } catch (error) {
    console.error(error);
    setCommentGeneratorStatus(error?.message || "Comment Generator change failed.");
  }
}

async function onCommentGeneratorListChange(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }
  try {
    if (target.matches("[data-comment-bucket-name]")) {
      const bucketId = Number(target.dataset.commentBucketName);
      await window.schedulerApi.commentGenerator.updateField(bucketId, { name: target.value });
      await loadCommentFields();
      setCommentGeneratorStatus("Bucket name saved.");
      return;
    }
    if (target.matches("[data-comment-bucket-probability]")) {
      const bucketId = Number(target.dataset.commentBucketProbability);
      const includeProbability = Math.max(0, Math.min(100, Number(target.value) || 0));
      await window.schedulerApi.commentGenerator.updateField(bucketId, { includeProbability });
      await loadCommentFields();
      setCommentGeneratorStatus(`Bucket include chance set to ${includeProbability}%.`);
      return;
    }
    if (target.matches("[data-comment-entry-text]")) {
      const { bucketId, entryId } = parseCommentEntryKey(target.dataset.commentEntryText);
      await window.schedulerApi.commentGenerator.updateEntry(bucketId, entryId, { text: target.value });
      await loadCommentFields();
      setCommentGeneratorStatus("Entry text saved.");
    }
  } catch (error) {
    console.error(error);
    setCommentGeneratorStatus(error?.message || "Comment Generator change failed.");
  }
}

function applyTheme(themeOverride) {
  const theme = resolveTheme(themeOverride);
  const isDark = theme === "dark";
  document.body.classList.toggle("theme-dark", isDark);
  document.documentElement.classList.toggle("theme-dark", isDark);
  document.body.dataset.theme = theme;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  if (elements.themeToggleButton) {
    const nextLabel = isDark ? "Switch to light mode" : "Switch to dark mode";
    elements.themeToggleButton.textContent = isDark ? "\u2600" : "\u263E";
    elements.themeToggleButton.setAttribute("aria-label", nextLabel);
    elements.themeToggleButton.setAttribute("title", nextLabel);
  }
  state.data.settings.theme = theme;
  writeStoredTheme(theme);
}

function renderPageStatusBanner() {
  if (!elements.pageStatusBanner) {
    return;
  }
  elements.pageStatusBanner.innerHTML = "";
  const pages = state.data.settings.pages || [];
  if (!pages.length) {
    elements.pageStatusBanner.innerHTML = `<span class="page-status-empty muted">No active Pages</span>`;
    return;
  }
  pages.forEach((page, index) => {
    const status = state.pageStatuses.get(page.id);
    const isLocalOnly = (status?.message || "").includes("Local-only mode");
    const statusTone = status?.ok
      ? (isLocalOnly ? "is-neutral" : "is-green")
      : status
        ? "is-red"
        : "is-neutral";
    const badge = document.createElement("span");
    badge.className = "page-status-pill";
    badge.innerHTML = `
      <span class="status-dot ${statusTone}"></span>
      <span class="page-status-pill-text">${escapeHtml(page.name || `Page ${index + 1}`)}</span>
    `;
    const detail = status?.message || "Not tested yet";
    badge.title = `${page.name}: ${detail}`;
    badge.setAttribute("aria-label", `${page.name}: ${detail}`);
    elements.pageStatusBanner.appendChild(badge);
  });
}

function startPageStatusRefreshLoop() {
  if (pageStatusRefreshTimer || typeof window.setInterval !== "function") {
    return;
  }
  pageStatusRefreshTimer = window.setInterval(() => {
    settingsController.refreshPageStatuses().catch(() => {});
  }, PAGE_STATUS_REFRESH_INTERVAL_MS);
}

function millisecondsUntilNextScheduleRefresh(now = new Date()) {
  const next = new Date(now);
  if (now.getMinutes() < 30) {
    next.setMinutes(30, 0, 500);
  } else {
    next.setHours(now.getHours() + 1, 0, 0, 500);
  }
  return Math.max(1_000, next.getTime() - now.getTime());
}

function isElementVisible(element) {
  return Boolean(element) && !element.classList.contains("hidden");
}

function isScheduleAutoRefreshBlocked() {
  return document.hidden || [
    elements.settingsModal,
    elements.commentGeneratorModal,
    elements.composerModal,
    elements.postEditorModal,
    elements.emojiModal,
    elements.categoryModal,
    elements.dayDetailModal,
    elements.frameModal
  ].some(isElementVisible);
}

function captureScheduleViewSnapshot() {
  return {
    selectedDate: state.selectedDate,
    visibleDate: state.visibleDate instanceof Date ? state.visibleDate.toISOString() : "",
    dayDetailDate: state.dayDetailDate,
    selectedSlotId: state.selectedSlotId
  };
}

function restoreScheduleViewSnapshot(snapshot = {}) {
  const visibleDateMs = Date.parse(snapshot.visibleDate || "");
  if (Number.isFinite(visibleDateMs)) {
    state.visibleDate = new Date(visibleDateMs);
  }
  state.selectedDate = snapshot.selectedDate || state.selectedDate || toDateKey(new Date());
  state.dayDetailDate = snapshot.dayDetailDate || "";
  state.selectedSlotId = state.data.scheduleSlots.some((slot) => slot.id === snapshot.selectedSlotId)
    ? snapshot.selectedSlotId
    : "";
  if (!state.data.categories.some((category) => category.id === state.activeCategoryId)) {
    state.activeCategoryId = state.data.categories[0]?.id || "";
  }
}

async function refreshScheduleScreenState(reason = "timer") {
  if (state.activeScreen !== "schedule") {
    pendingScheduleAutoRefresh = true;
    return;
  }
  if (isScheduleAutoRefreshBlocked()) {
    pendingScheduleAutoRefresh = true;
    return;
  }
  const snapshot = captureScheduleViewSnapshot();
  try {
    const rawState = await window.schedulerApi.loadState();
    state.data = normalizeState(rawState);
    state.data.settings.theme = resolveTheme(rawState?.settings?.theme);
    if (syncRollingCategorySlots()) {
      await persist();
    }
    restoreScheduleViewSnapshot(snapshot);
    pendingScheduleAutoRefresh = false;
    render();
  } catch (error) {
    console.error(`Schedule refresh failed (${reason})`, error);
  }
}

function flushPendingScheduleAutoRefresh() {
  if (!pendingScheduleAutoRefresh || state.activeScreen !== "schedule" || isScheduleAutoRefreshBlocked()) {
    return;
  }
  pendingScheduleAutoRefresh = false;
  refreshScheduleScreenState("pending").catch((error) => {
    console.error("Pending schedule refresh failed", error);
  });
}

function scheduleNextScheduleAutoRefresh() {
  if (typeof window.setTimeout !== "function") {
    return;
  }
  scheduleAutoRefreshTimer = window.setTimeout(async () => {
    scheduleAutoRefreshTimer = null;
    await refreshScheduleScreenState("boundary");
    scheduleNextScheduleAutoRefresh();
  }, millisecondsUntilNextScheduleRefresh());
}

function startScheduleAutoRefreshLoop() {
  if (scheduleAutoRefreshTimer || typeof window.setTimeout !== "function") {
    return;
  }
  scheduleNextScheduleAutoRefresh();
}

function renderCategories() {
  elements.categoryList.innerHTML = "";
  if (state.data.categories.length === 0) {
    elements.categoryList.innerHTML = `<div class="category-card"><div class="muted">Create categories to build your post buckets.</div></div>`;
    return;
  }
  state.data.categories.forEach((category) => {
    const queued = state.data.queueItems.filter((item) => item.categoryId === category.id && item.status === "queued").length;
    const pageName = destinationNameForId(category.pageId) || "No page selected";
    const card = document.createElement("article");
    card.className = "category-card";
    if (category.id === state.activeCategoryId) {
      card.classList.add("is-selected");
    }
    card.innerHTML = `
      <div class="category-name-row">
        <span class="category-color-dot" style="background:${escapeHtml(category.color || "#2563eb")}"></span>
        <strong class="category-name-text">${escapeHtml(category.name)}</strong>
        <span class="category-page-text">${escapeHtml(pageName)}</span>
      </div>
      <div class="category-primary-actions">
        <button class="button button-secondary" type="button" data-action="new-post">New Post</button>
        <button class="button button-secondary" type="button" data-action="queue">See Queue</button>
      </div>
      <div class="category-secondary-actions">
        <button class="button button-secondary button-small" type="button" data-action="edit">Edit Category</button>
        <button class="button button-secondary button-small" type="button" data-action="delete">Delete Category</button>
      </div>
      <div class="category-queue-summary">
        ${queued} item${queued === 1 ? "" : "s"} in queue
      </div>
    `;
    card.addEventListener("click", (event) => {
      if (event.target.closest("button")) {
        return;
      }
      state.activeCategoryId = category.id;
      render();
    });
    card.querySelector('[data-action="new-post"]').addEventListener("click", () => openQueueComposer(category.id));
    card.querySelector('[data-action="queue"]').addEventListener("click", () => openQueueDrawer(category.id));
    card.querySelector('[data-action="edit"]').addEventListener("click", () => openCategoryModal(category.id));
    card.querySelector('[data-action="delete"]').addEventListener("click", () => deleteCategory(category.id));
    elements.categoryList.appendChild(card);
  });
}

function renderFormOptions() {
  setSelectOptions(elements.categoryPage, availableDestinations(), state.data.settings.defaultPageId, "Add a destination first");
  if (!state.activeCategoryId && state.data.categories.length > 0) {
    state.activeCategoryId = state.data.categories[0].id;
  }
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  elements.activeCategoryBanner.textContent = activeCategory
    ? `${activeCategory.name} | ${destinationNameForId(activeCategory.pageId)}`
    : "Select a category to start adding posts.";
  elements.queueSubmitButton.disabled = !activeCategory;
  elements.queueFirstComment.disabled = false;
  elements.generateCommentButton.disabled = false;
}

function renderQueueFormHeader() {
  const editing = Boolean(state.editingQueueItemId);
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  elements.queueTitle.textContent = editing
    ? `Edit Post${activeCategory ? `: ${activeCategory.name}` : ""}`
    : `New Post${activeCategory ? `: ${activeCategory.name}` : ""}`;
  elements.queueSubmitButton.textContent = editing ? "Save changes" : "Add to queue";
  elements.queueCancelButton.classList.remove("hidden");
}

function renderQueueList() {
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  const items = [...state.data.queueItems]
    .filter((item) => !state.activeCategoryId || item.categoryId === state.activeCategoryId)
    .sort(
    (a, b) =>
      (statusRank(a.status) - statusRank(b.status)) ||
      (a.order - b.order) ||
      (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
  );
  elements.queueDrawerTitle.textContent = activeCategory ? `${activeCategory.name} Queue` : "Queued Posts";
  elements.queueSummary.textContent = `${items.filter((item) => item.status === "queued").length} queued`;
  elements.queueList.innerHTML = "";
  if (items.length === 0) {
    elements.queueList.innerHTML = `<div class="queue-card"><div class="muted">${activeCategory ? "No queued posts in this category yet." : "Select a category to inspect its queue."}</div></div>`;
    return;
  }
  items.forEach((item, index) => {
    const category = categoryById(item.categoryId);
    const isPublishing = state.publishingQueueItemIds.has(item.id);
    const canPublishNow = !["scheduled", "published"].includes(item.status);
    const canModifyItem = item.status !== "scheduled";
    const commentStatusLabel = describeFirstCommentStatus(item);
    const card = document.createElement("article");
    card.className = "queue-card";
    card.draggable = true;
    card.dataset.queueId = item.id;
    card.innerHTML = `
      <div class="section-head">
        <strong>${index + 1}. ${escapeHtml(item.text.slice(0, 80) || "Untitled queue item")}</strong>
        <div class="row compact-row">
          <button class="button button-secondary" type="button" data-action="publish" ${isPublishing || !canPublishNow ? "disabled" : ""}>${isPublishing ? "Publishing..." : "Publish now"}</button>
          <button class="button button-secondary" type="button" data-action="edit" ${canModifyItem ? "" : "disabled"}>Edit</button>
          <button class="button button-secondary" type="button" data-action="delete" ${canModifyItem ? "" : "disabled"}>Delete</button>
        </div>
      </div>
      <div class="meta">${escapeHtml(destinationNameForId(item.pageId))} | ${escapeHtml(category?.name || item.categoryId)} | ${item.type}</div>
      <div class="badge-row">
        <span class="badge">${escapeHtml(item.status)}</span>
        <span class="badge">${item.useFrame ? "Framed" : "No frame"}</span>
        <span class="badge">${escapeHtml(commentStatusLabel)}</span>
        ${item.retryCount ? `<span class="badge">Retry ${item.retryCount}</span>` : ""}
        ${item.nextRetryAt ? `<span class="badge">Next ${escapeHtml(formatRetryTime(item.nextRetryAt))}</span>` : ""}
        ${item.finalMediaPath ? `<span class="badge">Media attached</span>` : ""}
      </div>
      ${queueItemStatusDetail(item) ? `<div class="meta">Status detail: ${escapeHtml(queueItemStatusDetail(item))}</div>` : ""}
    `;
    card.addEventListener("dragstart", () => {
      state.dragQueueItemId = item.id;
    });
    card.addEventListener("dragover", (event) => event.preventDefault());
    card.addEventListener("drop", async (event) => {
      event.preventDefault();
      await moveQueueItem(state.dragQueueItemId, item.id);
    });
    card.querySelector('[data-action="publish"]').addEventListener("click", () => publishQueueItemNow(item.id));
    card.querySelector('[data-action="edit"]').addEventListener("click", () => editQueueItem(item.id));
    card.querySelector('[data-action="delete"]').addEventListener("click", () => deleteQueueItem(item.id));
    elements.queueList.appendChild(card);
  });
}

function renderScheduler() {
  elements.monthView.classList.toggle("hidden", state.viewMode !== "month");
  elements.weekView.classList.toggle("hidden", state.viewMode !== "week");
  elements.monthViewButton.classList.toggle("is-active", state.viewMode === "month");
  elements.weekViewButton.classList.toggle("is-active", state.viewMode === "week");
  if (state.viewMode === "month") {
    renderMonthView();
  } else {
    renderWeekView();
  }
}

function renderMonthView() {
  const monthStart = startOfMonth(state.visibleDate);
  const todayKey = toDateKey(new Date());
  const projectedAssignments = buildProjectedAssignments();
  elements.rangeTitle.textContent = monthStart.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  if (elements.rangeSubtitle) {
    elements.rangeSubtitle.textContent = "Month spread";
  }
  const labels = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((label) => `<div class="calendar-label">${label}</div>`).join("");
  const cells = buildMonthDates(monthStart)
    .map((date) => {
      const dateKey = toDateKey(date);
      const slots = visibleSlotsForDate(dateKey);
      return `
        <div class="calendar-day ${date.getMonth() !== monthStart.getMonth() ? "is-muted" : ""} ${dateKey === state.selectedDate ? "is-selected" : ""} ${dateKey === todayKey ? "is-today" : ""}" data-date="${dateKey}">
          <header>
            <strong>${date.getDate()}</strong>
            <span class="muted">${slots.length || ""}</span>
          </header>
          <div class="chip-row">${slots.slice(0, 4).map((slot) => renderSlotSnippet(slot, projectedAssignments)).join("")}</div>
        </div>
      `;
    })
    .join("");
  elements.monthView.innerHTML = `
    <div class="calendar-shell">
      <div class="calendar-meta muted">Month view${state.data.scheduleSlots.length ? ` | ${state.data.scheduleSlots.length} scheduled slot${state.data.scheduleSlots.length === 1 ? "" : "s"}` : " | No scheduled slots yet"}</div>
      <div class="month-grid">${labels}${cells}</div>
    </div>
  `;
  bindSchedulerInteractions(elements.monthView, "month");
}

function renderWeekView() {
  const weekStart = startOfWeek(state.visibleDate);
  const weekEnd = addDays(weekStart, 6);
  const todayKey = toDateKey(new Date());
  const projectedAssignments = buildProjectedAssignments();
  elements.rangeTitle.textContent = `${formatShortDate(weekStart)} - ${formatShortDate(weekEnd)}`;
  if (elements.rangeSubtitle) {
    elements.rangeSubtitle.textContent = "Week spread";
  }
  const days = Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
  const hours = Array.from({ length: 24 }, (_, index) => index);
  const header = [`<div class="week-head"></div>`, ...days.map((day) => `<button class="week-head ${toDateKey(day) === state.selectedDate ? "is-selected" : ""} ${toDateKey(day) === todayKey ? "is-today" : ""}" data-date="${toDateKey(day)}">${day.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}</button>`)].join("");
  const rows = hours.map((hour) => {
    const label = `<div class="week-hour">${String(hour).padStart(2, "0")}:00</div>`;
    const cells = days.map((day) => {
      const dateKey = toDateKey(day);
      const slots = visibleSlotsForDate(dateKey).filter((slot) => new Date(slot.scheduledAt).getHours() === hour);
      return `<div class="week-cell ${dateKey === todayKey ? "is-today" : ""}" data-date="${dateKey}" data-hour="${hour}">${slots.map((slot) => renderSlotSnippet(slot, projectedAssignments)).join("")}</div>`;
    }).join("");
    return label + cells;
  }).join("");
  elements.weekView.innerHTML = `
    <div class="calendar-shell">
      <div class="calendar-meta muted">Week view${state.data.scheduleSlots.length ? ` | ${state.data.scheduleSlots.length} scheduled slot${state.data.scheduleSlots.length === 1 ? "" : "s"}` : " | No scheduled slots yet"}</div>
      <div class="week-grid">${header}${rows}</div>
    </div>
  `;
  bindSchedulerInteractions(elements.weekView, "week");
}

function renderDayDetailModal() {
  if (!elements.dayDetailList || !state.dayDetailDate) {
    return;
  }
  const detailDate = new Date(`${state.dayDetailDate}T00:00:00`);
  const slots = visibleSlotsForDate(state.dayDetailDate).sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
  elements.dayDetailTitle.textContent = detailDate.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  elements.dayDetailSubtitle.textContent = slots.length
    ? `${slots.length} scheduled slot${slots.length === 1 ? "" : "s"}`
    : "No scheduled slots for this day.";
  if (!slots.length) {
    elements.dayDetailList.innerHTML = `<div class="card"><div class="muted">Nothing is scheduled for this day yet.</div></div>`;
    return;
  }
  const projectedAssignments = buildProjectedAssignments();
  elements.dayDetailList.innerHTML = slots.map((slot) => {
    const category = categoryById(slot.categoryId);
    const queueItem = queueItemById(slot.assignedQueueItemId) || projectedQueueItemFor(slot.id, projectedAssignments);
    return `
      <article class="day-detail-item">
        <div class="section-head">
          <strong>${escapeHtml(formatTime(slot.scheduledAt))} | ${escapeHtml(category?.name || "Category")}</strong>
          <span class="badge">${escapeHtml(slot.status || "scheduled")}</span>
        </div>
        <div class="muted">${escapeHtml(destinationNameForId(slot.pageId) || "No destination")}</div>
        <div>${escapeHtml(queueItem?.text?.slice(0, 180) || "No queued post is currently lined up for this slot.")}</div>
      </article>
    `;
  }).join("");
}

function renderSlotSnippet(slot, projectedAssignments = null) {
  const category = categoryById(slot.categoryId);
  const queueItem = queueItemById(slot.assignedQueueItemId) || projectedQueueItemFor(slot.id, projectedAssignments);
  const statusLabel = slot.status === "retrying"
    ? `Retry ${slot.retryCount || 1}`
    : slot.status === "failed"
      ? "Failed"
      : slot.status === "published"
        ? "Published"
        : slot.status === "facebook-scheduled"
          ? "Scheduled in Facebook"
          : "";
  return `
    <button class="slot-pill ${slot.status} ${slot.id === state.selectedSlotId ? "is-selected" : ""}" draggable="${["published", "facebook-scheduled"].includes(slot.status) ? "false" : "true"}" data-slot-id="${slot.id}" style="border-left-color:${category?.color || "#2563eb"}">
      <strong class="slot-pill-time">${formatTime(slot.scheduledAt)}</strong>
      <div class="slot-pill-category">${escapeHtml(category?.name || "Category")}</div>
      <div class="muted slot-pill-status">${statusLabel ? `${escapeHtml(statusLabel)}${slot.nextRetryAt ? ` | ${escapeHtml(formatRetryTime(slot.nextRetryAt))}` : ""}` : "&nbsp;"}</div>
      <div class="muted slot-pill-text">${escapeHtml(queueItem?.text?.slice(0, 120) || "Next queued post pending")}</div>
    </button>
  `;
}

function bindSchedulerInteractions(container, mode) {
  container.querySelectorAll("[data-date]").forEach((node) => {
    node.addEventListener("click", (event) => {
      if (event.target.closest("[data-slot-id]")) {
        return;
      }
      state.selectedDate = node.dataset.date;
      state.dayDetailDate = node.dataset.date;
      if (mode === "month") {
        openDayDetailModal(node.dataset.date);
      }
      renderScheduler();
    });
  });
  container.querySelectorAll("[data-slot-id]").forEach((node) => {
    node.addEventListener("click", (event) => {
      event.stopPropagation();
      state.selectedSlotId = node.dataset.slotId;
      renderScheduler();
      const slot = state.data.scheduleSlots.find((entry) => entry.id === node.dataset.slotId);
      const assigned = slot?.assignedQueueItemId ? queueItemById(slot.assignedQueueItemId) : null;
      if (assigned?.id) {
        openPostEditor(assigned.id);
        return;
      }
      if (slot?.categoryId) {
        openQueueComposer(slot.categoryId);
      }
    });
    node.addEventListener("dragstart", () => {
      if (node.getAttribute("draggable") !== "true") {
        return;
      }
      state.dragSlotId = node.dataset.slotId;
    });
  });
  const cells = mode === "month" ? container.querySelectorAll(".calendar-day") : container.querySelectorAll(".week-cell");
  cells.forEach((cell) => {
    cell.addEventListener("dragover", (event) => event.preventDefault());
    cell.addEventListener("drop", async (event) => {
      event.preventDefault();
      await moveSlot(state.dragSlotId, cell.dataset.date, mode === "week" ? Number(cell.dataset.hour) : null);
    });
  });
}

function renderMediaPreview() {
  const previewPath = state.frameOutputPath || state.framePreviewPath || state.draftMediaPath;
  elements.mediaPath.textContent = state.draftMediaPath
    ? "Media selected"
    : "No file selected";
  if (!previewPath) {
    elements.mediaPreview.innerHTML = `<div class="muted">Attach image or video media when needed.</div>`;
    return;
  }
  if (isVideoPath(previewPath)) {
    elements.mediaPreview.innerHTML = `<video controls src="${toFileUrl(previewPath)}"></video>`;
    return;
  }
  renderImageInto(elements.mediaPreview, previewPath, "Selected media");
}

function renderEditorMediaPreview() {
  elements.postEditorMediaPath.textContent = state.editorMediaPath || "No file selected";
  if (!state.editorMediaPath) {
    elements.postEditorMediaPreview.innerHTML = `<div class="muted">Attach image or video media when needed.</div>`;
    return;
  }
  if (isVideoPath(state.editorMediaPath)) {
    elements.postEditorMediaPreview.innerHTML = `<video controls src="${toFileUrl(state.editorMediaPath)}"></video>`;
    return;
  }
  renderImageInto(elements.postEditorMediaPreview, state.editorMediaPath, "Selected media");
}

function renderImageInto(container, filePath, altText) {
  const img = document.createElement("img");
  img.alt = altText;
  img.src = toFileUrl(filePath);
  img.addEventListener("error", () => {
    container.innerHTML = `<div class="muted">Preview could not be loaded for ${escapeHtml(filePath)}</div>`;
  }, { once: true });
  container.innerHTML = "";
  container.appendChild(img);
}

function resetQueueForm() {
  elements.queueForm.reset();
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
  state.draftMediaPath = "";
  state.frameSourcePath = "";
  state.framePreviewPath = "";
  state.frameOutputPath = "";
  state.frameSettings = defaultFrameSettings();
  state.editingQueueItemId = "";
  syncFrameControls();
  renderMediaPreview();
  renderQueueFormHeader();
}

function syncFrameControls({ renderPreview = true } = {}) {
  const defaults = defaultFrameSettings();
  const borderWidth = clampFrameBorderWidth(state.frameSettings.border_width, defaults.border_width);
  const backgroundMultiplier = resolveFrameBackgroundMultiplier(state.frameSettings.backgroundBand, borderWidth);
  const patternSelection = resolveFramePatternSelection(state.frameSettings);
  if (elements.frameBuilderMode) {
    elements.frameBuilderMode.value = state.frameSettings.builderMode || defaults.builderMode;
  }
  if (elements.frameBorderMode) {
    elements.frameBorderMode.value = state.frameSettings.borderMode || defaults.borderMode;
  }
  state.frameSettings.selectedPatternNames = patternSelection.selectedPatternNames;
  state.frameSettings.pattern_mode = patternSelection.primaryPattern;
  syncVisibleFramePatternControls(state.frameSettings);
  if (elements.frameBorderWidth) {
    elements.frameBorderWidth.value = String(borderWidth);
  }
  syncFrameBorderWidthLabel(borderWidth);
  syncFrameBackgroundControls(backgroundMultiplier, borderWidth);
  syncRecipeColorControls(
    elements.frameRecipeColorInputs,
    elements.frameRecipeColorPickers,
    resolveLinkedFrameRecipeColors(state.frameSettings, defaults)
  );
  if (elements.framePatternDensity) {
    elements.framePatternDensity.value = String(Number(state.frameSettings.patternDensity) || defaults.patternDensity);
  }
  if (elements.frameCornerAsset) {
    elements.frameCornerAsset.value = state.frameSettings.cornerAssetId || "";
  }
  if (elements.frameIconCorner) {
    elements.frameIconCorner.value = state.frameSettings.iconCorner || defaults.iconCorner;
  }
  if (elements.frameIconPlacement) {
    elements.frameIconPlacement.value = state.frameSettings.iconPlacement || defaults.iconPlacement;
  }
  if (elements.frameIconScale) {
    elements.frameIconScale.value = String(Number(state.frameSettings.iconScalePercent) || defaults.iconScalePercent);
  }
  if (elements.frameIconOpacity) {
    elements.frameIconOpacity.value = String(Number(state.frameSettings.iconOpacityPercent) || defaults.iconOpacityPercent);
  }
  renderSavedFrameProfileSelectors();
  renderFrameBuilderState();
  if (renderPreview) {
    renderGeneratedFramePreview();
  }
}

function collectFrameSettings() {
  const defaults = defaultFrameSettings();
  const borderWidth = clampFrameBorderWidth(elements.frameBorderWidth?.value, defaults.border_width);
  const backgroundMultiplier = currentFrameBackgroundMultiplier();
  const patternSelection = resolveFramePatternSelection(state.frameSettings);
  const linkedColors = sanitizeFrameRecipeColors(
    collectRecipeColors(
      elements.frameRecipeColorInputs,
      elements.frameRecipeColorPickers,
      resolveLinkedFrameRecipeColors(state.frameSettings, defaults),
      defaults.borderColors
    ),
    defaults.borderColors
  );
  const backgroundBand = borderWidth * backgroundMultiplier;
  const borderMode = elements.frameBorderMode?.value || state.frameSettings.borderMode || defaults.borderMode;
  let iconPlacement = elements.frameIconPlacement?.value || state.frameSettings.iconPlacement || defaults.iconPlacement;
  return {
    recipeShuffleSeed: String(state.frameSettings.recipeShuffleSeed || ""),
    selectedPatternNames: patternSelection.selectedPatternNames.slice(),
    pattern_mode: patternSelection.primaryPattern,
    builderMode: elements.frameBuilderMode?.value === "advanced" ? "advanced" : defaults.builderMode,
    profileId: state.frameSettings.profileId || "",
    backgroundBand,
    borderMode,
    backgroundAssetId: "",
    frameAssetId: "",
    cornerAssetId: elements.frameCornerAsset?.value || "",
    border_width: borderWidth,
    borderColors: linkedColors.slice(),
    backgroundColors: linkedColors.slice(),
    patternColors: linkedColors.slice(),
    patternDensity: Math.max(10, Number(elements.framePatternDensity?.value) || Number(state.frameSettings.patternDensity) || defaults.patternDensity),
    iconCorner: elements.frameIconCorner?.value || state.frameSettings.iconCorner || defaults.iconCorner,
    iconPlacement,
    iconScalePercent: Math.max(10, Number(elements.frameIconScale?.value) || defaults.iconScalePercent),
    iconOpacityPercent: Math.max(0, Math.min(100, Number(elements.frameIconOpacity?.value) || defaults.iconOpacityPercent))
  };
}

function buildRecurringSlots(pageId, categoryId) {
  const weekdays = elements.recurringWeekdays.filter((checkbox) => checkbox.checked).map((checkbox) => Number(checkbox.dataset.weekday));
  return buildRollingSlotsForSchedule(pageId, categoryId, {
    time: elements.slotRecurringTime.value,
    weekdays
  });
}

function buildRollingSlotsForSchedule(pageId, categoryId, schedule) {
  const weekdays = Array.isArray(schedule?.weekdays) ? schedule.weekdays : [];
  if (!schedule?.time || weekdays.length === 0) {
    return [];
  }
  const [hours, minutes] = schedule.time.split(":").map(Number);
  const startDate = startOfDay(new Date());
  const endDate = addDays(startDate, SCHEDULE_HORIZON_DAYS);
  const slots = [];
  for (let cursor = new Date(startDate); cursor <= endDate; cursor = addDays(cursor, 1)) {
    if (!weekdays.includes((cursor.getDay() + 6) % 7)) {
      continue;
    }
    const scheduledAt = new Date(cursor);
    scheduledAt.setHours(hours, minutes, 0, 0);
    slots.push(createSlot(pageId, categoryId, scheduledAt));
  }
  return slots;
}

function slotIdentityKey(slot = {}) {
  return `${slot.pageId || ""}::${slot.categoryId || ""}::${slot.scheduledAt || slot.publishAt || ""}`;
}

function appendUniqueScheduleSlots(slots = []) {
  const existingKeys = new Set(state.data.scheduleSlots.map((slot) => slotIdentityKey(slot)));
  let added = 0;
  slots.forEach((slot) => {
    const key = slotIdentityKey(slot);
    if (existingKeys.has(key)) {
      return;
    }
    state.data.scheduleSlots.push(slot);
    existingKeys.add(key);
    added += 1;
  });
  return added;
}

function syncRollingCategorySlots() {
  let changed = false;
  state.data.categories.forEach((category) => {
    const added = appendUniqueScheduleSlots(buildRollingSlotsForSchedule(category.pageId, category.id, category.schedule));
    if (added > 0) {
      changed = true;
    }
  });
  return changed;
}

function createSlot(pageId, categoryId, scheduledAt) {
  const slot = {
    id: crypto.randomUUID(),
    pageId,
    categoryId,
    scheduledAt: scheduledAt.toISOString(),
    status: "scheduled",
    assignedQueueItemId: "",
    publishedObjectId: "",
    publishedPostId: "",
    publishedCommentId: "",
    facebookScheduledObjectId: "",
    facebookScheduledPostId: "",
    facebookScheduledAt: "",
    facebookScheduledPublishTime: "",
    livePostResolvedAt: "",
    errorMessage: "",
    retryCount: 0,
    nextRetryAt: "",
    lastAttemptAt: ""
  };
  assignSlotPublishTime(slot);
  return slot;
}

function setSelectOptions(select, items, preferredId, emptyLabel) {
  const previous = select.value;
  select.innerHTML = "";
  if (!items.length) {
    select.innerHTML = `<option value="">${emptyLabel}</option>`;
    return;
  }
  items.forEach((item) => {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.name;
    select.appendChild(option);
  });
  select.value = items.some((item) => item.id === previous)
    ? previous
    : items.some((item) => item.id === preferredId)
      ? preferredId
      : items[0].id;
}

function queuedItemsSorted() {
  return state.data.queueItems
    .filter((item) => item.status === "queued")
    .sort((a, b) => (a.order - b.order) || (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()));
}

function nextQueueOrder() {
  return queuedItemsSorted().length + 1;
}

function insertQueueItem(item, position) {
  const queued = queuedItemsSorted();
  if (position === "top") {
    queued.forEach((entry, index) => {
      const match = state.data.queueItems.find((candidate) => candidate.id === entry.id);
      match.order = index + 2;
    });
    item.order = 1;
  } else {
    item.order = queued.length + 1;
  }
  state.data.queueItems.push(item);
}

function slotsForDate(dateKey) {
  return state.data.scheduleSlots.filter((slot) => toDateKey(new Date(slot.scheduledAt)) === dateKey);
}

function visibleSlotsForDate(dateKey) {
  return slotsForDate(dateKey);
}

function queueItemById(id) {
  return state.data.queueItems.find((item) => item.id === id);
}

function nextQueuedPreview(pageId, categoryId) {
  return queuedItemsSorted().find((item) => item.pageId === pageId && item.categoryId === categoryId);
}

function buildProjectedAssignments() {
  const queueByBucket = new Map();
  const assignments = new Map();

  queuedItemsSorted().forEach((item) => {
    const key = `${item.pageId}::${item.categoryId}`;
    if (!queueByBucket.has(key)) {
      queueByBucket.set(key, []);
    }
    queueByBucket.get(key).push(item);
  });

  const upcomingSlots = state.data.scheduleSlots
    .filter((slot) => slot.status !== "published" && new Date(slot.scheduledAt).getTime() >= Date.now())
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());

  upcomingSlots.forEach((slot) => {
    if (slot.assignedQueueItemId) {
      assignments.set(slot.id, queueItemById(slot.assignedQueueItemId) || null);
      return;
    }

    const key = `${slot.pageId}::${slot.categoryId}`;
    const bucket = queueByBucket.get(key) || [];
    const nextItem = bucket.shift() || null;
    assignments.set(slot.id, nextItem);
  });

  return assignments;
}

function projectedQueueItemFor(slotId, projectedAssignments) {
  if (!projectedAssignments) {
    return null;
  }
  return projectedAssignments.get(slotId) || null;
}

function availableDestinations() {
  return (state.data.settings.pages || []).map((page) => ({ id: page.id, name: page.name }));
}

function pageById(id) {
  return state.data.settings.pages.find((page) => page.id === id);
}

function destinationNameForId(id) {
  return pageById(id)?.name || id;
}

function categoryById(id) {
  return state.data.categories.find((category) => category.id === id);
}

function defaultFrameSettings() {
  return {
    ...DEFAULT_FRAME_WORKING_SETTINGS
  };
}

function normalizeQueueItemMedia({ type = "text", useFrame = false, mediaPath = "", finalMediaPath = "", frameSettings = null } = {}) {
  const normalizedType = type || "text";
  const originalMediaPath = String(mediaPath || "").trim();
  const currentMediaPath = String(finalMediaPath || originalMediaPath).trim();
  const hasMedia = Boolean(currentMediaPath);
  const canFrame = Boolean(useFrame && originalMediaPath && isImagePath(originalMediaPath));
  const effectiveSourcePath = originalMediaPath || currentMediaPath;
  const effectiveFinalPath = hasMedia
    ? (canFrame && currentMediaPath ? currentMediaPath : effectiveSourcePath)
    : "";
  const usesRenderedFrame = Boolean(canFrame && effectiveFinalPath && effectiveFinalPath !== effectiveSourcePath);
  return {
    type: hasMedia
      ? (normalizedType === "text" ? (isVideoPath(effectiveFinalPath) ? "video" : "image") : normalizedType)
      : normalizedType,
    mediaPath: hasMedia ? effectiveSourcePath : "",
    finalMediaPath: hasMedia ? effectiveFinalPath : "",
    useFrame: usesRenderedFrame,
    frameSettings: usesRenderedFrame ? { ...(frameSettings || defaultFrameSettings()) } : null
  };
}

function statusRank(status) {
  const order = { queued: 0, retrying: 1, scheduled: 2, failed: 3, published: 4 };
  return order[status] ?? 9;
}

function formatRetryTime(value) {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function formatMetricValue(value) {
  if (value === null || value === undefined || value === "") {
    return "-";
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return numeric.toLocaleString();
  }
  return String(value);
}

function formatMetricsDate(value) {
  if (!value) {
    return "-";
  }
  return new Date(value).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function buildMonthDates(monthStart) {
  const first = startOfWeek(monthStart);
  return Array.from({ length: 42 }, (_, index) => addDays(first, index));
}

function ensureValidDate(candidate, fallback = new Date()) {
  if (candidate instanceof Date && Number.isFinite(candidate.getTime())) {
    return new Date(candidate);
  }
  const parsed = new Date(candidate);
  if (Number.isFinite(parsed.getTime())) {
    return parsed;
  }
  if (fallback == null) {
    return null;
  }
  return new Date(fallback);
}

function resolveCalendarAnchorDate() {
  if (state.selectedDate) {
    const selected = ensureValidDate(`${state.selectedDate}T00:00:00`, null);
    if (selected && Number.isFinite(selected.getTime())) {
      return selected;
    }
  }
  return ensureValidDate(state.visibleDate, new Date());
}

function startOfMonth(date) {
  const safeDate = ensureValidDate(date);
  return new Date(safeDate.getFullYear(), safeDate.getMonth(), 1);
}

function startOfWeek(date) {
  const next = ensureValidDate(date);
  const offset = (next.getDay() + 6) % 7;
  next.setHours(0, 0, 0, 0);
  next.setDate(next.getDate() - offset);
  return next;
}

function addMonths(date, count) {
  const safeDate = ensureValidDate(date);
  return new Date(safeDate.getFullYear(), safeDate.getMonth() + count, 1);
}

function addDays(date, count) {
  const next = ensureValidDate(date);
  next.setDate(next.getDate() + count);
  return next;
}

function startOfDay(date) {
  const next = ensureValidDate(date);
  next.setHours(0, 0, 0, 0);
  return next;
}

function toDateKey(date) {
  const safeDate = ensureValidDate(date);
  return [safeDate.getFullYear(), String(safeDate.getMonth() + 1).padStart(2, "0"), String(safeDate.getDate()).padStart(2, "0")].join("-");
}

function toDateInputValue(date) {
  return toDateKey(date);
}

function toDateTimeLocalValue(date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function formatTime(value) {
  return new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatShortDate(date) {
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function describeFirstCommentStatus(item) {
  if (!item.firstComment) {
    return "No first comment";
  }
  const status = String(item.firstCommentStatus || "pending");
  if (status === "published") {
    return "First comment published";
  }
  if (status === "retrying") {
    return "First comment retrying";
  }
  if (status === "waiting-for-post") {
    return "First comment waiting for live post";
  }
  if (status === "failed") {
    return "First comment failed";
  }
  return "First comment pending";
}

function queueItemStatusDetail(item) {
  const detail = String(item.errorMessage || "").trim();
  if (!detail) {
    return "";
  }
  if (item.status === "published" && item.firstComment && item.firstCommentStatus !== "published") {
    return detail.replace(/^Unable to resolve Facebook post ID for first comment\.?\s*/i, "First comment still waiting for Facebook's comment target. ");
  }
  return detail;
}

function isImagePath(filePath) {
  return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(filePath || "");
}

function isVideoPath(filePath) {
  return /\.(mp4|mov|m4v|avi)$/i.test(filePath || "");
}

function toFileUrl(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const parts = normalized.split("/").map((part, index) => (index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)));
  return `file:///${parts.join("/")}`;
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function safeExternalUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "https:" ? parsed.toString() : "";
  } catch {
    return "";
  }
}

function setStatusMessage(message) {
  const text = String(message || "").trim();
  if (!text) {
    return;
  }
  if (elements.connectionStatus) {
    elements.connectionStatus.textContent = text;
  }
  if (elements.bannerStatusMessage) {
    elements.bannerStatusMessage.textContent = text;
  }
}

applyTheme(readStoredTheme() || "light");
renderScheduler();
bootstrap().catch((error) => {
  console.error("Omelette bootstrap failed", error);
  bindThemeToggle();
  try {
    renderScheduler();
    setStatusMessage("Omelette loaded with a partial startup failure. Core schedule view is still available.");
  } catch (renderError) {
    console.error("Omelette fallback scheduler render failed", renderError);
  }
});
