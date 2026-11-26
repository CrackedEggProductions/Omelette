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
  onStateChanged: (callback) => {
    if (typeof callback !== 'function') throw new TypeError('A state-change callback is required.');
    const listener = (_event, update) => {
      if (Number.isSafeInteger(update?.stateRevision) && update.stateRevision >= 0) {
        callback({ stateRevision: update.stateRevision });
      }
    };
    ipcRenderer.on('backend:state-changed', listener);
    return () => ipcRenderer.removeListener('backend:state-changed', listener);
  },
  loadState: () => invokeBackend('loadState'),
  saveState: (state) => invokeBackend('saveState', state),
  mutateScheduledContent: (request) => invokeBackend('mutateScheduledContent', request),
  exportBackup: () => invokeBackend('exportBackup'),
  importBackup: (path) => invokeBackend('importBackup', path),
  pickMedia: (options) => ipcRenderer.invoke('media:pick', options),
  archiveMedia: (filePaths, archiveOptions, archiveContext) => ipcRenderer.invoke('media:archive', filePaths, archiveOptions, archiveContext),
  finalizeArchiveMove: (queueItemId) => ipcRenderer.invoke('media:finalize-archive-move', queueItemId),
  runPublisherNow: () => invokeBackend('runPublisherNow'),
  publishQueueItemNow: (queueItemId) => invokeBackend('publishQueueItemNow', queueItemId),
  cancelHostedPost: (queueItemId) => invokeBackend('cancelHostedPost', queueItemId),
  refreshHostedPost: (queueItemId) => invokeBackend('refreshHostedPost', queueItemId),
  testConnection: () => invokeBackend('testConnection'),
  testAllConnections: () => invokeBackend('testAllConnections'),
  generateComment: (payload) => invokeBackend('generateComment', payload),
  publishDirectPost: (payload) => invokeBackend('publishDirectPost', payload),
  onboarding: {
    configure: (payload) => invokeBackend('onboarding.configure', payload),
    startWizard: (payload) => invokeBackend('onboarding.startWizard', payload),
    fetchPages: () => invokeBackend('onboarding.fetchPages'),
    saveSelection: (payload) => invokeBackend('onboarding.saveSelection', payload),
    getConfig: () => invokeBackend('onboarding.getConfig'),
    getDiagnostics: () => invokeBackend('onboarding.getDiagnostics'),
    setHostedPublishingEnabled: (enabled) => invokeBackend('onboarding.setHostedPublishingEnabled', enabled)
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
