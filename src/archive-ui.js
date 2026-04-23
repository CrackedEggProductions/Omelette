(function attachArchiveUi(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteArchiveUI = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createArchiveUiApi() {
  function formatBytes(totalBytes) {
    const value = Number(totalBytes) || 0;
    if (value < 1024) {
      return `${value} B`;
    }
    const units = ['KB', 'MB', 'GB', 'TB'];
    let size = value / 1024;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex += 1;
    }
    return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[unitIndex]}`;
  }

  function serializeArchiveSettings(values = {}, previousArchive = {}) {
    const autoClearDays = Math.max(0, Number(values.autoClearDays) || 0);
    return {
      ...(previousArchive || {}),
      enabled: values.enabled === undefined ? Boolean(previousArchive?.enabled) : Boolean(values.enabled),
      profile: 'advanced',
      transferMode: values.transferMode === 'move' ? 'move' : 'copy',
      customDirectory: String(values.directory || '').trim(),
      autoClearDays,
      lastAutoClearAt: String(previousArchive?.lastAutoClearAt || '').trim()
    };
  }

  function createArchiveUi(dependencies) {
    const {
      elements,
      getArchiveSettings,
      state,
      requestFrame = (callback) => callback()
    } = dependencies;

    function renderSettingsState() {
      if (!elements.settingsArchiveTransferMode || !elements.settingsArchiveDirectory || !elements.settingsArchiveAutoClearDays) {
        return;
      }
      const archiveSettings = getArchiveSettings();
      elements.settingsArchiveTransferMode.value = archiveSettings.transferMode === 'move' ? 'move' : 'copy';
      elements.settingsArchiveDirectory.value = archiveSettings.customDirectory || '';
      elements.settingsArchiveAutoClearDays.value = String(Number(archiveSettings.autoClearDays) || 0);
    }

    function renderModalState() {}

    function setModalStatus(message) {
      if (elements.archiveSettingsStatus) {
        elements.archiveSettingsStatus.textContent = String(message || '').trim();
      }
    }

    function openSettings() {
      const archive = getArchiveSettings();
      elements.archiveSettingsTransferMode.value = archive.transferMode;
      elements.archiveSettingsDirectory.value = archive.customDirectory;
      elements.archiveSettingsAutoClearDays.value = String(archive.autoClearDays || 0);
      elements.archiveSettingsModal.classList.remove('hidden');
      requestFrame(() => {
        elements.archiveSettingsTransferMode?.focus();
      });
    }

    function closeSettings() {
      elements.archiveSettingsModal.classList.add('hidden');
    }

    function readSettingsFormArchive() {
      if (!elements.settingsArchiveTransferMode || !elements.settingsArchiveDirectory || !elements.settingsArchiveAutoClearDays) {
        return {
          ...state.data.settings.archive
        };
      }
      return serializeArchiveSettings({
        enabled: state.data.settings.archive?.enabled,
        transferMode: elements.settingsArchiveTransferMode.value,
        directory: elements.settingsArchiveDirectory.value,
        autoClearDays: elements.settingsArchiveAutoClearDays.value
      }, state.data.settings.archive);
    }

    function readModalArchive() {
      return serializeArchiveSettings({
        enabled: state.data.settings.archive?.enabled,
        transferMode: elements.archiveSettingsTransferMode.value,
        directory: elements.archiveSettingsDirectory.value,
        autoClearDays: elements.archiveSettingsAutoClearDays.value
      }, state.data.settings.archive);
    }

    function renderPanel() {
      const archiveSettings = getArchiveSettings();
      const archiveInfo = {
        ...state.archiveInfo,
        enabled: archiveSettings.enabled,
        profile: archiveSettings.profile,
        mode: archiveSettings.transferMode,
        autoClearDays: archiveSettings.autoClearDays
      };
      elements.archiveEnableButton.textContent = archiveSettings.enabled ? 'Enabled' : 'Enable';
      elements.archiveDisableButton.textContent = archiveSettings.enabled ? 'Disable' : 'Disabled';
      elements.archiveEnableButton.classList.toggle('is-enabled', archiveSettings.enabled);
      elements.archiveEnableButton.classList.toggle('is-soft-enabled', !archiveSettings.enabled);
      elements.archiveDisableButton.classList.toggle('is-danger', !archiveSettings.enabled);
      elements.archiveDisableButton.classList.toggle('is-soft-danger', archiveSettings.enabled);
      elements.archiveClearButton.disabled = !archiveSettings.enabled;
      elements.archiveDirectory.textContent = archiveSettings.enabled ? 'Archive enabled' : 'Archive disabled';
      elements.archiveFileCount.textContent = `${archiveInfo.fileCount || 0} file${archiveInfo.fileCount === 1 ? '' : 's'}`;
      elements.archiveSize.textContent = formatBytes(archiveInfo.totalBytes || 0);
    }

    function bindControls(handlers) {
      const {
        onEnable,
        onDisable,
        onOpenSettings,
        onCloseSettings,
        onSaveSettings,
        onChooseDirectoryFromModal,
        onSettingsEnabledChange,
        onClearArchive
      } = handlers;

      if (elements.archiveEnableButton && elements.archiveEnableButton.dataset.bound !== 'true') {
        elements.archiveEnableButton.dataset.bound = 'true';
        elements.archiveEnableButton.addEventListener('click', () => {
          onEnable().catch((error) => {
            console.error('Archive enable failed', error);
          });
        });
      }
      if (elements.archiveDisableButton && elements.archiveDisableButton.dataset.bound !== 'true') {
        elements.archiveDisableButton.dataset.bound = 'true';
        elements.archiveDisableButton.addEventListener('click', () => {
          onDisable().catch((error) => {
            console.error('Archive disable failed', error);
          });
        });
      }
      if (elements.archiveSettingsButton && elements.archiveSettingsButton.dataset.bound !== 'true') {
        elements.archiveSettingsButton.dataset.bound = 'true';
        elements.archiveSettingsButton.addEventListener('click', onOpenSettings);
      }
      if (elements.closeArchiveSettingsButton && elements.closeArchiveSettingsButton.dataset.bound !== 'true') {
        elements.closeArchiveSettingsButton.dataset.bound = 'true';
        elements.closeArchiveSettingsButton.addEventListener('click', onCloseSettings);
      }
      if (elements.archiveSettingsSaveButton && elements.archiveSettingsSaveButton.dataset.bound !== 'true') {
        elements.archiveSettingsSaveButton.dataset.bound = 'true';
        elements.archiveSettingsSaveButton.addEventListener('click', () => {
          onSaveSettings().catch((error) => {
            console.error('Archive settings save failed', error);
          });
        });
      }
      if (elements.archiveSettingsChooseDirectory && elements.archiveSettingsChooseDirectory.dataset.bound !== 'true') {
        elements.archiveSettingsChooseDirectory.dataset.bound = 'true';
        elements.archiveSettingsChooseDirectory.addEventListener('click', () => {
          onChooseDirectoryFromModal().catch((error) => {
            console.error('Archive directory choose failed', error);
          });
        });
      }
      if (elements.archiveSettingsDirectory && elements.archiveSettingsDirectory.dataset.bound !== 'true') {
        elements.archiveSettingsDirectory.dataset.bound = 'true';
        elements.archiveSettingsDirectory.addEventListener('click', () => {
          onChooseDirectoryFromModal().catch((error) => {
            console.error('Archive directory input choose failed', error);
          });
        });
      }
      if (elements.archiveSettingsChooseRow && elements.archiveSettingsChooseRow.dataset.bound !== 'true') {
        elements.archiveSettingsChooseRow.dataset.bound = 'true';
        elements.archiveSettingsChooseRow.addEventListener('dblclick', () => {
          onChooseDirectoryFromModal().catch((error) => {
            console.error('Archive directory row choose failed', error);
          });
        });
      }
      if (elements.archiveClearButton && elements.archiveClearButton.dataset.bound !== 'true') {
        elements.archiveClearButton.dataset.bound = 'true';
        elements.archiveClearButton.addEventListener('click', () => {
          onClearArchive().catch((error) => {
            console.error('Archive clear failed', error);
          });
        });
      }
    }

    return {
      bindControls,
      closeSettings,
      openSettings,
      readModalArchive,
      readSettingsFormArchive,
      renderModalState,
      renderPanel,
      renderSettingsState,
      setModalStatus
    };
  }

  return {
    createArchiveUi,
    formatBytes,
    serializeArchiveSettings
  };
});
