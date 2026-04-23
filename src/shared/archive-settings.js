(function attachArchiveSettings(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteArchiveSettings = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createArchiveSettingsApi() {
  function createDefaultArchiveSettings() {
    return {
      enabled: false,
      profile: 'advanced',
      transferMode: 'copy',
      customDirectory: '',
      autoClearDays: 0,
      lastAutoClearAt: ''
    };
  }

  function normalizeArchiveSettings(rawArchive = {}) {
    const source = rawArchive && typeof rawArchive === 'object' ? rawArchive : {};
    const defaults = createDefaultArchiveSettings();
    const archive = {
      ...defaults,
      ...source
    };
    const customDirectory = String(archive.customDirectory || archive.directory || '').trim();
    const autoClearDaysRaw = Number(archive.autoClearDays);

    return {
      enabled: Boolean(archive.enabled),
      profile: 'advanced',
      transferMode: archive.transferMode === 'move' || archive.mode === 'move'
        ? 'move'
        : 'copy',
      customDirectory,
      autoClearDays: Number.isFinite(autoClearDaysRaw) && autoClearDaysRaw > 0
        ? Math.floor(autoClearDaysRaw)
        : 0,
      lastAutoClearAt: String(archive.lastAutoClearAt || '').trim()
    };
  }

  function buildArchiveRuntimeSettings(rawArchive = {}, basicDirectory = '') {
    const normalized = normalizeArchiveSettings(rawArchive);
    const fallbackDirectory = String(basicDirectory || '').trim();
    return {
      ...normalized,
      mode: normalized.transferMode,
      directory: normalized.customDirectory || fallbackDirectory
    };
  }

  return {
    buildArchiveRuntimeSettings,
    createDefaultArchiveSettings,
    normalizeArchiveSettings
  };
});
