const BACKEND_METHODS = Object.freeze({
  loadState: (backend) => backend.loadState(),
  mutateScheduledContent: (backend, payload) => backend.mutateScheduledContent(payload),
  saveState: (backend, state) => backend.saveState(state),
  exportBackup: (backend) => backend.exportBackup(),
  importBackup: (backend, backupPath) => backend.importBackup(backupPath),
  runPublisherNow: (backend) => backend.runPublisherNow(),
  publishQueueItemNow: (backend, queueItemId) => backend.publishQueueItemNow(queueItemId),
  cancelHostedPost: (backend, queueItemId) => backend.cancelHostedPost(queueItemId),
  refreshHostedPost: (backend, queueItemId) => backend.refreshHostedPost(queueItemId),
  testConnection: (backend) => backend.testConnection(),
  testAllConnections: (backend) => backend.testAllConnections(),
  generateComment: (backend, payload) => backend.generateComment(payload),
  publishDirectPost: (backend, payload) => backend.publishDirectPost(payload),
  'onboarding.configure': (backend, payload) => backend.configureOnboarding(payload),
  'onboarding.startWizard': (backend, payload) => backend.startOnboardingWizard(payload),
  'onboarding.fetchPages': (backend) => backend.fetchPageList(),
  'onboarding.saveSelection': (backend, payload) => backend.saveOnboardingPageSelection(payload),
  'onboarding.getConfig': (backend) => backend.getOnboardingConfig(),
  'onboarding.getDiagnostics': (backend) => backend.getOnboardingDiagnostics(),
  'onboarding.setHostedPublishingEnabled': (backend, enabled) => backend.setHostedPublishingEnabled(enabled),
  'commentGenerator.getFields': (backend) => backend.getCommentFields(),
  'commentGenerator.addField': (backend, name, entries) => backend.addCommentField(name, entries),
  'commentGenerator.updateField': (backend, fieldId, updates) => backend.updateCommentField(fieldId, updates),
  'commentGenerator.removeField': (backend, fieldId) => backend.removeCommentField(fieldId),
  'commentGenerator.moveField': (backend, fieldId, direction) => backend.moveCommentField(fieldId, direction),
  'commentGenerator.addEntry': (backend, fieldId, entry) => backend.addCommentEntry(fieldId, entry),
  'commentGenerator.updateEntry': (backend, fieldId, entryId, updates) => backend.updateCommentEntry(fieldId, entryId, updates),
  'commentGenerator.removeEntry': (backend, fieldId, entryId) => backend.removeCommentEntry(fieldId, entryId)
});

function invokeBackendMethod(backend, methodName, args = []) {
  const normalizedMethodName = String(methodName || '');
  if (!Object.prototype.hasOwnProperty.call(BACKEND_METHODS, normalizedMethodName)) {
    throw new Error(`Unsupported backend method: ${normalizedMethodName || '(empty)'}`);
  }
  const handler = BACKEND_METHODS[normalizedMethodName];
  return handler(backend, ...(Array.isArray(args) ? args : []));
}

module.exports = {
  BACKEND_METHODS,
  invokeBackendMethod
};
