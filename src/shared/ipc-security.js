const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { BACKEND_METHODS } = require('../backend/ipc-methods');

function isAllowedDocument(url, documents) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'file:' && !parsed.search && documents.some((file) =>
      path.resolve(fileURLToPath(parsed)) === path.resolve(file));
  } catch { return false; }
}

function isSafeExternalUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function assertTrustedSender(event, webContents, documentPath) {
  if (!webContents || event.sender !== webContents || !event.senderFrame ||
      event.senderFrame !== webContents.mainFrame ||
      !isAllowedDocument(event.senderFrame.url, [documentPath])) {
    throw new Error('Untrusted IPC sender.');
  }
}

const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const string = (value) => typeof value === 'string' && value.length <= 32768;
const optional = (check) => (value) => value === undefined || check(value);
const list = (value) => Array.isArray(value) && value.every(string);
const schemas = {
  loadState: [], saveState: [object], mutateScheduledContent: [object], exportBackup: [],
  importBackup: [optional(string)], runPublisherNow: [], publishQueueItemNow: [string],
  cancelHostedPost: [string], refreshHostedPost: [string], testConnection: [], testAllConnections: [],
  generateComment: [object], publishDirectPost: [object],
  'onboarding.configure': [object], 'onboarding.startWizard': [optional(object)],
  'onboarding.fetchPages': [], 'onboarding.saveSelection': [object], 'onboarding.getConfig': [],
  'onboarding.getDiagnostics': [], 'onboarding.setHostedPublishingEnabled': [(value) => typeof value === 'boolean'],
  'commentGenerator.getFields': [], 'commentGenerator.addField': [string, optional(Array.isArray)],
  'commentGenerator.updateField': [string, object], 'commentGenerator.removeField': [string],
  'commentGenerator.moveField': [string, (value) => value === -1 || value === 1 || value === 'up' || value === 'down'],
  'commentGenerator.addEntry': [string, (value) => string(value) || object(value)],
  'commentGenerator.updateEntry': [string, string, object], 'commentGenerator.removeEntry': [string, string]
};

function assertPayload(value, depth = 0, budget = { size: 0 }) {
  if (depth > 25 || budget.size > 8 * 1024 * 1024) throw new Error('Invalid IPC payload size.');
  if (value == null) return;
  if (typeof value === 'string') { budget.size += value.length; return; }
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
  if (typeof value !== 'object' || Object.keys(value).length > 100000) throw new Error('Invalid IPC payload.');
  for (const [key, child] of Object.entries(value)) {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('Invalid IPC payload key.');
    budget.size += key.length;
    assertPayload(child, depth + 1, budget);
  }
  if (budget.size > 8 * 1024 * 1024) throw new Error('Invalid IPC payload size.');
}

function validateIpcArguments(channel, args) {
  assertPayload(args);
  let schema;
  if (channel === 'backend:invoke') {
    const [method, methodArgs] = args;
    if (typeof method !== 'string' || !Object.hasOwn(BACKEND_METHODS, method) || !Object.hasOwn(schemas, method)) {
      throw new Error('Unsupported backend method.');
    }
    if (args.length !== 2 || !Array.isArray(methodArgs)) throw new Error('Invalid backend arguments.');
    schema = schemas[method];
    args = methodArgs;
  } else {
    schema = {
      'media:pick': [optional(object)],
      'media:archive': [list, optional(object), optional(object)],
      'media:finalize-archive-move': [string],
      'archive:select-directory': [optional(string)],
      'archive:get-info': [optional(object)], 'archive:clear': [optional(object)]
    }[channel];
  }
  if (!schema || args.length > schema.length || !schema.every((check, index) => check(args[index]))) {
    throw new Error('Invalid IPC arguments.');
  }
}

function mediaReferences(state) {
  const paths = [];
  for (const item of state?.queueItems || []) {
    for (const key of ['mediaPath', 'finalMediaPath']) if (item[key]) paths.push(item[key]);
    for (const key of ['mediaPaths', 'finalMediaPaths']) if (Array.isArray(item[key])) paths.push(...item[key]);
  }
  return paths;
}

function createAssetAccess() {
  const selectedMedia = new Map();
  const selectedDirectories = new Map();
  const backupPaths = new Set();
  const resolve = (file) => {
    if (!string(file) || !path.isAbsolute(file) || file.includes('\0')) throw new Error('Invalid asset path.');
    return path.resolve(file);
  };
  async function grantMedia(files) {
    for (const file of files) selectedMedia.set(resolve(file), await fs.promises.realpath(file));
  }
  async function assertMedia(files, persisted) {
    const references = new Set(mediaReferences(persisted).map(resolve));
    for (const file of files) {
      const resolved = resolve(file);
      if (references.has(resolved)) continue;
      if (!selectedMedia.has(resolved) || selectedMedia.get(resolved) !== await fs.promises.realpath(resolved).catch(() => '')) {
        throw new Error('Media was not selected in Omelette. Choose the file again.');
      }
    }
  }
  async function grantDirectory(directory) {
    selectedDirectories.set(resolve(directory), await fs.promises.realpath(directory));
  }
  async function assertDirectory(directory, persisted, basicDirectory) {
    if (!directory) return;
    const resolved = resolve(directory);
    const old = persisted?.settings?.archive || {};
    if ([old.customDirectory, old.directory, basicDirectory].filter(Boolean).some((file) => resolve(file) === resolved)) return;
    if (!selectedDirectories.has(resolved) || selectedDirectories.get(resolved) !== await fs.promises.realpath(resolved).catch(() => '')) {
      throw new Error('Archive directory was not selected in Omelette. Choose the folder again.');
    }
  }
  return { grantMedia, assertMedia, grantDirectory, assertDirectory,
    grantBackup: (file) => backupPaths.add(resolve(file)),
    assertBackup: (file) => { if (file && !backupPaths.has(resolve(file))) throw new Error('Backup was not selected in Omelette.'); }
  };
}

module.exports = { assertTrustedSender, validateIpcArguments, createAssetAccess, mediaReferences, isAllowedDocument, isSafeExternalUrl };
