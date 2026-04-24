const { contextBridge, ipcRenderer } = require('electron');

function invokeBackend(methodName, ...args) {
  return ipcRenderer.invoke('backend:invoke', methodName, args);
}

function getFrameMakerDefaults() {
  try {
    return ipcRenderer.sendSync('runtime:get-frame-maker-defaults') || {};
  } catch {
    return {};
  }
}

const archiveBridge = {
  selectDirectory: (currentDirectory) => ipcRenderer.invoke('archive:select-directory', currentDirectory),
  getInfo: (archiveOptions) => ipcRenderer.invoke('archive:get-info', archiveOptions),
  clear: (archiveOptions) => ipcRenderer.invoke('archive:clear', archiveOptions)
};

const frameMakerBridge = {
  getConfig: () => invokeBackend('frameMaker.getConfig'),
  getPatterns: () => invokeBackend('frameMaker.getPatterns'),
  getPalettes: () => invokeBackend('frameMaker.getPalettes'),
  getGraphics: (type) => invokeBackend('frameMaker.getGraphics', type),
  getProfiles: () => invokeBackend('frameMaker.getProfiles'),
  addPalette: (name, colors) => invokeBackend('frameMaker.addPalette', name, colors),
  lockPalette: (name) => invokeBackend('frameMaker.lockPalette', name),
  addPattern: (name, description) => invokeBackend('frameMaker.addPattern', name, description),
  lockPattern: (name) => invokeBackend('frameMaker.lockPattern', name),
  setSelectedPalette: (name) => invokeBackend('frameMaker.setSelectedPalette', name),
  setSelectedPattern: (name) => invokeBackend('frameMaker.setSelectedPattern', name),
  importGraphics: (type) => ipcRenderer.invoke('frame:import-graphics', type),
  setSelectedGraphic: (type, id) => invokeBackend('frameMaker.setSelectedGraphic', type, id),
  setBuilderMode: (mode) => invokeBackend('frameMaker.setBuilderMode', mode),
  setWorkingSettings: (settings) => invokeBackend('frameMaker.setWorkingSettings', settings),
  saveProfile: (name, settings) => invokeBackend('frameMaker.saveProfile', name, settings),
  setSelectedProfile: (id) => invokeBackend('frameMaker.setSelectedProfile', id),
  lockProfile: (id) => invokeBackend('frameMaker.lockProfile', id)
};

const schedulerApi = {
  loadState: () => invokeBackend('loadState'),
  saveState: (state) => invokeBackend('saveState', state),
  exportBackup: () => invokeBackend('exportBackup'),
  importBackup: (path) => invokeBackend('importBackup', path),
  pickMedia: (options) => ipcRenderer.invoke('media:pick', options),
  archiveMedia: (filePaths, archiveOptions) => ipcRenderer.invoke('media:archive', filePaths, archiveOptions),
  runPublisherNow: () => invokeBackend('runPublisherNow'),
  publishQueueItemNow: (queueItemId) => invokeBackend('publishQueueItemNow', queueItemId),
  openReplyManager: () => ipcRenderer.invoke('reply-manager:open-window'),
  getCommentsState: () => invokeBackend('getCommentsState'),
  refreshCommentsNow: () => invokeBackend('refreshCommentsNow'),
  saveCommentsSettings: (settings) => invokeBackend('saveCommentsSettings', settings),
  sendCommentReply: (commentId, message) => invokeBackend('sendCommentReply', commentId, message),
  updateCommentStatus: (commentId, status) => invokeBackend('updateCommentStatus', commentId, status),
  dismissAllOpenComments: () => invokeBackend('dismissAllOpenComments'),
  moderateComment: (commentId, action, options) => invokeBackend('moderateComment', commentId, action, options),
  testConnection: () => invokeBackend('testConnection'),
  testAllConnections: () => invokeBackend('testAllConnections'),
  fetchMetricsOverview: (payload) => invokeBackend('fetchMetricsOverview', payload),
  previewFrame: (payload) => invokeBackend('previewFrame', payload),
  processFrame: (payload) => invokeBackend('processFrame', payload),
  generateComment: (payload) => invokeBackend('generateComment', payload),
  onboarding: {
    configure: (payload) => invokeBackend('onboarding.configure', payload),
    startWizard: (payload) => invokeBackend('onboarding.startWizard', payload),
    fetchPages: () => invokeBackend('onboarding.fetchPages'),
    saveSelection: (payload) => invokeBackend('onboarding.saveSelection', payload),
    getConfig: () => invokeBackend('onboarding.getConfig'),
    getDiagnostics: () => invokeBackend('onboarding.getDiagnostics')
  },
  frameMaker: frameMakerBridge,
  importFrameGraphics: frameMakerBridge.importGraphics,
  getFrameMakerGraphics: frameMakerBridge.getGraphics,
  commentGenerator: {
    getFields: () => invokeBackend('commentGenerator.getFields'),
    addField: (name, entries) => invokeBackend('commentGenerator.addField', name, entries),
    updateField: (fieldId, updates) => invokeBackend('commentGenerator.updateField', fieldId, updates),
    removeField: (fieldId) => invokeBackend('commentGenerator.removeField', fieldId),
    addEntry: (fieldId, entry) => invokeBackend('commentGenerator.addEntry', fieldId, entry),
    updateEntry: (fieldId, entryId, updates) => invokeBackend('commentGenerator.updateEntry', fieldId, entryId, updates),
    removeEntry: (fieldId, entryId) => invokeBackend('commentGenerator.removeEntry', fieldId, entryId)
  },
  selectArchiveDirectory: archiveBridge.selectDirectory,
  getArchiveInfo: archiveBridge.getInfo,
  clearArchive: archiveBridge.clear,
  archive: archiveBridge
};

contextBridge.exposeInMainWorld('archiveApi', archiveBridge);
contextBridge.exposeInMainWorld('frameImportApi', {
  importGraphics: frameMakerBridge.importGraphics
});
contextBridge.exposeInMainWorld('schedulerApi', schedulerApi);
contextBridge.exposeInMainWorld('frameMakerApi', frameMakerBridge);
contextBridge.exposeInMainWorld('omeletteRuntime', {
  preloadOk: true,
  preloadError: '',
  frameMakerDefaults: getFrameMakerDefaults()
});
