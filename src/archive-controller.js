(function attachArchiveController(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteArchiveController = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createArchiveControllerApi() {
  function createArchiveController(dependencies) {
    const {
      archiveUi,
      elements,
      getArchiveSettings,
      persist,
      render,
      renderArchivePanel,
      renderSettings,
      setStatusMessage,
      state,
      windowObject = typeof window !== 'undefined' ? window : {}
    } = dependencies;

    function getBridge() {
      const api = windowObject.schedulerApi || {};
      const directArchiveApi = windowObject.archiveApi || {};
      return {
        selectDirectory: directArchiveApi.selectDirectory || api.archive?.selectDirectory || api.selectArchiveDirectory,
        getInfo: directArchiveApi.getInfo || api.archive?.getInfo || api.getArchiveInfo,
        clear: directArchiveApi.clear || api.archive?.clear || api.clearArchive
      };
    }

    function describeBridge() {
      const api = windowObject.schedulerApi || {};
      const directArchiveApi = windowObject.archiveApi || {};
      const schedulerKeys = Object.keys(api).sort();
      const archiveKeys = Object.keys(directArchiveApi).sort();
      return `schedulerApi keys: ${schedulerKeys.join(', ') || '(none)'} | archiveApi keys: ${archiveKeys.join(', ') || '(none)'}`;
    }

    async function refreshInfo() {
      try {
        const archiveBridge = getBridge();
        if (typeof archiveBridge.getInfo !== 'function') {
          throw new Error(`Archive tools are not available in this build. ${describeBridge()}`);
        }
        syncInfo(await archiveBridge.getInfo(getArchiveSettings()), true);
      } catch {
        const archiveSettings = getArchiveSettings();
        state.archiveInfo = {
          ...archiveSettings,
          mode: archiveSettings.transferMode,
          directory: archiveSettings.customDirectory,
          fileCount: 0,
          totalBytes: 0
        };
      }
    }

    function syncInfo(archiveInfo, persistLater = false) {
      if (!archiveInfo) {
        return;
      }
      state.archiveInfo = archiveInfo;
      if (archiveInfo.lastAutoClearAt && archiveInfo.lastAutoClearAt !== state.data.settings.archive?.lastAutoClearAt) {
        state.data.settings.archive = {
          ...(state.data.settings.archive || {}),
          lastAutoClearAt: archiveInfo.lastAutoClearAt
        };
        if (persistLater) {
          persist().catch(() => {});
        }
      }
    }

    async function chooseDirectoryForInput(config) {
      const {
        currentValue,
        onCanceled,
        onError,
        onSelected,
        setValue
      } = config;
      try {
        const archiveBridge = getBridge();
        if (typeof archiveBridge.selectDirectory !== 'function') {
          throw new Error(`Archive folder chooser is not available in this build. ${describeBridge()}`);
        }
        const result = await archiveBridge.selectDirectory(String(currentValue || '').trim());
        if (result?.error) {
          onError(result.error);
          return;
        }
        if (result?.canceled) {
          onCanceled();
          return;
        }
        const nextDirectory = result?.directory || '';
        setValue(nextDirectory);
        onSelected(nextDirectory);
      } catch (error) {
        onError(error?.message || 'Archive folder chooser could not be opened.');
      }
    }

    async function chooseSettingsDirectory() {
      setStatusMessage('Opening Archive folder chooser...');
      await chooseDirectoryForInput({
        currentValue: elements.settingsArchiveDirectory.value,
        onCanceled: () => {
          setStatusMessage('Archive folder selection cancelled.');
        },
        onError: (message) => {
          setStatusMessage(message);
        },
        onSelected: () => {
          setStatusMessage('Archive folder selected.');
        },
        setValue: (value) => {
          elements.settingsArchiveDirectory.value = value;
        }
      });
    }

    async function chooseModalDirectory() {
      setStatusMessage('Opening Archive folder chooser...');
      archiveUi.setModalStatus('Opening Archive folder chooser...');
      await chooseDirectoryForInput({
        currentValue: elements.archiveSettingsDirectory.value,
        onCanceled: () => {
          setStatusMessage('Archive folder selection cancelled.');
          archiveUi.setModalStatus('Archive folder selection cancelled.');
        },
        onError: (message) => {
          setStatusMessage(message);
          archiveUi.setModalStatus(message);
        },
        onSelected: (value) => {
          setStatusMessage('Archive folder selected.');
          archiveUi.setModalStatus(`Archive folder selected: ${value}`);
        },
        setValue: (value) => {
          elements.archiveSettingsDirectory.value = value;
        }
      });
    }

    async function applyEnabled(enabled, source = 'panel') {
      const previousEnabled = Boolean(state.data.settings.archive?.enabled);
      const nextEnabled = Boolean(enabled);
      if (previousEnabled === nextEnabled && source !== 'modal-save') {
        renderArchivePanel();
        return;
      }
      state.data.settings.archive = {
        ...getArchiveSettings(),
        ...state.data.settings.archive,
        enabled: nextEnabled,
        profile: "advanced"
      };
      state.archiveInfo = {
        ...state.archiveInfo,
        enabled: nextEnabled
      };
      if (elements.archiveSettingsEnabled) {
        elements.archiveSettingsEnabled.checked = nextEnabled;
      }
      if (elements.settingsArchiveEnabled) {
        elements.settingsArchiveEnabled.checked = nextEnabled;
      }
      renderArchivePanel();
      renderSettings();
      try {
        await persist();
        await refreshInfo();
        renderArchivePanel();
        setStatusMessage(nextEnabled ? 'Archive mode enabled.' : 'Archive mode disabled.');
      } catch (error) {
        state.data.settings.archive = {
          ...state.data.settings.archive,
          enabled: previousEnabled
        };
        state.archiveInfo = {
          ...state.archiveInfo,
          enabled: previousEnabled
        };
        if (elements.archiveSettingsEnabled) {
          elements.archiveSettingsEnabled.checked = previousEnabled;
        }
        if (elements.settingsArchiveEnabled) {
          elements.settingsArchiveEnabled.checked = previousEnabled;
        }
        renderArchivePanel();
        renderSettings();
        throw error;
      }
    }

    async function onSettingsEnabledChange() {
      await applyEnabled(Boolean(elements.archiveSettingsEnabled?.checked), 'modal');
    }

    async function saveSettings() {
      state.data.settings.archive = archiveUi.readModalArchive();
      await persist();
      await refreshInfo();
      renderSettings();
      render();
      archiveUi.closeSettings();
      setStatusMessage('Archive settings saved.');
    }

    async function clearArchive() {
      const archiveSettings = getArchiveSettings();
      if (!archiveSettings.enabled) {
        setStatusMessage('Archive mode is not enabled.');
        return;
      }
      if (!windowObject.confirm('Clear all files from the Archive folder? This will remove archived media files, and any queued posts still pointing at those files may stop working.')) {
        return;
      }
      try {
        const archiveBridge = getBridge();
        if (typeof archiveBridge.clear !== 'function') {
          throw new Error(`Archive clearing is not available in this build. ${describeBridge()}`);
        }
        syncInfo(await archiveBridge.clear(archiveSettings), true);
        renderArchivePanel();
        setStatusMessage('Archive cleared.');
      } catch (error) {
        setStatusMessage(error?.message || 'Archive could not be cleared.');
      }
    }

    return {
      applyEnabled,
      chooseModalDirectory,
      chooseSettingsDirectory,
      clearArchive,
      describeBridge,
      getBridge,
      onDisableFromSidebar: () => applyEnabled(false, 'panel'),
      onEnableFromSidebar: () => applyEnabled(true, 'panel'),
      onSettingsEnabledChange,
      refreshInfo,
      saveSettings,
      syncInfo
    };
  }

  return {
    createArchiveController
  };
});
