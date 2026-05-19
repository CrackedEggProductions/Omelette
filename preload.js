const { contextBridge, ipcRenderer } = require('electron');

function invokeBackend(methodName, ...args) {
  return ipcRenderer.invoke('backend:invoke', methodName, args);
}

const archiveBridge = {
  selectDirectory: (currentDirectory) => ipcRenderer.invoke('archive:select-directory', currentDirectory),
  getInfo: (archiveOptions) => ipcRenderer.invoke('archive:get-info', archiveOptions),
  clear: (archiveOptions) => ipcRenderer.invoke('archive:clear', archiveOptions)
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
  generateComment: (payload) => invokeBackend('generateComment', payload),
  onboarding: {
    configure: (payload) => invokeBackend('onboarding.configure', payload),
    startWizard: (payload) => invokeBackend('onboarding.startWizard', payload),
    fetchPages: () => invokeBackend('onboarding.fetchPages'),
    saveSelection: (payload) => invokeBackend('onboarding.saveSelection', payload),
    getConfig: () => invokeBackend('onboarding.getConfig'),
    getDiagnostics: () => invokeBackend('onboarding.getDiagnostics')
  },
  commentGenerator: {
    getFields: () => invokeBackend('commentGenerator.getFields'),
    addField: (name, entries) => invokeBackend('commentGenerator.addField', name, entries),
    updateField: (fieldId, updates) => invokeBackend('commentGenerator.updateField', fieldId, updates),
    removeField: (fieldId) => invokeBackend('commentGenerator.removeField', fieldId),
    moveField: (fieldId, direction) => invokeBackend('commentGenerator.moveField', fieldId, direction),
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
contextBridge.exposeInMainWorld('schedulerApi', schedulerApi);
contextBridge.exposeInMainWorld('omeletteRuntime', {
  preloadOk: true,
  preloadError: ''
});
