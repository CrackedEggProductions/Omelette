const state = {
  data: { settings: {}, categories: [], queueItems: [], scheduleSlots: [] },
  composerMode: "queue",
  composerSubmitting: false,
  composerSubmissionId: "",
  editorSubmitting: false,
  selectedDate: "",
  visibleDate: new Date(),
  viewMode: "month",
  dayDetailDate: "",
  draftMediaPaths: [],
  draftMediaPath: "",
  commentFields: [],
  editingQueueItemId: "",
  composerSlotId: "",
  dragQueueItemId: "",
  dragSlotId: "",
  selectedSlotId: "",
  activeCategoryId: "",
  directPostPageId: "",
  pageStatuses: new Map(),
  editingCategoryId: "",
  editingPostId: "",
  editorMediaPaths: [],
  editorMediaPath: "",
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
  publishingQueueItemIds: new Set()
};

const calendarUtils = window.OmeletteCalendarUtils;
if (!calendarUtils) {
  throw new Error("OmeletteCalendarUtils is not available.");
}
const createCalendarView = window.OmeletteCalendarView?.createCalendarView;
if (typeof createCalendarView !== "function") {
  throw new Error("OmeletteCalendarView.createCalendarView is not available.");
}
const {
  addDays,
  addMonths,
  buildMonthDates,
  ensureValidDate,
  formatShortDate,
  formatTime,
  startOfDay,
  startOfMonth,
  startOfWeek,
  toDateKey
} = calendarUtils;
const mediaPreviewApi = window.OmeletteMediaPreview;
if (!mediaPreviewApi) {
  throw new Error("OmeletteMediaPreview is not available.");
}
const {
  buildPreviewMediaPaths,
  createMediaPreviewController,
  isImagePath,
  isVideoPath,
  mediaSelectionLabel,
  movePathIndex,
  normalizeMediaPathList,
  normalizeQueueItemMedia,
  normalizeSelectedMediaPaths,
  queueItemMediaCount,
  toFileUrl
} = mediaPreviewApi;

const SCHEDULE_HORIZON_DAYS = 365;
const SCHEDULE_JITTER_MINUTES = 0;
const SCHEDULE_JITTER_MS = SCHEDULE_JITTER_MINUTES * 60_000;
const PAGE_STATUS_REFRESH_INTERVAL_MS = 900_000;
const EMOJI_RECENT_DISPLAY_LIMIT = 5;
const EMOJI_RECENT_STORAGE_LIMIT = 10;
const EMOJI_FREQUENT_DISPLAY_LIMIT = 10;
const THEME_STORAGE_KEY = "omelette-theme";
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
let pageStatusRefreshTimer = null;
let scheduleAutoRefreshTimer = null;
let pendingScheduleAutoRefresh = false;
let backendStateRevision = -1;
let backendRefreshTimer = null;
let unsubscribeBackendState = null;
let scheduleRefreshStopped = false;


const LEGACY_QUEUE_ITEM_KEYS = new Set([
  "publishToStory",
  "storyStatus",
  "storyPublishedAt",
  "storyPostId",
  "storyRetryCount",
  "nextStoryRetryAt",
  "lastStoryAttemptAt",
  "storyLastError"
]);

const LEGACY_SETTINGS_KEYS = new Set([
  "defaultPublishToStory"
]);


function omitLegacyKeys(source = {}, keys = new Set()) {
  return Object.fromEntries(
    Object.entries(source || {}).filter(([key]) => !keys.has(key))
  );
}

function sanitizeStateForSave(data = {}) {
  return {
    ...(data || {}),
    settings: omitLegacyKeys(data?.settings || {}, LEGACY_SETTINGS_KEYS),
    queueItems: Array.isArray(data?.queueItems)
      ? data.queueItems.map((item) => omitLegacyKeys(item, LEGACY_QUEUE_ITEM_KEYS))
      : []
  };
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
  settingsHostedPublishingEnabled: document.querySelector("#settings-hosted-publishing-enabled"),
  hostedPublishingStatus: document.querySelector("#hosted-publishing-status"),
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
  commentGeneratorToolbarButton: document.querySelector("#comment-generator-toolbar-button"),
  postNowToolbarButton: document.querySelector("#post-now-toolbar-button"),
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
  queuePageRow: document.querySelector("#queue-page-row"),
  queuePageSelect: document.querySelector("#queue-page-select"),
  activeCategoryBanner: document.querySelector("#active-category-banner"),
  queueType: document.querySelector("#queue-type"),
  queueText: document.querySelector("#queue-text"),
  queueFirstComment: document.querySelector("#queue-first-comment"),
  queuePositionRow: document.querySelector("#queue-position-row"),
  queuePosition: document.querySelector("#queue-position"),
  pickMediaButton: document.querySelector("#pick-media-button"),
  clearMediaButton: document.querySelector("#clear-media-button"),
  openEmojiButton: document.querySelector("#open-emoji-button"),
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
  postEditorClearMedia: document.querySelector("#post-editor-clear-media"),
  postEditorSave: document.querySelector("#post-editor-save"),
  postEditorDelivery: document.querySelector("#post-editor-delivery"),
  postEditorOpenEmoji: document.querySelector("#post-editor-open-emoji"),
  postEditorMediaPath: document.querySelector("#post-editor-media-path"),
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
});


const createArchiveUi = window.OmeletteArchiveUI?.createArchiveUi;
const createArchiveController = window.OmeletteArchiveController?.createArchiveController;
const createCommentGeneratorController = window.OmeletteCommentGeneratorController?.createCommentGeneratorController;
const createSettingsController = window.OmeletteSettingsController?.createSettingsController;

