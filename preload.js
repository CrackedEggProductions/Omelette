const path = require('path');
const { contextBridge, ipcRenderer } = require('electron');
const frameContract = require(path.join(__dirname, 'modules', 'frame-maker', 'frame-contract.js'));

const archiveBridge = {
  selectDirectory: (currentDirectory) => ipcRenderer.invoke('archive:select-directory', currentDirectory),
  getInfo: (archiveOptions) => ipcRenderer.invoke('archive:get-info', archiveOptions),
  clear: (archiveOptions) => ipcRenderer.invoke('archive:clear', archiveOptions)
};

contextBridge.exposeInMainWorld('archiveApi', archiveBridge);
contextBridge.exposeInMainWorld('frameImportApi', {
  importGraphics: (type) => ipcRenderer.invoke('frame:import-graphics', type)
});

let backend = null;
let preloadError = '';

try {
  const BackendService = require(path.join(__dirname, 'src', 'backend', 'service.js'));
  backend = new BackendService();
} catch (error) {
  preloadError = error?.stack || error?.message || String(error);
  console.error('Omelette preload failed to initialize BackendService:', error);
}

function getFrameMakerDefaults() {
  return {
    aliases: { ...frameContract.LEGACY_PATTERN_ALIASES },
    families: frameContract.defaultPatternFamilies(),
    patterns: frameContract.defaultPatterns(),
    workingSettings: frameContract.defaultWorkingSettings()
  };
}

function backendUnavailable(methodName) {
  return Promise.reject(new Error(`Preload backend is unavailable for ${methodName}.${preloadError ? ` ${preloadError}` : ''}`.trim()));
}

const frameMakerBridge = {
  getConfig: () => (backend ? backend.getFrameConfig() : backendUnavailable('frameMaker.getConfig')),
  getPatterns: () => (backend ? backend.getFramePatterns() : backendUnavailable('frameMaker.getPatterns')),
  getPalettes: () => (backend ? backend.getFramePalettes() : backendUnavailable('frameMaker.getPalettes')),
  getGraphics: (type) => (backend ? backend.getFrameGraphics(type) : backendUnavailable('frameMaker.getGraphics')),
  getProfiles: () => (backend ? backend.getFrameProfiles() : backendUnavailable('frameMaker.getProfiles')),
  addPalette: (name, colors) => (backend ? backend.addFramePalette(name, colors) : backendUnavailable('frameMaker.addPalette')),
  lockPalette: (name) => (backend ? backend.lockFramePalette(name) : backendUnavailable('frameMaker.lockPalette')),
  addPattern: (name, description) => (backend ? backend.addFramePattern(name, description) : backendUnavailable('frameMaker.addPattern')),
  lockPattern: (name) => (backend ? backend.lockFramePattern(name) : backendUnavailable('frameMaker.lockPattern')),
  setSelectedPalette: (name) => (backend ? backend.setSelectedFramePalette(name) : backendUnavailable('frameMaker.setSelectedPalette')),
  setSelectedPattern: (name) => (backend ? backend.setSelectedFramePattern(name) : backendUnavailable('frameMaker.setSelectedPattern')),
  importGraphics: async (type) => {
    const result = await ipcRenderer.invoke('frame:import-graphics', type);
    if (!backend || result?.canceled) {
      return result;
    }
    const assets = await backend.importFrameGraphics(type, result.assets || []);
    return { ...result, assets };
  },
  setSelectedGraphic: (type, id) => (backend ? backend.setSelectedFrameGraphic(type, id) : backendUnavailable('frameMaker.setSelectedGraphic')),
  setBuilderMode: (mode) => (backend ? backend.setFrameBuilderMode(mode) : backendUnavailable('frameMaker.setBuilderMode')),
  setWorkingSettings: (settings) => (backend ? backend.setFrameWorkingSettings(settings) : backendUnavailable('frameMaker.setWorkingSettings')),
  saveProfile: (name, settings) => (backend ? backend.saveFrameProfile(name, settings) : backendUnavailable('frameMaker.saveProfile')),
  setSelectedProfile: (id) => (backend ? backend.setSelectedFrameProfile(id) : backendUnavailable('frameMaker.setSelectedProfile')),
  lockProfile: (id) => (backend ? backend.lockFrameProfile(id) : backendUnavailable('frameMaker.lockProfile'))
};

