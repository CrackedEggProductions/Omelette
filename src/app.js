const state = {
  data: { settings: {}, categories: [], queueItems: [], scheduleSlots: [] },
  activeScreen: "schedule",
  selectedDate: "",
  visibleDate: new Date(),
  viewMode: "month",
  dayDetailDate: "",
  draftMediaPaths: [],
  draftMediaPath: "",
  commentFields: [],
  editingQueueItemId: "",
  dragQueueItemId: "",
  dragSlotId: "",
  selectedSlotId: "",
  activeCategoryId: "",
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
  commentGeneratorToolbarButton: document.querySelector("#comment-generator-toolbar-button"),
  replyManagerToolbarButton: document.querySelector("#reply-manager-toolbar-button"),
  themeToggleButton: document.querySelector("#theme-toggle-button"),
  openSettingsButton: document.querySelector("#open-settings-button"),
  closeSettingsButton: document.querySelector("#close-settings-button"),
  storyDefaultToggle: document.querySelector("#story-default-toggle"),
  storyDefaultSummary: document.querySelector("#story-default-summary"),
  settingsStoryDefaultToggle: document.querySelector("#settings-story-default-toggle"),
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
  queueFirstComment: document.querySelector("#queue-first-comment"),
  queueStoryEnabled: document.querySelector("#queue-story-enabled"),
  queueStoryNote: document.querySelector("#queue-story-note"),
  queuePosition: document.querySelector("#queue-position"),
  pickMediaButton: document.querySelector("#pick-media-button"),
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
  postEditorOpenEmoji: document.querySelector("#post-editor-open-emoji"),
  postEditorMediaPath: document.querySelector("#post-editor-media-path"),
  postEditorMediaPreview: document.querySelector("#post-editor-media-preview"),
  postEditorGenerateComment: document.querySelector("#post-editor-generate-comment"),
  postEditorFirstComment: document.querySelector("#post-editor-first-comment"),
  postEditorStoryEnabled: document.querySelector("#post-editor-story-enabled"),
  postEditorStoryNote: document.querySelector("#post-editor-story-note"),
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
});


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



async function bootstrap() {
  const rawState = await window.schedulerApi.loadState();
  state.data = normalizeState(rawState);
  state.data.settings.theme = resolveTheme(rawState?.settings?.theme);
  state.viewMode = "week";
  state.data.settings.calendarViewMode = "week";
  if (syncRollingCategorySlots()) {
    await persist();
  }
  const today = new Date();
  state.selectedDate = toDateKey(today);
  state.visibleDate = startOfWeek(today);
  if (state.data.categories.length > 0) {
    state.activeCategoryId = orderedCategories()[0]?.id || "";
  }
  state.metrics.selectedPageId = state.data.settings.defaultPageId || state.data.settings.pages[0]?.id || "";
  await loadCommentFields();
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
      defaultPublishToStory: false,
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
  return normalizeArchiveSettings(state.data?.settings?.archive || {});
}

function getStoryDefaultEnabled() {
  return Boolean(state.data?.settings?.defaultPublishToStory);
}

function supportsStoryType(type) {
  return type === "image" || type === "video";
}

function defaultStoryStatusForItem(item = {}) {
  if (!item.publishToStory) {
    return "none";
  }
  if (item.status === "scheduled") {
    return "waiting-for-post";
  }
  if (item.status === "published") {
    return "pending";
  }
  return "pending";
}