if (typeof createArchiveUi !== "function") {
  throw new Error("OmeletteArchiveUI.createArchiveUi is not available.");
}
if (typeof createArchiveController !== "function") {
  throw new Error("OmeletteArchiveController.createArchiveController is not available.");
}
if (typeof createCommentGeneratorController !== "function") {
  throw new Error("OmeletteCommentGeneratorController.createCommentGeneratorController is not available.");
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

const commentGeneratorController = createCommentGeneratorController({
  api: window.schedulerApi.commentGenerator,
  elements: {
    addBucketButton: elements.commentGeneratorAddBucket,
    closeButton: elements.closeCommentGeneratorButton,
    list: elements.commentGeneratorList,
    modal: elements.commentGeneratorModal,
    openSettingsButton: elements.openCommentGeneratorSettings,
    status: elements.commentGeneratorStatus,
    toolbarButton: elements.commentGeneratorToolbarButton
  },
  escapeHtml,
  onClose: flushPendingScheduleAutoRefresh,
  onOpen: closeSettingsModal,
  requestFrame: (callback) => requestAnimationFrame(callback),
  state
});

const calendarView = createCalendarView({
  bindInteractions: bindSchedulerInteractions,
  buildProjectedAssignments,
  calendar: calendarUtils,
  categoryById,
  destinationNameForId,
  elements,
  escapeHtml,
  formatRetryTime,
  projectedQueueItemFor,
  queueItemById,
  state,
  visibleSlotsForDate
});

const mediaPreviewController = createMediaPreviewController({
  documentObject: document,
  elements: {
    mediaPath: elements.mediaPath,
    mediaPreview: elements.mediaPreview,
    postEditorMediaPath: elements.postEditorMediaPath,
    postEditorMediaPreview: elements.postEditorMediaPreview
  },
  escapeHtml,
  onMoveComposer: reorderComposerMedia,
  onMoveEditor: reorderEditorMedia,
  onRemoveComposer: (index) => removeSelectedMedia("draft", index),
  onReplaceComposer: (index) => pickMediaFor("draft", index),
  onRemoveEditor: (index) => removeSelectedMedia("editor", index),
  onReplaceEditor: (index) => pickMediaFor("editor", index),
  state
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



async function bootstrap() {
  const rawState = await window.schedulerApi.loadState();
  state.data = normalizeState(rawState);
  state.data.settings.theme = resolveTheme(rawState?.settings?.theme);
  state.viewMode = rawState?.settings?.calendarViewMode === "week" ? "week" : "month";
  state.data.settings.calendarViewMode = state.viewMode;
  if (syncRollingCategorySlots()) {
    await persist();
  }
  const today = new Date();
  state.selectedDate = toDateKey(today);
  state.visibleDate = state.viewMode === "week" ? startOfWeek(today) : startOfMonth(today);
  if (state.data.categories.length > 0) {
    state.activeCategoryId = orderedCategories()[0]?.id || "";
  }
  await commentGeneratorController.load();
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
  startBackendStateRefresh();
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
  const rawSettings = omitLegacyKeys(data?.settings || {}, LEGACY_SETTINGS_KEYS);
  const normalizedArchive = normalizeArchiveSettings(data?.settings?.archive || {});
  const recentEmojis = normalizeRecentEmojis(rawSettings.recentEmojis);
  const emojiUsage = normalizeEmojiUsage(rawSettings.emojiUsage);
  return {
    stateRevision: Number(data?.stateRevision) || 0,
    recovery: data?.recovery || null,
    settings: {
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
    categories: Array.isArray(data?.categories) ? data.categories.map((category, index) => normalizeCategory(category, index)) : [],
    queueItems: Array.isArray(data?.queueItems) ? data.queueItems.map(normalizeQueueItem) : [],
    scheduleSlots: Array.isArray(data?.scheduleSlots) ? data.scheduleSlots.map(normalizeScheduleSlot) : []
  };
}

function normalizeCategory(category, index = 0) {
  const weekdays = Array.isArray(category?.schedule?.weekdays)
    ? category.schedule.weekdays.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value >= 0 && value <= 6)
    : [];
  return {
    id: category?.id || crypto.randomUUID(),
    pageId: category?.pageId || "",
    name: category?.name || "Untitled Category",
    color: category?.color || "#2563eb",
    cue: category?.cue || "Queue",
    order: Number.isFinite(Number(category?.order)) ? Number(category.order) : index + 1,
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
  return {
    ...normalizeArchiveSettings(state.data?.settings?.archive || {}),
    protectedPaths: [...state.draftMediaPaths, ...state.editorMediaPaths]
  };
}

function isDirectComposerMode() {
  return state.composerMode === "direct";
}

function normalizeQueueItem(item = {}) {
  const rawItem = omitLegacyKeys(item, LEGACY_QUEUE_ITEM_KEYS);
  const id = item?.id || crypto.randomUUID();
  const type = item?.type || "text";
  const normalizedMedia = normalizeQueueItemMedia({
    type,
    mediaPaths: item?.mediaPaths,
    mediaPath: item?.mediaPath || "",
    finalMediaPaths: item?.finalMediaPaths,
    finalMediaPath: item?.finalMediaPath || "",
  });
  return {
    ...rawItem,
    id,
    pageId: item?.pageId || "",
    categoryId: item?.categoryId || "",
    assignedSlotId: item?.assignedSlotId || "",
    assignedScheduledAt: item?.assignedScheduledAt || "",
    scheduleLog: Array.isArray(item?.scheduleLog) ? item.scheduleLog : [],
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
    commentJobId: item?.firstComment ? item?.commentJobId || `comment-${id}` : "",
    hostedCommentStatus: item?.firstComment ? item?.hostedCommentStatus || "pending-registration" : "none",
    hostedCommentRegisteredAt: item?.hostedCommentRegisteredAt || "",
    hostedCommentUpdatedAt: item?.hostedCommentUpdatedAt || "",
    hostedCommentLastError: item?.hostedCommentLastError || "",
    postJobId: item?.postJobId || "",
    scheduleRevision: Math.max(0, Number(item?.scheduleRevision) || 0),
    hostedPostStatus: item?.hostedPostStatus || "none",
    hostedPostUploadedMedia: Array.isArray(item?.hostedPostUploadedMedia) ? item.hostedPostUploadedMedia : [],
    hostedPostWorkflowInstanceId: item?.hostedPostWorkflowInstanceId || "",
    hostedPostSafeToClose: item?.hostedPostSafeToClose === true,
    hostedPostArmedAt: item?.hostedPostArmedAt || "",
    hostedPostUpdatedAt: item?.hostedPostUpdatedAt || "",
    hostedPostLastError: item?.hostedPostLastError || "",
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
  on(elements.settingsHostedPublishingEnabled, "change", settingsController.onHostedPublishingToggle);
  on(elements.settingsArchiveChooseDirectory, "click", archiveController.chooseSettingsDirectory);
  bindArchiveControls();
  on(elements.settingsArchiveMode, "change", renderArchiveSettingsState);
  bindThemeToggle();
  on(elements.postNowToolbarButton, "click", openDirectPostComposer);
  commentGeneratorController.bindEvents();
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
  on(elements.queuePageSelect, "change", (event) => {
    state.directPostPageId = event.target.value || "";
  });
  on(elements.queueCancelButton, "click", () => closeComposerModal());
  on(elements.closeComposerButton, "click", () => closeComposerModal());
  on(elements.postEditorForm, "submit", onPostEditorSubmit);
  on(elements.postEditorPublish, "click", onPublishEditedPostNow);
  on(elements.closePostEditor, "click", closePostEditor);
  on(elements.postEditorDelete, "click", onDeleteEditedPost);
  on(elements.pickMediaButton, "click", onPickMedia);
  on(elements.clearMediaButton, "click", () => setSelectedMedia("draft", []));
  on(elements.openEmojiButton, "click", openEmojiModal);
  on(elements.generateCommentButton, "click", onGenerateComment);
  on(elements.postEditorPickMedia, "click", onPickEditorMedia);
  on(elements.postEditorClearMedia, "click", () => setSelectedMedia("editor", []));
  on(elements.postEditorOpenEmoji, "click", openEmojiModal);
  on(elements.postEditorGenerateComment, "click", onGenerateEditorComment);
  bindCalendarControls();
  on(elements.closeQueueDrawer, "click", closeQueueDrawer);
  on(elements.closeEmojiButton, "click", closeEmojiModal);
  on(elements.emojiSearch, "input", onEmojiSearch);
  on(document, "keydown", onGlobalKeyDown);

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

function openQueueComposer(categoryId, slotId = "") {
  state.composerMode = "queue";
  state.activeCategoryId = categoryId || state.activeCategoryId;
  resetQueueForm();
  state.composerSlotId = slotId;
  renderFormOptions();
  renderQueueFormHeader();
  renderMediaPreview();
  elements.composerModal?.classList.remove("hidden");
  requestAnimationFrame(() => {
    elements.queueText?.focus();
  });
}

function openDirectPostComposer() {
  state.composerMode = "direct";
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
  if (state.composerSubmitting && reset) return;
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
  calendarView.renderDayDetail();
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

function getEscapeCloseHandler() {
  const visiblePopups = [
    [elements.categoryModal, closeCategoryModal],
    [elements.emojiModal, closeEmojiModal],
    [elements.postEditorModal, closePostEditor],
    [elements.composerModal, closeComposerModal],
    [elements.queueDrawer, closeQueueDrawer],
    [elements.commentGeneratorModal, commentGeneratorController.close],
    [elements.settingsModal, closeSettingsModal],
    [elements.archiveSettingsModal, closeArchiveSettingsModal],
    [elements.dayDetailModal, closeDayDetailModal]
  ];
  return visiblePopups.find(([element]) => isElementVisible(element))?.[1] || null;
}

function onGlobalKeyDown(event) {
  if (event.defaultPrevented || event.key !== "Escape" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }
  const closeHandler = getEscapeCloseHandler();
  if (!closeHandler) {
    return;
  }
  event.preventDefault();
  closeHandler();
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
  state.editorMediaPaths = normalizeMediaPathList(
    item.finalMediaPaths?.length
      ? item.finalMediaPaths
      : item.mediaPaths?.length
        ? item.mediaPaths
        : [item.finalMediaPath || item.mediaPath]
  );
  state.editorMediaPath = state.editorMediaPaths[0] || item.finalMediaPath || item.mediaPath || "";
  elements.postEditorTitle.textContent = "Edit Post";
  elements.postEditorCategoryBanner.textContent = category
    ? `${category.name} | ${destinationNameForId(category.pageId)}`
    : "Category";
  elements.postEditorType.value = item.type;
  elements.postEditorText.value = item.text || "";
  elements.postEditorFirstComment.value = item.firstComment || "";
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  elements.postEditorGenerateComment.disabled = false;
  elements.postEditorPosition.value = "keep";
  renderEditorMediaPreview();
  elements.postEditorModal.classList.remove("hidden");
  refreshPostEditorDelivery();
}

function hasPublishedReceipt(item) {
  return Boolean(item?.publishedPostId || item?.publishedObjectId || item?.status === "published");
}

function needsDeliveryReview(item) {
  return Boolean(item?.publishReconciliationRequired || item?.recoveryRequired || item?.cancellationUncertain);
}

function refreshPostEditorDelivery() {
  const item = state.data.queueItems.find(entry => entry.id === state.editingPostId);
  if (!item || !elements.postEditorDelivery) return;
  const published = hasPublishedReceipt(item);
  const held = needsDeliveryReview(item);
  const checkedAt = Date.parse(item.deliveryCheckedAt || "");
  const postId = String(item.publishedPostId || item.publishedObjectId || "");
  const link = /^\d+(?:_\d+)?$/.test(postId)
    ? `<a href="https://www.facebook.com/${postId}" target="_blank" rel="noopener noreferrer">Open on Facebook</a>` : "";
  elements.postEditorDelivery.innerHTML = `
    <strong>${published ? "Published" : held ? "Needs delivery review" : escapeHtml(item.status)}</strong>
    <div>${escapeHtml(describeFirstCommentStatus(item))}</div>
    <div>${Number.isFinite(checkedAt) ? `Last checked ${escapeHtml(new Date(checkedAt).toLocaleString())}` : "Delivery has not been checked yet."}</div>
    ${queueItemStatusDetail(item) ? `<div>${escapeHtml(queueItemStatusDetail(item))}</div>` : ""}
    ${!published && isCloudOwnedPost(item) ? "<div>Saving changes first cancels the scheduled delivery. If cancellation cannot be confirmed, your draft stays open.</div>" : ""}
    ${link}`;
  for (const control of elements.postEditorForm.querySelectorAll("input, textarea, select, button")) {
    control.disabled = Boolean(state.editorSubmitting || published || held);
  }
  elements.postEditorPublish.disabled = Boolean(state.editorSubmitting || published || held || isCloudOwnedPost(item) || item.status === "scheduled");
}

function closePostEditor() {
  if (state.editorSubmitting) return;
  elements.postEditorModal.classList.add("hidden");
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  state.editingPostId = "";
  state.editorMediaPaths = [];
  state.editorMediaPath = "";
  flushPendingScheduleAutoRefresh();
}

function syncDefaults() {
  elements.slotRecurringTime.value = "07:30";
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
}

async function persist() {
  state.data = normalizeState(await window.schedulerApi.saveState(sanitizeStateForSave(state.data)));
  state.data.settings.theme = resolveTheme(state.data.settings.theme);
}

async function mutateScheduledContent(request) {
  try {
    state.data = normalizeState(await window.schedulerApi.mutateScheduledContent({
      ...request, expectedRevision: state.data.stateRevision
    }));
    return true;
  } catch (error) {
    setStatusMessage(error.message || "The scheduled post could not be changed.");
    return false;
  }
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
      state.activeCategoryId = orderedCategories()[0]?.id || "";
    }
    closePostEditor();
    closeQueueDrawer();
    await commentGeneratorController.load();
    render();
    elements.connectionStatus.textContent = `Backup imported from ${result.path}`;
  } catch (error) {
    elements.connectionStatus.textContent = error.message || "Backup import failed.";
  }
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
    order: existing?.order || (Math.max(0, ...state.data.categories.map((category) => Number(category.order) || 0)) + 1),
    schedule: {
      time,
      weekdays
    }
  };
  if (existing) {
    if (!await mutateScheduledContent({
      action: "update-category", id: categoryId, updates: nextCategory,
      scheduleSlots: buildRollingSlotsForSchedule(pageId, categoryId, nextCategory.schedule)
    })) return;
  } else {
    state.data.categories.push(nextCategory);
    appendUniqueScheduleSlots(buildRecurringSlots(pageId, categoryId));
    await persist();
  }
  state.activeCategoryId = categoryId;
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
  if (!await mutateScheduledContent({ action: "delete-category", id: categoryId })) return;
  if (state.selectedSlotId) {
    const selectedSlot = state.data.scheduleSlots.find((slot) => slot.id === state.selectedSlotId);
    if (!selectedSlot) {
      state.selectedSlotId = "";
    }
  }
  if (state.activeCategoryId === categoryId) {
    state.activeCategoryId = orderedCategories()[0]?.id || "";
  }
  render();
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

function setSelectedMedia(scope, paths) {
  if (state.composerSubmitting || state.editorSubmitting) return;
  if (scope === "editor") {
    const item = state.data.queueItems.find(entry => entry.id === state.editingPostId);
    if (hasPublishedReceipt(item) || needsDeliveryReview(item)) return;
  }
  const key = scope === "editor" ? "editor" : "draft";
  state[`${key}MediaPaths`] = normalizeMediaPathList(paths);
  state[`${key}MediaPath`] = state[`${key}MediaPaths`][0] || "";
  const typeControl = scope === "editor" ? elements.postEditorType : elements.queueType;
  typeControl.value = state[`${key}MediaPaths`].length ? "image" : "text";
  if (scope === "editor") renderEditorMediaPreview();
  else renderMediaPreview();
}

async function pickMediaFor(scope, replaceIndex = null) {
  if (state.composerSubmitting || state.editorSubmitting) return;
  try {
    const result = await window.schedulerApi.pickMedia({});
    if (result.canceled) return;
    const selected = normalizeSelectedMediaPaths(result.paths || [result.path]);
    if (!selected.length || (replaceIndex !== null && selected.length !== 1)) {
      setStatusMessage(replaceIndex !== null ? "Choose one replacement image." : "Choose images or a single video.");
      return;
    }
    const current = scope === "editor" ? state.editorMediaPaths : state.draftMediaPaths;
    const paths = [...current];
    if (replaceIndex === null) paths.push(...selected);
    else paths.splice(replaceIndex, 1, selected[0]);
    const normalized = normalizeSelectedMediaPaths(paths);
    if (!normalized.length) {
      setStatusMessage("Choose images, or clear the selection before adding a single video.");
      return;
    }
    setSelectedMedia(scope, normalized);
  } catch (error) {
    setStatusMessage(error.message || "Could not choose media.");
  }
}

function removeSelectedMedia(scope, index) {
  const paths = scope === "editor" ? state.editorMediaPaths : state.draftMediaPaths;
  setSelectedMedia(scope, paths.filter((_, position) => position !== index));
}

async function onPickMedia() {
  return pickMediaFor("draft");
}

async function onPickEditorMedia() {
  return pickMediaFor("editor");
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

function buildDraftArchiveContext(pageId, scheduledAt) {
  return {
    pageName: destinationNameForId(pageId),
    scheduledAt: scheduledAt || ""
  };
}

async function archiveMediaForSubmit(paths, archiveContext = {}, { preserveSource = false } = {}) {
  const sourcePaths = normalizeMediaPathList(paths);
  if (!sourcePaths.length) {
    return [];
  }
  const archiveSettings = getArchiveSettings();
  if (!archiveSettings.enabled) {
    return sourcePaths;
  }
  const result = await window.schedulerApi.archiveMedia(sourcePaths, { ...archiveSettings, preserveSource }, archiveContext);
  if (result.archiveInfo) {
    archiveController.syncInfo(result.archiveInfo);
    renderArchivePanel();
  }
  const archivedPaths = normalizeMediaPathList(result.paths?.length ? result.paths : [result.path]);
  return archivedPaths.length ? archivedPaths : sourcePaths;
}

async function archiveDraftMediaForSubmit(archiveContext = {}, archiveOptions = {}) {
  state.draftMediaPaths = await archiveMediaForSubmit(
    state.draftMediaPaths.length ? state.draftMediaPaths : [state.draftMediaPath], archiveContext, archiveOptions
  );
  state.draftMediaPath = state.draftMediaPaths[0] || "";
  return state.draftMediaPaths;
}

async function finalizeArchiveForSavedItem(queueItemId) {
  try {
    const result = await window.schedulerApi.finalizeArchiveMove(queueItemId);
    if (!result.warnings.length) return "";
    console.warn("Post saved; Archive move incomplete", result.warnings);
  } catch (error) {
    console.warn("Post saved; Archive move incomplete", error);
  }
  return " Archive move incomplete; some originals may remain in their source folders. The post is already saved—do not submit it again.";
}

function setComposerBusy(busy) {
  state.composerSubmitting = busy;
  for (const control of elements.queueForm.querySelectorAll("input, textarea, select, button")) {
    control.disabled = busy;
  }
  elements.queueSubmitButton.disabled = busy;
}

async function publishDirectPostFromComposer() {
  if (state.composerSubmitting) return;
  const pageId = elements.queuePageSelect.value || state.directPostPageId || state.data.settings.defaultPageId || "";
  const text = elements.queueText.value.trim();
  const type = elements.queueType.value;
  if (!pageId || !text) {
    setStatusMessage(!pageId ? "Choose a Page before posting." : "Post text is required before posting.");
    return;
  }

  state.composerSubmissionId ||= crypto.randomUUID();
  const firstComment = elements.queueFirstComment.value.trim();
  setComposerBusy(true);
  try {
    const archivedMediaPaths = await archiveDraftMediaForSubmit(buildDraftArchiveContext(pageId, ""));
    const normalizedMedia = normalizeQueueItemMedia({
      type,
      mediaPaths: archivedMediaPaths,
      mediaPath: archivedMediaPaths[0] || state.draftMediaPath || "",
      finalMediaPaths: archivedMediaPaths,
      finalMediaPath: archivedMediaPaths[0] || state.draftMediaPath || "",
    });

    await window.schedulerApi.publishDirectPost({
      submissionId: state.composerSubmissionId,
      pageId,
      type: normalizedMedia.type,
      text,
      mediaPaths: normalizedMedia.mediaPaths,
      mediaPath: normalizedMedia.mediaPath,
      finalMediaPaths: normalizedMedia.finalMediaPaths,
      finalMediaPath: normalizedMedia.finalMediaPath,
      firstComment
    });

    state.data = normalizeState(await window.schedulerApi.loadState());
    resetQueueForm();
    closeComposerModal({ reset: false });
    render();
    setStatusMessage("Post published.");
  } catch (error) {
    console.error("Direct publish failed", error);
    setStatusMessage(error?.message || "Could not publish the post.");
  } finally {
    setComposerBusy(false);
  }
}

async function onQueueSubmit(event) {
  event.preventDefault();
  if (state.composerSubmitting) return;
  if (isDirectComposerMode()) {
    await publishDirectPostFromComposer();
    return;
  }
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  const pageId = activeCategory?.pageId || "";
  const categoryId = activeCategory?.id || "";
  const text = elements.queueText.value.trim();
  const type = elements.queueType.value;
  if (!pageId || !categoryId || !text) {
    setStatusMessage(!activeCategory ? "Choose a category before adding a queue item." : "Post text is required before adding to the queue.");
    return;
  }
  state.composerSubmissionId ||= crypto.randomUUID();
  const firstComment = elements.queueFirstComment.value.trim();
  setComposerBusy(true);
  try {
    const existing = state.data.queueItems.find((item) => item.id === state.editingQueueItemId);
    const targetSlot = state.data.scheduleSlots.find((slot) => slot.id === state.composerSlotId);
    if (state.editingQueueItemId && !existing) throw new Error("This queue item is no longer available. Your draft has been kept.");
    if (state.composerSlotId && !targetSlot) throw new Error("This schedule slot is no longer available. Your draft has been kept.");
    const position = elements.queuePosition.value;
    const archivedMediaPaths = await archiveDraftMediaForSubmit(buildDraftArchiveContext(
      pageId,
      targetSlot?.scheduledAt || existing?.assignedScheduledAt || ""
    ), { preserveSource: true });
    const normalizedMedia = normalizeQueueItemMedia({
      type,
      mediaPaths: archivedMediaPaths,
      mediaPath: archivedMediaPaths[0] || state.draftMediaPath || "",
      finalMediaPaths: archivedMediaPaths,
      finalMediaPath: archivedMediaPaths[0] || state.draftMediaPath || "",
    });
    const payload = {
      id: existing?.id || state.composerSubmissionId,
      pageId,
      categoryId,
      assignedSlotId: targetSlot?.id || existing?.assignedSlotId || "",
      assignedScheduledAt: targetSlot?.scheduledAt || existing?.assignedScheduledAt || "",
      scheduleLog: targetSlot && targetSlot.id !== existing?.assignedSlotId
        ? [
            ...(Array.isArray(existing?.scheduleLog) ? existing.scheduleLog : []),
            {
              action: "assigned",
              slotId: targetSlot.id,
              scheduledAt: targetSlot.scheduledAt,
              recordedAt: new Date().toISOString()
            }
          ]
        : (Array.isArray(existing?.scheduleLog) ? existing.scheduleLog : []),
      type: normalizedMedia.type,
      text,
      mediaPaths: normalizedMedia.mediaPaths,
      mediaPath: normalizedMedia.mediaPath,
      finalMediaPaths: normalizedMedia.finalMediaPaths,
      finalMediaPath: normalizedMedia.finalMediaPath,
      firstComment,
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
      state.data = normalizeState(await window.schedulerApi.mutateScheduledContent({
        action: "update-item", id: existing.id, updates: payload, expectedRevision: state.data.stateRevision
      }));
    } else {
      state.data = normalizeState(await window.schedulerApi.mutateScheduledContent({
        action: "create-item", id: payload.id, updates: payload, position
      }));
    }

    const archiveWarning = await finalizeArchiveForSavedItem(payload.id);
    resetQueueForm();
    closeComposerModal({ reset: false });
    render();
    const scheduledLabel = targetSlot
      ? ` for ${new Date(targetSlot.scheduledAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
      : "";
    setStatusMessage((existing ? "Queue item updated." : `Queue item added to ${activeCategory.name}${scheduledLabel}.`) + archiveWarning);
  } catch (error) {
    console.error("Queue submit failed", error);
    setStatusMessage(error?.message || "Could not add the item to the queue.");
  } finally {
    setComposerBusy(false);
  }
}

async function publishQueueItemNow(queueItemId) {
  if (state.publishingQueueItemIds.has(queueItemId)) return;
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

async function cancelHostedQueueItem(queueItemId) {
  setStatusMessage("Cancelling cloud delivery...");
  try {
    await window.schedulerApi.cancelHostedPost(queueItemId);
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage("Cloud delivery cancelled. The post is editable locally again.");
  } catch (error) {
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage(error?.message || "Cloud delivery could not be cancelled.");
  }
  render();
}

async function refreshHostedQueueItem(queueItemId) {
  setStatusMessage("Refreshing cloud delivery status...");
  try {
    await window.schedulerApi.refreshHostedPost(queueItemId);
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage("Cloud delivery status refreshed.");
  } catch (error) {
    state.data = normalizeState(await window.schedulerApi.loadState());
    setStatusMessage(error?.message || "Cloud delivery status could not be refreshed.");
  }
  render();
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

async function editQueueItem(queueItemId) {
  openPostEditor(queueItemId);
}

function setEditorBusy(busy) {
  state.editorSubmitting = busy;
  for (const control of elements.postEditorForm.querySelectorAll("input, textarea, select, button")) {
    control.disabled = busy;
  }
  refreshPostEditorDelivery();
}

async function onPostEditorSubmit(event) {
  event.preventDefault();
  if (state.editorSubmitting) return;
  const item = state.data.queueItems.find((entry) => entry.id === state.editingPostId);
  if (!item) return;
  const text = elements.postEditorText.value.trim();
  if (!text) {
    setStatusMessage("Post text is required.");
    return;
  }
  const type = elements.postEditorType.value;
  const firstComment = elements.postEditorFirstComment.value.trim();
  const position = elements.postEditorPosition.value;
  const revision = state.data.stateRevision;
  const sourcePaths = [...state.editorMediaPaths];
  setEditorBusy(true);
  try {
    const archivedPaths = await archiveMediaForSubmit(sourcePaths,
      buildDraftArchiveContext(item.pageId, item.assignedScheduledAt), { preserveSource: true });
    // Keep the staged copy in the draft even if cancellation or saving fails.
    state.editorMediaPaths = archivedPaths;
    state.editorMediaPath = archivedPaths[0] || "";
    const normalizedMedia = normalizeQueueItemMedia({ type, mediaPaths: archivedPaths,
      mediaPath: archivedPaths[0] || "", finalMediaPaths: archivedPaths, finalMediaPath: archivedPaths[0] || "" });
    const updates = { ...normalizedMedia, text, firstComment };
    const orders = queuedItemsSorted().map(entry => Number(entry.order) || 0);
    if (position === "top") updates.order = Math.min(0, ...orders) - 1;
    if (position === "bottom") updates.order = Math.max(0, ...orders) + 1;
    state.data = normalizeState(await window.schedulerApi.mutateScheduledContent({
      action: "update-item", id: item.id, updates, expectedRevision: revision
    }));
    const archiveWarning = await finalizeArchiveForSavedItem(item.id);
    setEditorBusy(false);
    closePostEditor();
    render();
    setStatusMessage("Post updated." + archiveWarning);
  } catch (error) {
    setStatusMessage(error?.message || "Could not save the post. Your draft is still open.");
  } finally {
    setEditorBusy(false);
  }
}

async function onDeleteEditedPost() {
  if (!state.editingPostId) {
    return;
  }
  const id = state.editingPostId;
  if (await deleteQueueItem(id)) closePostEditor();
}

async function onPublishEditedPostNow() {
  if (!state.editingPostId) {
    return;
  }
  await publishQueueItemNow(state.editingPostId);
}

async function deleteQueueItem(queueItemId) {
  if (!await mutateScheduledContent({ action: "delete-item", id: queueItemId })) return false;
  if (state.editingQueueItemId === queueItemId) {
    resetQueueForm();
  }
  render();
  return true;
}

async function deleteSlot(slotId) {
  if (!await mutateScheduledContent({ action: "delete-slot", id: slotId })) return;
  if (state.selectedSlotId === slotId) {
    state.selectedSlotId = "";
  }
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
  if (!await mutateScheduledContent({ action: "reschedule", id: slotId, scheduledAt: current.toISOString() })) return;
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
  renderCategories();
  renderFormOptions();
  renderQueueFormHeader();
  renderQueueList();
  renderScheduler();
  renderMediaPreview();
  renderEditorMediaPreview();
  flushPendingScheduleAutoRefresh();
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
  commentGeneratorController.render();
}

function renderArchivePanel() {
  archiveUi.renderPanel();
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
  const rows = pages.length <= 5 ? Math.max(1, pages.length)
    : pages.length <= 10 ? Math.ceil(pages.length / 2) : 5;
  elements.pageStatusBanner.style.setProperty("--page-status-rows", rows);
  if (!pages.length) {
    elements.pageStatusBanner.innerHTML = `<span class="page-status-empty muted">No active Pages</span>`;
    return;
  }
  pages.forEach((page, index) => {
    const status = state.pageStatuses.get(page.id);
    const isLocalOnly = (status?.message || "").includes("Local-only mode");
    const statusTone = status?.ok
      ? (isLocalOnly ? "is-neutral" : "is-green")
      : status?.reconnectRequired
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
  next.setMinutes(now.getMinutes() + 1, 0, 500);
  return Math.max(1_000, next.getTime() - now.getTime());
}

function isElementVisible(element) {
  return Boolean(element) && !element.classList.contains("hidden");
}

function isScheduleAutoRefreshBlocked() {
  return Boolean(scheduleRefreshStopped || document.hidden || state.composerSubmitting || state.editorSubmitting);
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
    state.activeCategoryId = orderedCategories()[0]?.id || "";
  }
}

async function refreshScheduleScreenState(reason = "timer") {
  if (isScheduleAutoRefreshBlocked() || state.scheduleRefreshInFlight) {
    pendingScheduleAutoRefresh = true;
    return;
  }
  const snapshot = captureScheduleViewSnapshot();
  const requestedRevision = backendStateRevision;
  state.scheduleRefreshInFlight = true;
  try {
    const rawState = await window.schedulerApi.loadState();
    if (isScheduleAutoRefreshBlocked() || Number(rawState.stateRevision) < state.data.stateRevision) {
      pendingScheduleAutoRefresh = true;
      return;
    }
    state.data = normalizeState(rawState);
    state.data.settings.theme = resolveTheme(rawState?.settings?.theme);
    restoreScheduleViewSnapshot(snapshot);
    pendingScheduleAutoRefresh = backendStateRevision > state.data.stateRevision;
    renderSchedulerHealth();
    renderPageStatusBanner();
    renderQueueList();
    renderScheduler();
    refreshPostEditorDelivery();
  } catch (error) {
    console.error(`Schedule refresh failed (${reason})`, error);
  } finally {
    state.scheduleRefreshInFlight = false;
    if (backendStateRevision > requestedRevision) scheduleBackendStateRefresh();
  }
}

function flushPendingScheduleAutoRefresh() {
  if (!pendingScheduleAutoRefresh || isScheduleAutoRefreshBlocked()) {
    return;
  }
  pendingScheduleAutoRefresh = false;
  refreshScheduleScreenState("pending").catch((error) => {
    console.error("Pending schedule refresh failed", error);
  });
}

function scheduleNextScheduleAutoRefresh() {
  if (scheduleRefreshStopped || typeof window.setTimeout !== "function") {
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

function scheduleBackendStateRefresh() {
  if (scheduleRefreshStopped || backendRefreshTimer || isScheduleAutoRefreshBlocked()) return;
  backendRefreshTimer = window.setTimeout(() => {
    backendRefreshTimer = null;
    flushPendingScheduleAutoRefresh();
  }, 50);
}

function stopScheduleRefresh() {
  scheduleRefreshStopped = true;
  unsubscribeBackendState?.();
  unsubscribeBackendState = null;
  window.clearTimeout(backendRefreshTimer);
  window.clearTimeout(scheduleAutoRefreshTimer);
  window.clearInterval(pageStatusRefreshTimer);
  backendRefreshTimer = null;
  scheduleAutoRefreshTimer = null;
  pageStatusRefreshTimer = null;
  document.removeEventListener("visibilitychange", flushPendingScheduleAutoRefresh);
}

function startBackendStateRefresh() {
  if (unsubscribeBackendState || typeof window.schedulerApi.onStateChanged !== "function") return;
  unsubscribeBackendState = window.schedulerApi.onStateChanged((update) => {
    if (scheduleRefreshStopped || !Number.isSafeInteger(update?.stateRevision)
      || update.stateRevision <= backendStateRevision) return;
    backendStateRevision = update.stateRevision;
    if (backendStateRevision <= state.data.stateRevision) return;
    pendingScheduleAutoRefresh = true;
    scheduleBackendStateRefresh();
  });
  document.addEventListener("visibilitychange", flushPendingScheduleAutoRefresh);
  window.addEventListener("beforeunload", stopScheduleRefresh, { once: true });
  // Close the small gap between initial state loading and subscription.
  pendingScheduleAutoRefresh = true;
  scheduleBackendStateRefresh();
}

function renderCategories() {
  elements.categoryList.innerHTML = "";
  if (state.data.categories.length === 0) {
    elements.categoryList.innerHTML = `<div class="category-card"><div class="muted">Create categories to build your post buckets.</div></div>`;
    return;
  }
  const categories = orderedCategories();
  categories.forEach((category, index) => {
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
        <button class="button button-secondary button-small" type="button" data-action="move-up" ${index === 0 ? "disabled" : ""}>Up</button>
        <button class="button button-secondary button-small" type="button" data-action="move-down" ${index === categories.length - 1 ? "disabled" : ""}>Down</button>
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
    card.querySelector('[data-action="move-up"]').addEventListener("click", () => moveCategory(category.id, -1));
    card.querySelector('[data-action="move-down"]').addEventListener("click", () => moveCategory(category.id, 1));
    card.querySelector('[data-action="new-post"]').addEventListener("click", () => openQueueComposer(category.id));
    card.querySelector('[data-action="queue"]').addEventListener("click", () => openQueueDrawer(category.id));
    card.querySelector('[data-action="edit"]').addEventListener("click", () => openCategoryModal(category.id));
    card.querySelector('[data-action="delete"]').addEventListener("click", () => deleteCategory(category.id));
    elements.categoryList.appendChild(card);
  });
}

function renderFormOptions() {
  const directMode = isDirectComposerMode();
  const pages = availableDestinations();
  setSelectOptions(elements.categoryPage, availableDestinations(), state.data.settings.defaultPageId, "Add a destination first");
  setSelectOptions(elements.queuePageSelect, pages, state.directPostPageId || state.data.settings.defaultPageId, "Add a Page first");
  state.directPostPageId = elements.queuePageSelect?.value || "";
  if (!state.activeCategoryId && state.data.categories.length > 0) {
    state.activeCategoryId = orderedCategories()[0]?.id || "";
  }
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  const targetSlot = state.data.scheduleSlots.find((slot) => slot.id === state.composerSlotId);
  if (elements.queuePageRow) {
    elements.queuePageRow.classList.toggle("hidden", !directMode);
  }
  if (elements.activeCategoryBanner) {
    elements.activeCategoryBanner.classList.toggle("hidden", directMode);
    elements.activeCategoryBanner.textContent = activeCategory
      ? `${activeCategory.name} | ${destinationNameForId(activeCategory.pageId)}${targetSlot ? ` | ${new Date(targetSlot.scheduledAt).toLocaleString([], { dateStyle: "full", timeStyle: "short" })}` : ""}`
      : "Select a category to start adding posts.";
  }
  if (elements.queuePositionRow) {
    elements.queuePositionRow.classList.toggle("hidden", directMode);
  }
  elements.queueSubmitButton.disabled = state.composerSubmitting || (directMode ? !pages.length : !activeCategory);
  elements.queueFirstComment.disabled = state.composerSubmitting;
  elements.generateCommentButton.disabled = state.composerSubmitting;
}

function renderQueueFormHeader() {
  const directMode = isDirectComposerMode();
  const editing = Boolean(state.editingQueueItemId);
  const activeCategory = state.data.categories.find((category) => category.id === state.activeCategoryId);
  const targetSlot = state.data.scheduleSlots.find((slot) => slot.id === state.composerSlotId);
  if (directMode) {
    elements.queueTitle.textContent = "Post Now";
    elements.queueSubmitButton.textContent = "Publish now";
  } else {
    elements.queueTitle.textContent = editing
      ? `Edit Post${activeCategory ? `: ${activeCategory.name}` : ""}`
      : `New Post${activeCategory ? `: ${activeCategory.name}` : ""}${targetSlot ? ` | ${new Date(targetSlot.scheduledAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : ""}`;
    elements.queueSubmitButton.textContent = editing ? "Save changes" : "Add to queue";
  }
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
    const cloudOwned = isCloudOwnedPost(item);
    const canPublishNow = !cloudOwned && !hasPublishedReceipt(item) && !needsDeliveryReview(item) && item.status !== "scheduled";
    const canModifyItem = !cloudOwned && !hasPublishedReceipt(item) && !needsDeliveryReview(item) && item.status !== "scheduled";
    const commentStatusLabel = describeFirstCommentStatus(item);
    const hostedPostLabel = describeHostedPostStatus(item);
    const card = document.createElement("article");
    card.className = "queue-card";
    card.draggable = true;
    card.dataset.queueId = item.id;
    card.innerHTML = `
      <div class="section-head">
        <strong>${index + 1}. ${escapeHtml(item.text.slice(0, 80) || "Untitled queue item")}</strong>
        <div class="row compact-row">
          <button class="button button-secondary" type="button" data-action="publish" ${isPublishing || !canPublishNow ? "disabled" : ""}>${isPublishing ? "Publishing..." : "Publish now"}</button>
          ${cloudOwned ? '<button class="button button-secondary" type="button" data-action="refresh-cloud">Refresh cloud</button>' : ""}
          ${item.hostedPostStatus === "reconnect-required" ? '<button class="button button-secondary" type="button" data-action="reconnect-cloud">Reconnect Meta</button>' : ""}
          ${cloudOwned && !hasPublishedReceipt(item) && !needsDeliveryReview(item) ? '<button class="button button-secondary" type="button" data-action="cancel-cloud">Cancel cloud</button>' : ""}
          <button class="button button-secondary" type="button" data-action="edit" ${canModifyItem ? "" : "disabled"}>Edit</button>
          <button class="button button-secondary" type="button" data-action="delete" ${canModifyItem ? "" : "disabled"}>Delete</button>
        </div>
      </div>
      <div class="meta">${escapeHtml(destinationNameForId(item.pageId))} | ${escapeHtml(category?.name || item.categoryId)} | ${item.type}</div>
      <div class="badge-row">
        <span class="badge">${escapeHtml(item.status)}</span>
        ${hostedPostLabel ? `<span class="badge">${escapeHtml(hostedPostLabel)}</span>` : ""}
        <span class="badge">${escapeHtml(commentStatusLabel)}</span>
        ${item.retryCount ? `<span class="badge">Retry ${item.retryCount}</span>` : ""}
        ${item.nextRetryAt ? `<span class="badge">Next ${escapeHtml(formatRetryTime(item.nextRetryAt))}</span>` : ""}
        ${queueItemMediaCount(item) ? `<span class="badge">${queueItemMediaCount(item)} media</span>` : ""}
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
    card.querySelector('[data-action="refresh-cloud"]')?.addEventListener("click", () => refreshHostedQueueItem(item.id));
    card.querySelector('[data-action="reconnect-cloud"]')?.addEventListener("click", () => {
      closeQueueDrawer();
      openSettingsModal();
      setStatusMessage("Reconnect Meta in Settings, then refresh the cloud post status.");
    });
    card.querySelector('[data-action="cancel-cloud"]')?.addEventListener("click", () => cancelHostedQueueItem(item.id));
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
    calendarView.renderMonth();
  } else {
    calendarView.renderWeek();
  }
}

function bindSchedulerInteractions(container, mode) {
  const projectedAssignments = buildProjectedAssignments();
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
      const assigned = slot?.assignedQueueItemId
        ? queueItemById(slot.assignedQueueItemId)
        : projectedQueueItemFor(node.dataset.slotId, projectedAssignments);
      if (assigned?.id) {
        openPostEditor(assigned.id);
        return;
      }
      if (slot?.categoryId) {
        openQueueComposer(slot.categoryId, slot.id);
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
  mediaPreviewController.renderComposer();
}

function renderEditorMediaPreview() {
  mediaPreviewController.renderEditor();
  refreshPostEditorDelivery();
}

function reorderComposerMedia(index, direction) {
  if (state.composerSubmitting) return;
  const nextPaths = movePathIndex(state.draftMediaPaths, index, direction);
  if (nextPaths.length === state.draftMediaPaths.length && nextPaths.every((pathValue, pathIndex) => pathValue === state.draftMediaPaths[pathIndex])) {
    return;
  }
  state.draftMediaPaths = nextPaths;
  state.draftMediaPath = nextPaths[0] || "";
  renderMediaPreview();
}

function reorderEditorMedia(index, direction) {
  const item = state.data.queueItems.find(entry => entry.id === state.editingPostId);
  if (state.editorSubmitting || hasPublishedReceipt(item) || needsDeliveryReview(item)) return;
  const nextPaths = movePathIndex(state.editorMediaPaths, index, direction);
  if (nextPaths.length === state.editorMediaPaths.length && nextPaths.every((pathValue, pathIndex) => pathValue === state.editorMediaPaths[pathIndex])) {
    return;
  }
  state.editorMediaPaths = nextPaths;
  state.editorMediaPath = nextPaths[0] || "";
  renderEditorMediaPreview();
}

function resetQueueForm() {
  state.composerSubmissionId = "";
  elements.queueForm.reset();
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
  state.directPostPageId = state.data.settings.defaultPageId || state.data.settings.pages[0]?.id || "";
  state.draftMediaPaths = [];
  state.draftMediaPath = "";
  state.editingQueueItemId = "";
  state.composerSlotId = "";
  renderMediaPreview();
  renderQueueFormHeader();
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

function slotsForDate(dateKey) {
  return state.data.scheduleSlots.filter((slot) => toDateKey(new Date(slot.scheduledAt)) === dateKey);
}

function visibleSlotsForDate(dateKey) {
  return slotsForDate(dateKey).sort(compareScheduleSlotsChronologically);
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
  const assignedQueueItemIds = new Set(
    state.data.scheduleSlots
      .map((slot) => slot.assignedQueueItemId)
      .filter(Boolean)
  );

  queuedItemsSorted().forEach((item) => {
    if (assignedQueueItemIds.has(item.id)) {
      return;
    }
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

function compareScheduleSlotsChronologically(left, right) {
  return new Date(left.scheduledAt).getTime() - new Date(right.scheduledAt).getTime();
}

function orderedCategories() {
  return [...state.data.categories].sort((left, right) => (left.order - right.order) || left.name.localeCompare(right.name));
}

async function moveCategory(categoryId, direction) {
  const categories = orderedCategories();
  const index = categories.findIndex((category) => category.id === categoryId);
  const targetIndex = index + direction;
  if (index < 0 || targetIndex < 0 || targetIndex >= categories.length) {
    return;
  }
  const reordered = categories.slice();
  const [moved] = reordered.splice(index, 1);
  reordered.splice(targetIndex, 0, moved);
  reordered.forEach((category, orderIndex) => {
    const match = state.data.categories.find((entry) => entry.id === category.id);
    if (match) {
      match.order = orderIndex + 1;
    }
  });
  await persist();
  render();
}

function statusRank(status) {
  const order = { queued: 0, retrying: 1, scheduled: 2, failed: 3, "no-content": 4, published: 5 };
  return order[status] ?? 9;
}

function formatRetryTime(value) {
  return new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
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

function isCloudOwnedPost(item = {}) {
  return [
    "pending-upload", "uploading", "receiving", "ready", "armed", "waiting",
    "publishing", "reconciling", "live", "commenting", "retrying", "reconnect-required", "failed-needs-attention"
  ].includes(String(item.hostedPostStatus || ""));
}

function describeHostedPostStatus(item = {}) {
  const status = String(item.hostedPostStatus || "none");
  if (["none", "local-draft", "unsupported-media"].includes(status)) return "";
  if (status === "pending-upload") return "Cloud handoff pending";
  if (["uploading", "receiving", "ready"].includes(status)) return "Uploading to cloud";
  if (["armed", "waiting"].includes(status)) return item.hostedPostSafeToClose ? "Cloud armed | Safe to close" : "Cloud arming";
  if (status === "publishing") return "Cloud publishing";
  if (status === "reconciling") return "Cloud reconciling";
  if (["live", "commenting"].includes(status)) return "Post live | Confirming comment";
  if (status === "completed") return "Cloud delivery complete";
  if (status === "reconnect-required") return "Cloud delivery needs reconnection";
  if (status === "failed-needs-attention") return "Cloud delivery needs attention";
  if (status === "retrying") return "Cloud delivery retrying";
  return `Cloud: ${status}`;
}

function describeFirstCommentStatus(item) {
  if (item.publishedCommentId || item.firstCommentStatus === "published") return "First comment published";
  if (!item.firstComment) {
    return "No first comment";
  }
  const hostedStatus = String(item.hostedCommentStatus || "");
  if (hostedStatus === "completed") {
    return "First comment published by hosted delivery";
  }
  if (["waiting-for-publication", "reconciling", "commenting", "retrying"].includes(hostedStatus)) {
    return "First comment queued with hosted delivery";
  }
  if (hostedStatus === "pending-registration") {
    return "First comment waiting for hosted registration";
  }
  if (hostedStatus === "reconnect-required") {
    return "First comment needs Meta reconnection";
  }
  if (hostedStatus === "failed-needs-attention") {
    return "First comment needs attention";
  }
  if (hostedStatus === "unsupported-media") {
    return "First comment using desktop fallback";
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
  const detail = String(item.errorMessage || item.hostedPostLastError || item.firstCommentLastError || "").trim();
  if (needsDeliveryReview(item)) return detail || "Delivery needs reconciliation before this post can be changed or retried.";
  if (!detail) {
    return "";
  }
  if (item.status === "published" && item.firstComment && item.firstCommentStatus !== "published") {
    return detail.replace(/^Unable to resolve Facebook post ID for first comment\.?\s*/i, "First comment still waiting for Facebook's comment target. ");
  }
  return detail;
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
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