const schedulerApi = {
  loadState: () => (backend ? backend.loadState() : backendUnavailable('loadState')),
  saveState: (state) => (backend ? backend.saveState(state) : backendUnavailable('saveState')),
  exportBackup: () => (backend ? backend.exportBackup() : backendUnavailable('exportBackup')),
  importBackup: (path) => (backend ? backend.importBackup(path) : backendUnavailable('importBackup')),
  pickMedia: (options) => ipcRenderer.invoke('media:pick', options),
  archiveMedia: (filePaths, archiveOptions) => ipcRenderer.invoke('media:archive', filePaths, archiveOptions),
  runPublisherNow: () => (backend && typeof backend.runPublisherNow === 'function' ? backend.runPublisherNow() : backendUnavailable('runPublisherNow')),
  publishQueueItemNow: (queueItemId) => (backend ? backend.publishQueueItemNow(queueItemId) : backendUnavailable('publishQueueItemNow')),
  openReplyManager: () => ipcRenderer.invoke('reply-manager:open-window'),
  getCommentsState: () => (backend ? backend.getCommentsState() : backendUnavailable('getCommentsState')),
  refreshCommentsNow: () => (backend ? backend.refreshCommentsNow() : backendUnavailable('refreshCommentsNow')),
  saveCommentsSettings: (settings) => (backend ? backend.saveCommentsSettings(settings) : backendUnavailable('saveCommentsSettings')),
  sendCommentReply: (commentId, message) => (backend ? backend.sendCommentReply(commentId, message) : backendUnavailable('sendCommentReply')),
  updateCommentStatus: (commentId, status) => (backend ? backend.updateCommentStatus(commentId, status) : backendUnavailable('updateCommentStatus')),
  dismissAllOpenComments: () => (backend ? backend.dismissAllOpenComments() : backendUnavailable('dismissAllOpenComments')),
  moderateComment: (commentId, action, options) => (backend ? backend.moderateComment(commentId, action, options) : backendUnavailable('moderateComment')),
  testConnection: () => (backend ? backend.testConnection() : backendUnavailable('testConnection')),
  testAllConnections: () => (backend ? backend.testAllConnections() : backendUnavailable('testAllConnections')),
  fetchMetricsOverview: (payload) => (backend ? backend.fetchMetricsOverview(payload) : backendUnavailable('fetchMetricsOverview')),
  previewFrame: (payload) => (backend ? backend.previewFrame(payload) : backendUnavailable('previewFrame')),
  processFrame: (payload) => (backend ? backend.processFrame(payload) : backendUnavailable('processFrame')),
  generateComment: (payload) => (backend ? backend.generateComment(payload) : backendUnavailable('generateComment')),
  onboarding: {
    configure: (payload) => (backend ? backend.configureOnboarding(payload) : backendUnavailable('onboarding.configure')),
    startWizard: (payload) => (backend ? backend.startOnboardingWizard(payload) : backendUnavailable('onboarding.startWizard')),
    fetchPages: () => (backend ? backend.fetchPageList() : backendUnavailable('onboarding.fetchPages')),
    saveSelection: (payload) => (backend ? backend.saveOnboardingPageSelection(payload) : backendUnavailable('onboarding.saveSelection')),
    getConfig: () => (backend ? backend.getOnboardingConfig() : backendUnavailable('onboarding.getConfig')),
    getDiagnostics: () => (backend ? backend.getOnboardingDiagnostics() : backendUnavailable('onboarding.getDiagnostics'))
  },
  frameMaker: frameMakerBridge,
  importFrameGraphics: frameMakerBridge.importGraphics,
  getFrameMakerGraphics: frameMakerBridge.getGraphics,
  commentGenerator: {
    getFields: () => (backend ? backend.getCommentFields() : backendUnavailable('commentGenerator.getFields')),
    addField: (name, entries) => (backend ? backend.addCommentField(name, entries) : backendUnavailable('commentGenerator.addField')),
    updateField: (fieldId, updates) => (backend ? backend.updateCommentField(fieldId, updates) : backendUnavailable('commentGenerator.updateField')),
    removeField: (fieldId) => (backend ? backend.removeCommentField(fieldId) : backendUnavailable('commentGenerator.removeField')),
    addEntry: (fieldId, entry) => (backend ? backend.addCommentEntry(fieldId, entry) : backendUnavailable('commentGenerator.addEntry')),
    updateEntry: (fieldId, entryId, updates) => (backend ? backend.updateCommentEntry(fieldId, entryId, updates) : backendUnavailable('commentGenerator.updateEntry')),
    removeEntry: (fieldId, entryId) => (backend ? backend.removeCommentEntry(fieldId, entryId) : backendUnavailable('commentGenerator.removeEntry'))
  },
  selectArchiveDirectory: archiveBridge.selectDirectory,
  getArchiveInfo: archiveBridge.getInfo,
  clearArchive: archiveBridge.clear,
  archive: archiveBridge
};

contextBridge.exposeInMainWorld('schedulerApi', schedulerApi);
contextBridge.exposeInMainWorld('frameMakerApi', frameMakerBridge);
contextBridge.exposeInMainWorld('omeletteRuntime', {
  preloadOk: Boolean(backend),
  preloadError,
  frameMakerDefaults: getFrameMakerDefaults()
});