function nextStoryStateForEditedItem(item = {}, publishToStory) {
  if (!publishToStory) {
    return {
      publishToStory: false,
      storyStatus: "none",
      storyPublishedAt: "",
      storyPostId: "",
      storyRetryCount: 0,
      nextStoryRetryAt: "",
      lastStoryAttemptAt: "",
      storyLastError: ""
    };
  }

  const previousStatus = String(item.storyStatus || "");
  const preservedStatus = ["published", "retrying", "failed", "waiting-for-post", "pending"].includes(previousStatus)
    ? previousStatus
    : "";
  const storyStatus = preservedStatus || defaultStoryStatusForItem({ ...item, publishToStory: true });
  return {
    publishToStory: true,
    storyStatus,
    storyPublishedAt: storyStatus === "published" ? item.storyPublishedAt || "" : item.storyPublishedAt || "",
    storyPostId: storyStatus === "published" ? item.storyPostId || "" : item.storyPostId || "",
    storyRetryCount: storyStatus === "published" ? 0 : Number(item.storyRetryCount) || 0,
    nextStoryRetryAt: storyStatus === "published" ? "" : item.nextStoryRetryAt || "",
    lastStoryAttemptAt: item.lastStoryAttemptAt || "",
    storyLastError: storyStatus === "published" ? "" : item.storyLastError || ""
  };
}

function normalizeQueueItem(item = {}) {
  const type = item?.type || "text";
  const normalizedMedia = normalizeQueueItemMedia({
    type,
    mediaPaths: item?.mediaPaths,
    mediaPath: item?.mediaPath || "",
    finalMediaPaths: item?.finalMediaPaths,
    finalMediaPath: item?.finalMediaPath || "",
  });
  const publishToStory = Boolean(item?.publishToStory) && supportsStoryType(normalizedMedia.type);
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
    publishToStory,
    storyStatus: publishToStory ? item?.storyStatus || defaultStoryStatusForItem({ ...item, publishToStory }) : "none",
    storyPublishedAt: publishToStory ? item?.storyPublishedAt || "" : "",
    storyPostId: publishToStory ? item?.storyPostId || "" : "",
    storyRetryCount: publishToStory ? Number(item?.storyRetryCount) || 0 : 0,
    nextStoryRetryAt: publishToStory ? item?.nextStoryRetryAt || "" : "",
    lastStoryAttemptAt: publishToStory ? item?.lastStoryAttemptAt || "" : "",
    storyLastError: publishToStory ? item?.storyLastError || "" : "",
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

function storyOptionNoteForType(type) {
  return supportsStoryType(type)
    ? "Stories require image or video media and use the first selected file."
    : "Stories are only available for image or video posts.";
}

function applyStoryDefaultToComposer() {
  if (!elements.queueStoryEnabled) {
    return;
  }
  elements.queueStoryEnabled.checked = getStoryDefaultEnabled();
  syncComposerStoryOption();
}

function renderStoryDefaultControls() {
  const enabled = getStoryDefaultEnabled();
  if (elements.storyDefaultToggle) {
    elements.storyDefaultToggle.checked = enabled;
  }
  if (elements.settingsStoryDefaultToggle) {
    elements.settingsStoryDefaultToggle.checked = enabled;
  }
  if (elements.storyDefaultSummary) {
    elements.storyDefaultSummary.textContent = enabled
      ? "New image/video posts start with Story on."
      : "New image/video posts start with Story off.";
  }
}

function syncComposerStoryOption() {
  if (!elements.queueStoryEnabled) {
    return;
  }
  const enabled = supportsStoryType(elements.queueType?.value || "text");
  const wasDisabled = elements.queueStoryEnabled.disabled;
  elements.queueStoryEnabled.disabled = !enabled;
  if (!enabled) {
    elements.queueStoryEnabled.checked = false;
  } else if (wasDisabled && getStoryDefaultEnabled()) {
    elements.queueStoryEnabled.checked = true;
  }
  if (elements.queueStoryNote) {
    elements.queueStoryNote.textContent = storyOptionNoteForType(elements.queueType?.value || "text");
  }
}

function syncEditorStoryOption() {
  if (!elements.postEditorStoryEnabled) {
    return;
  }
  const enabled = supportsStoryType(elements.postEditorType?.value || "text");
  elements.postEditorStoryEnabled.disabled = !enabled;
  if (!enabled) {
    elements.postEditorStoryEnabled.checked = false;
  }
  if (elements.postEditorStoryNote) {
    elements.postEditorStoryNote.textContent = storyOptionNoteForType(elements.postEditorType?.value || "text");
  }
}

async function onToggleStoryDefault(event) {
  try {
    const enabled = Boolean(event?.target?.checked);
    state.data.settings.defaultPublishToStory = enabled;
    renderStoryDefaultControls();
    if (!state.editingQueueItemId) {
      applyStoryDefaultToComposer();
    }
    await persist();
    renderStoryDefaultControls();
  } catch (error) {
    setStatusMessage(error?.message || "Could not save the Story default.");
  }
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
  on(elements.storyDefaultToggle, "change", onToggleStoryDefault);
  on(elements.settingsStoryDefaultToggle, "change", onToggleStoryDefault);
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
  on(elements.queueType, "change", syncComposerStoryOption);
  on(elements.queueCancelButton, "click", () => closeComposerModal());
  on(elements.closeComposerButton, "click", () => closeComposerModal());
  on(elements.postEditorForm, "submit", onPostEditorSubmit);
  on(elements.postEditorType, "change", syncEditorStoryOption);
  on(elements.postEditorPublish, "click", onPublishEditedPostNow);
  on(elements.closePostEditor, "click", closePostEditor);
  on(elements.postEditorDelete, "click", onDeleteEditedPost);
  on(elements.pickMediaButton, "click", onPickMedia);
  on(elements.openEmojiButton, "click", openEmojiModal);
  on(elements.generateCommentButton, "click", onGenerateComment);
  on(elements.postEditorPickMedia, "click", onPickEditorMedia);
  on(elements.postEditorOpenEmoji, "click", openEmojiModal);
  on(elements.postEditorGenerateComment, "click", onGenerateEditorComment);
  bindCalendarControls();
  on(elements.metricsRefreshButton, "click", onRefreshMetrics);
  on(elements.metricsPageSelect, "change", onMetricsPageChange);
  on(elements.metricsRangeSelect, "change", onMetricsRangeChange);
  on(elements.closeQueueDrawer, "click", closeQueueDrawer);
  on(elements.closeEmojiButton, "click", closeEmojiModal);
  on(elements.emojiSearch, "input", onEmojiSearch);
  on(document, "keydown", onGlobalKeyDown);

  bindTextFieldTracking();
  syncComposerStoryOption();
  syncEditorStoryOption();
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

function getEscapeCloseHandler() {
  const visiblePopups = [
    [elements.categoryModal, closeCategoryModal],
    [elements.emojiModal, closeEmojiModal],
    [elements.postEditorModal, closePostEditor],
    [elements.composerModal, closeComposerModal],
    [elements.queueDrawer, closeQueueDrawer],
    [elements.commentGeneratorModal, closeCommentGeneratorPanel],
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
  state.editorMediaPaths = Array.isArray(item.mediaPaths) && item.mediaPaths.length
    ? item.mediaPaths.slice()
    : item.mediaPath
      ? [item.mediaPath]
      : [];
  state.editorMediaPath = state.editorMediaPaths[0] || item.mediaPath || "";
  state.editorMediaPath = item.finalMediaPath || item.mediaPath || state.editorMediaPaths[0] || "";
  elements.postEditorTitle.textContent = "Edit Post";
  elements.postEditorCategoryBanner.textContent = category
    ? `${category.name} | ${destinationNameForId(category.pageId)}`
    : "Category";
  elements.postEditorType.value = item.type;
  elements.postEditorText.value = item.text || "";
  elements.postEditorFirstComment.value = item.firstComment || "";
  elements.postEditorStoryEnabled.checked = Boolean(item.publishToStory);
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  elements.postEditorGenerateComment.disabled = false;
  elements.postEditorPosition.value = "keep";
  syncEditorStoryOption();
  renderEditorMediaPreview();
  elements.postEditorModal.classList.remove("hidden");
}

function closePostEditor() {
  elements.postEditorModal.classList.add("hidden");
  elements.postEditorType.disabled = false;
  elements.postEditorFirstComment.disabled = false;
  state.editingPostId = "";
  state.editorMediaPaths = [];
  state.editorMediaPath = "";
  if (elements.postEditorStoryEnabled) {
    elements.postEditorStoryEnabled.checked = false;
  }
  syncEditorStoryOption();
  flushPendingScheduleAutoRefresh();
}

function syncDefaults() {
  elements.slotRecurringTime.value = "07:30";
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
  applyStoryDefaultToComposer();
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
      state.activeCategoryId = orderedCategories()[0]?.id || "";
    }
    closePostEditor();
    closeQueueDrawer();
    await loadCommentFields();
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
    order: existing?.order || (Math.max(0, ...state.data.categories.map((category) => Number(category.order) || 0)) + 1),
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
    state.activeCategoryId = orderedCategories()[0]?.id || "";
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
  const result = await window.schedulerApi.pickMedia({});
  if (result.canceled) {
    return;
  }
  const selectedPaths = normalizeSelectedMediaPaths(result.paths || [result.path]);
  if (!selectedPaths.length) {
    setStatusMessage("Choose one video or one or more image files.");
    return;
  }
  state.draftMediaPaths = selectedPaths;
  state.draftMediaPath = selectedPaths[0] || "";
  renderMediaPreview();
}

async function onPickEditorMedia() {
  const result = await window.schedulerApi.pickMedia({});
  if (result.canceled) {
    return;
  }
  const selectedPaths = normalizeSelectedMediaPaths(result.paths || [result.path]);
  if (!selectedPaths.length) {
    setStatusMessage("Choose one video or one or more image files.");
    return;
  }
  state.editorMediaPaths = selectedPaths;
  state.editorMediaPath = selectedPaths[0] || "";
  renderEditorMediaPreview();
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
  const sourcePaths = normalizeMediaPathList(
    state.draftMediaPaths.length ? state.draftMediaPaths : [state.draftMediaPath || state.draftMediaPath]
  );
  if (!sourcePaths.length) {
    return [];
  }
  const archiveSettings = getArchiveSettings();
  if (!archiveSettings.enabled) {
    return sourcePaths;
  }
  const result = await window.schedulerApi.archiveMedia(sourcePaths, archiveSettings);
  if (result.archiveInfo) {
    archiveController.syncInfo(result.archiveInfo, true);
    renderArchivePanel();
  }
  const archivedPaths = normalizeMediaPathList(result.paths?.length ? result.paths : [result.path]);
  state.draftMediaPaths = archivedPaths.length ? archivedPaths : sourcePaths;
  state.draftMediaPath = state.draftMediaPaths[0] || "";
  state.draftMediaPath = state.draftMediaPaths[0] || "";
  return state.draftMediaPaths;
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
    const archivedMediaPaths = await archiveDraftMediaForSubmit();

    const existing = state.data.queueItems.find((item) => item.id === state.editingQueueItemId);
    const normalizedMedia = normalizeQueueItemMedia({
      type,
      mediaPaths: archivedMediaPaths,
      mediaPath: archivedMediaPaths[0] || state.draftMediaPath || state.draftMediaPath,
      finalMediaPaths: state.draftMediaPath ? [state.draftMediaPath] : archivedMediaPaths,
      finalMediaPath: state.draftMediaPath || archivedMediaPaths[0] || state.draftMediaPath,
    });
    const publishToStory = Boolean(elements.queueStoryEnabled?.checked) && supportsStoryType(normalizedMedia.type);
    if (elements.queueStoryEnabled?.checked && !publishToStory) {
      setStatusMessage("Story publishing is only available for image or video posts.");
      return;
    }
    const storyState = nextStoryStateForEditedItem(existing || { status: existing?.status || "queued" }, publishToStory);
    const payload = {
      id: existing?.id || crypto.randomUUID(),
      pageId,
      categoryId,
      type: normalizedMedia.type,
      text,
      mediaPaths: normalizedMedia.mediaPaths,
      mediaPath: normalizedMedia.mediaPath,
      finalMediaPaths: normalizedMedia.finalMediaPaths,
      finalMediaPath: normalizedMedia.finalMediaPath,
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
      publishToStory: storyState.publishToStory,
      storyStatus: storyState.storyStatus,
      storyPublishedAt: storyState.storyPublishedAt,
      storyPostId: storyState.storyPostId,
      storyRetryCount: storyState.storyRetryCount,
      nextStoryRetryAt: storyState.nextStoryRetryAt,
      lastStoryAttemptAt: storyState.lastStoryAttemptAt,
      storyLastError: storyState.storyLastError,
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

async function onPostEditorSubmit(event) {
  event.preventDefault();
  const item = state.data.queueItems.find((entry) => entry.id === state.editingPostId);
  if (!item) {
    return;
  }
  const normalizedMedia = normalizeQueueItemMedia({
    type: elements.postEditorType.value,
    mediaPaths: state.editorMediaPaths,
    mediaPath: state.editorMediaPath || state.editorMediaPath,
    finalMediaPaths: state.editorMediaPath ? [state.editorMediaPath] : state.editorMediaPaths,
    finalMediaPath: state.editorMediaPath || state.editorMediaPath,
  });
  const publishToStory = Boolean(elements.postEditorStoryEnabled?.checked) && supportsStoryType(normalizedMedia.type);
  if (elements.postEditorStoryEnabled?.checked && !publishToStory) {
    setStatusMessage("Story publishing is only available for image or video posts.");
    return;
  }
  const storyState = nextStoryStateForEditedItem(item, publishToStory);
  item.type = normalizedMedia.type;
  item.text = elements.postEditorText.value.trim();
  item.firstComment = elements.postEditorFirstComment.value.trim();
  item.mediaPaths = normalizedMedia.mediaPaths;
  item.mediaPath = normalizedMedia.mediaPath;
  item.finalMediaPaths = normalizedMedia.finalMediaPaths;
  item.finalMediaPath = normalizedMedia.finalMediaPath;
  item.publishToStory = storyState.publishToStory;
  item.storyStatus = storyState.storyStatus;
  item.storyPublishedAt = storyState.storyPublishedAt;
  item.storyPostId = storyState.storyPostId;
  item.storyRetryCount = storyState.storyRetryCount;
  item.nextStoryRetryAt = storyState.nextStoryRetryAt;
  item.lastStoryAttemptAt = storyState.lastStoryAttemptAt;
  item.storyLastError = storyState.storyLastError;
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
  renderStoryDefaultControls();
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
  elements.commentGeneratorList.innerHTML = state.commentFields.map((field, index, fields) => renderCommentBucketCard(field, index, fields.length)).join("");
}

function renderCommentBucketCard(field, index, totalCount) {
  const includeProbability = Math.max(0, Math.min(100, Number(field?.includeProbability) || 0));
  const entries = Array.isArray(field?.entries) ? field.entries : [];
  return `
    <article class="comment-bucket-card" data-comment-bucket-id="${Number(field.id) || 0}">
      <div class="comment-bucket-grid">
        <label class="comment-bucket-name-field">
          <input type="text" value="${escapeHtml(field.name || "")}" data-comment-bucket-name="${Number(field.id) || 0}" />
        </label>
        <div class="comment-bucket-controls">
          <button class="button button-secondary" type="button" data-comment-action="move-bucket-up" data-bucket-id="${Number(field.id) || 0}" ${index === 0 ? "disabled" : ""}>Up</button>
          <button class="button button-secondary" type="button" data-comment-action="move-bucket-down" data-bucket-id="${Number(field.id) || 0}" ${index === totalCount - 1 ? "disabled" : ""}>Down</button>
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
    if ((action === "move-bucket-up" || action === "move-bucket-down") && bucketId) {
      await window.schedulerApi.commentGenerator.moveField(bucketId, action === "move-bucket-up" ? -1 : 1);
      await loadCommentFields();
      setCommentGeneratorStatus("Bucket order updated.");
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
    elements.dayDetailModal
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
    state.activeCategoryId = orderedCategories()[0]?.id || "";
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
  setSelectOptions(elements.categoryPage, availableDestinations(), state.data.settings.defaultPageId, "Add a destination first");
  if (!state.activeCategoryId && state.data.categories.length > 0) {
    state.activeCategoryId = orderedCategories()[0]?.id || "";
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
    const storyStatusLabel = describeStoryStatus(item);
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
        <span class="badge">${escapeHtml(commentStatusLabel)}</span>
        <span class="badge">${escapeHtml(storyStatusLabel)}</span>
        ${item.retryCount ? `<span class="badge">Retry ${item.retryCount}</span>` : ""}
        ${item.nextRetryAt ? `<span class="badge">Next ${escapeHtml(formatRetryTime(item.nextRetryAt))}</span>` : ""}
        ${item.storyRetryCount ? `<span class="badge">Story retry ${item.storyRetryCount}</span>` : ""}
        ${item.nextStoryRetryAt ? `<span class="badge">Story next ${escapeHtml(formatRetryTime(item.nextStoryRetryAt))}</span>` : ""}
        ${queueItemMediaCount(item) ? `<span class="badge">${queueItemMediaCount(item)} media</span>` : ""}
      </div>
      ${queueItemStatusDetail(item) ? `<div class="meta">Status detail: ${escapeHtml(queueItemStatusDetail(item))}</div>` : ""}
      ${queueItemStoryDetail(item) ? `<div class="meta">Story detail: ${escapeHtml(queueItemStoryDetail(item))}</div>` : ""}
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
      : slot.status === "no-content"
        ? "No Content"
      : slot.status === "published"
        ? "Published"
        : slot.status === "facebook-scheduled"
          ? "Scheduled in Facebook"
          : "";
  return `
    <button class="slot-pill ${slot.status} ${slot.id === state.selectedSlotId ? "is-selected" : ""}" draggable="${["published", "facebook-scheduled", "no-content"].includes(slot.status) ? "false" : "true"}" data-slot-id="${slot.id}" style="border-left-color:${category?.color || "#2563eb"}">
      <strong class="slot-pill-time">${formatTime(slot.scheduledAt)}</strong>
      <div class="slot-pill-category">${escapeHtml(category?.name || "Category")}</div>
      <div class="muted slot-pill-status">${statusLabel ? `${escapeHtml(statusLabel)}${slot.nextRetryAt ? ` | ${escapeHtml(formatRetryTime(slot.nextRetryAt))}` : ""}` : "&nbsp;"}</div>
      <div class="muted slot-pill-text">${escapeHtml(queueItem?.text?.slice(0, 120) || (slot.status === "no-content" ? "No saved post was available for this slot." : "Next queued post pending"))}</div>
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
  const previewPaths = buildPreviewMediaPaths({
    primaryPaths: state.draftMediaPaths,
    fallbackPath: state.draftMediaPath || state.draftMediaPath || state.draftMediaPath
  });
  elements.mediaPath.textContent = previewPaths.length
    ? mediaSelectionLabel(previewPaths)
    : "No file selected";
  if (!previewPaths.length) {
    elements.mediaPreview.innerHTML = `<div class="muted">Attach image or video media when needed.</div>`;
    return;
  }
  renderMediaCollectionInto(elements.mediaPreview, previewPaths, "Selected media", {
    onMoveLeft: (index) => reorderComposerMedia(index, -1),
    onMoveRight: (index) => reorderComposerMedia(index, 1)
  });
}

function renderEditorMediaPreview() {
  const previewPaths = buildPreviewMediaPaths({
    primaryPaths: state.editorMediaPaths,
    fallbackPath: state.editorMediaPath
  });
  elements.postEditorMediaPath.textContent = previewPaths.length ? mediaSelectionLabel(previewPaths) : "No file selected";
  if (!previewPaths.length) {
    elements.postEditorMediaPreview.innerHTML = `<div class="muted">Attach image or video media when needed.</div>`;
    return;
  }
  renderMediaCollectionInto(elements.postEditorMediaPreview, previewPaths, "Selected media", {
    onMoveLeft: (index) => reorderEditorMedia(index, -1),
    onMoveRight: (index) => reorderEditorMedia(index, 1)
  });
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

function renderMediaCollectionInto(container, filePaths, altText, reorderOptions = null) {
  const paths = normalizeMediaPathList(filePaths);
  if (!paths.length) {
    container.innerHTML = `<div class="muted">Attach image or video media when needed.</div>`;
    return;
  }
  if (paths.length === 1 && isVideoPath(paths[0])) {
    container.innerHTML = `<video controls src="${toFileUrl(paths[0])}"></video>`;
    return;
  }
  const gallery = document.createElement("div");
  gallery.className = "media-preview-grid";
  paths.forEach((filePath, index) => {
    const card = document.createElement("figure");
    card.className = "media-preview-item";
    if (paths.length > 1 && reorderOptions) {
      const controls = document.createElement("div");
      controls.className = "media-preview-controls";

      const leftButton = document.createElement("button");
      leftButton.type = "button";
      leftButton.className = "button button-secondary button-small";
      leftButton.textContent = "Left";
      leftButton.disabled = index === 0;
      leftButton.addEventListener("click", () => {
        reorderOptions.onMoveLeft?.(index);
      });

      const rightButton = document.createElement("button");
      rightButton.type = "button";
      rightButton.className = "button button-secondary button-small";
      rightButton.textContent = "Right";
      rightButton.disabled = index === paths.length - 1;
      rightButton.addEventListener("click", () => {
        reorderOptions.onMoveRight?.(index);
      });

      controls.appendChild(leftButton);
      controls.appendChild(rightButton);
      card.appendChild(controls);
    }
    const caption = document.createElement("figcaption");
    caption.textContent = `${index + 1}. ${String(filePath).split(/[/\\]/).pop() || `Media ${index + 1}`}`;
    if (isVideoPath(filePath)) {
      const video = document.createElement("video");
      video.controls = true;
      video.src = toFileUrl(filePath);
      card.appendChild(video);
    } else {
      const img = document.createElement("img");
      img.alt = `${altText} ${index + 1}`;
      img.src = toFileUrl(filePath);
      img.addEventListener("error", () => {
        card.innerHTML = `<div class="muted">Preview could not be loaded for ${escapeHtml(filePath)}</div>`;
      }, { once: true });
      card.appendChild(img);
    }
    card.appendChild(caption);
    gallery.appendChild(card);
  });
  container.innerHTML = "";
  container.appendChild(gallery);
}

function movePathIndex(paths, index, direction) {
  const normalized = normalizeMediaPathList(paths);
  const targetIndex = index + direction;
  if (index < 0 || index >= normalized.length || targetIndex < 0 || targetIndex >= normalized.length) {
    return normalized;
  }
  const next = normalized.slice();
  const [moved] = next.splice(index, 1);
  next.splice(targetIndex, 0, moved);
  return next;
}

function reorderComposerMedia(index, direction) {
  const nextPaths = movePathIndex(state.draftMediaPaths, index, direction);
  if (nextPaths.length === state.draftMediaPaths.length && nextPaths.every((pathValue, pathIndex) => pathValue === state.draftMediaPaths[pathIndex])) {
    return;
  }
  state.draftMediaPaths = nextPaths;
  state.draftMediaPath = nextPaths[0] || "";
  state.draftMediaPath = nextPaths[0] || "";
  renderMediaPreview();
}

function reorderEditorMedia(index, direction) {
  const nextPaths = movePathIndex(state.editorMediaPaths, index, direction);
  if (nextPaths.length === state.editorMediaPaths.length && nextPaths.every((pathValue, pathIndex) => pathValue === state.editorMediaPaths[pathIndex])) {
    return;
  }
  state.editorMediaPaths = nextPaths;
  state.editorMediaPath = nextPaths[0] || "";
  renderEditorMediaPreview();
}

function resetQueueForm() {
  elements.queueForm.reset();
  elements.queueType.value = "text";
  elements.queuePosition.value = "bottom";
  state.draftMediaPaths = [];
  state.draftMediaPath = "";
  state.editingQueueItemId = "";
  applyStoryDefaultToComposer();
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

function normalizeMediaPathList(paths) {
  return Array.from(new Set(
    (Array.isArray(paths) ? paths : [paths])
      .map((entry) => String(entry || "").trim())
      .filter(Boolean)
  ));
}

function normalizeSelectedMediaPaths(paths) {
  const normalizedPaths = normalizeMediaPathList(paths);
  if (!normalizedPaths.length) {
    return [];
  }
  if (normalizedPaths.length === 1) {
    return normalizedPaths;
  }
  return normalizedPaths.every((filePath) => isImagePath(filePath)) ? normalizedPaths : [];
}

function buildPreviewMediaPaths({ primaryPaths = [], fallbackPath = "" } = {}) {
  const normalizedPaths = normalizeMediaPathList(primaryPaths);
  if (normalizedPaths.length) {
    return normalizedPaths;
  }
  return normalizeMediaPathList([fallbackPath]);
}

function mediaSelectionLabel(paths) {
  const normalizedPaths = normalizeMediaPathList(paths);
  if (!normalizedPaths.length) {
    return "No file selected";
  }
  if (normalizedPaths.length === 1) {
    return String(normalizedPaths[0]).split(/[/\\]/).pop() || "Media selected";
  }
  return `${normalizedPaths.length} files selected`;
}

function queueItemMediaCount(item = {}) {
  const mediaPaths = normalizeMediaPathList(item.finalMediaPaths?.length ? item.finalMediaPaths : item.mediaPaths);
  if (mediaPaths.length) {
    return mediaPaths.length;
  }
  return item.finalMediaPath || item.mediaPath ? 1 : 0;
}

function normalizeQueueItemMedia({
  type = "text",
  mediaPaths = [],
  mediaPath = "",
  finalMediaPaths = [],
  finalMediaPath = ""
} = {}) {
  const normalizedType = type || "text";
  const sourcePaths = normalizeMediaPathList(mediaPaths.length ? mediaPaths : [mediaPath]);
  const currentPaths = normalizeMediaPathList(finalMediaPaths.length ? finalMediaPaths : [finalMediaPath || mediaPath]);
  const hasMedia = Boolean(currentPaths.length || sourcePaths.length);
  const effectiveSourcePaths = sourcePaths.length ? sourcePaths : currentPaths;
  const effectiveFinalPaths = currentPaths.length ? currentPaths : effectiveSourcePaths;
  const effectiveFinalPath = effectiveFinalPaths[0] || "";
  return {
    type: hasMedia
      ? (normalizedType === "text" ? (isVideoPath(effectiveFinalPath) ? "video" : "image") : normalizedType)
      : normalizedType,
    mediaPaths: hasMedia ? effectiveSourcePaths : [],
    mediaPath: hasMedia ? effectiveSourcePaths[0] || "" : "",
    finalMediaPaths: hasMedia ? effectiveFinalPaths : [],
    finalMediaPath: hasMedia ? effectiveFinalPath : ""
  };
}
function statusRank(status) {
  const order = { queued: 0, retrying: 1, scheduled: 2, failed: 3, "no-content": 4, published: 5 };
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

function describeStoryStatus(item) {
  if (!item.publishToStory) {
    return "No Story";
  }
  const status = String(item.storyStatus || "pending");
  if (status === "published") {
    return "Story published";
  }
  if (status === "retrying") {
    return "Story retrying";
  }
  if (status === "waiting-for-post") {
    return "Story waiting";
  }
  if (status === "failed") {
    return "Story failed";
  }
  return "Story pending";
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

function queueItemStoryDetail(item) {
  if (!item.publishToStory) {
    return "";
  }
  return String(item.storyLastError || "").trim();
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
