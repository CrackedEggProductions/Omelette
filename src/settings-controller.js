(function attachSettingsController(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteSettingsController = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSettingsControllerApi() {
  const PAGE_STATUS_RETRY_DELAY_MS = 5_000;

  function createSettingsController(dependencies) {
    const {
      archiveController,
      archiveUi,
      elements,
      persist,
      render,
      renderArchivePanel,
      renderPageStatusBanner,
      state,
      windowObject = typeof window !== 'undefined' ? window : {}
    } = dependencies;
    const setTimeoutFn = typeof windowObject.setTimeout === 'function'
      ? windowObject.setTimeout.bind(windowObject)
      : null;
    const clearTimeoutFn = typeof windowObject.clearTimeout === 'function'
      ? windowObject.clearTimeout.bind(windowObject)
      : null;
    let pageStatusRetryTimer = null;

    function escapeHtml(value) {
      return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function ensureOnboardingWizardState() {
      if (!state.onboardingWizard || typeof state.onboardingWizard !== 'object') {
        state.onboardingWizard = {
          availablePages: [],
          selectedPageIds: [],
          defaultPageId: '',
          statuses: [],
          diagnostics: null
        };
      }
      return state.onboardingWizard;
    }

    function syncOnboardingWizard(pages = [], statuses = []) {
      const wizard = ensureOnboardingWizardState();
      const nextPages = Array.isArray(pages) ? pages.map((page) => ({ ...page })) : [];
      const previousSelectedIds = new Set(Array.isArray(wizard.selectedPageIds) ? wizard.selectedPageIds : []);
      wizard.availablePages = nextPages;
      wizard.statuses = Array.isArray(statuses) ? statuses.map((status) => ({ ...status })) : wizard.statuses || [];
      wizard.selectedPageIds = nextPages
        .filter((page) => previousSelectedIds.size ? previousSelectedIds.has(page.id) : true)
        .map((page) => page.id);
      if (!wizard.selectedPageIds.length && nextPages.length) {
        wizard.selectedPageIds = nextPages.map((page) => page.id);
      }
      wizard.defaultPageId = wizard.selectedPageIds.includes(wizard.defaultPageId)
        ? wizard.defaultPageId
        : wizard.selectedPageIds.includes(state.data.settings.defaultPageId)
          ? state.data.settings.defaultPageId
          : wizard.selectedPageIds[0] || '';
      return wizard;
    }

    function setBannerStatusMessage(message) {
      if (elements.bannerStatusMessage) {
        elements.bannerStatusMessage.textContent = message;
      }
    }

    function renderOnboardingDiagnostics() {
      const wizard = ensureOnboardingWizardState();
      const diagnostics = wizard.diagnostics;
      if (!elements.onboardingDiagnosticsBody) {
        return;
      }
      if (!diagnostics) {
        elements.onboardingDiagnosticsBody.textContent = 'No diagnostics loaded yet.';
        return;
      }
      const expiresAt = diagnostics.userTokenExpiresAt
        ? new Date(diagnostics.userTokenExpiresAt).toLocaleString()
        : 'Unknown';
      const scopes = Array.isArray(diagnostics.grantedScopes) && diagnostics.grantedScopes.length
        ? diagnostics.grantedScopes.join(', ')
        : 'None recorded';
      elements.onboardingDiagnosticsBody.innerHTML = [
        `App configured: ${diagnostics.appConfigured ? 'Yes' : 'No'}`,
        `User token: ${diagnostics.hasUserToken ? `${diagnostics.userTokenIsLongLived ? 'Long-lived' : 'Short-lived'} (${escapeHtml(diagnostics.userTokenStatusLabel || 'Unknown')})` : 'Missing'}`,
        `Token expiry: ${escapeHtml(expiresAt)}`,
        `Granted scopes: ${escapeHtml(scopes)}`,
        `Secret storage: ${escapeHtml(diagnostics.storageMode || 'Unknown')}`,
        `Hosted Page webhooks: ${escapeHtml(String(diagnostics.webhookSubscriptionCount || 0))}/${escapeHtml(String(diagnostics.webhookSubscriptionTotal || 0))}${diagnostics.webhookFallbackRequired ? ' (polling fallback active)' : ''}`,
        `Connected Pages: ${escapeHtml(String(diagnostics.pageCount || 0))}`,
        `Default Page: ${escapeHtml(diagnostics.defaultPageId || 'Not selected')}`,
        diagnostics.lastOnboardingError ? `Last onboarding issue: ${escapeHtml(diagnostics.lastOnboardingError)}` : ''
      ].map((line) => `<div>${line}</div>`).join('');
    }

    function renderOnboardingWizard() {
      const wizard = ensureOnboardingWizardState();
      if ((!Array.isArray(wizard.availablePages) || wizard.availablePages.length === 0) && Array.isArray(state.data.settings.pages) && state.data.settings.pages.length) {
        syncOnboardingWizard(state.data.settings.pages, wizard.statuses || []);
      }
      const configured = typeof wizard.diagnostics?.appConfigured === 'boolean'
        ? wizard.diagnostics.appConfigured
        : Boolean(state.data.settings.appId);
      const hasPages = wizard.availablePages.length > 0;
      const verifiedPages = (wizard.statuses || []).filter((status) => status.ok).length;
      const needsReconnect = Boolean(wizard.diagnostics?.needsReconnect);
      if (elements.onboardingStatus && !elements.onboardingStatus.textContent) {
        elements.onboardingStatus.textContent = hasPages
          ? `${wizard.availablePages.length} Page(s) available for onboarding.`
          : 'Meta onboarding not started.';
      }
      if (elements.startOnboardingButton) {
        elements.startOnboardingButton.textContent = needsReconnect
          ? 'Reconnect Meta'
          : hasPages
            ? 'Manage Meta Connection'
            : 'Connect to Facebook';
      }
      if (elements.retestOnboardingButton) {
        elements.retestOnboardingButton.style.display = hasPages ? '' : 'none';
      }
      if (elements.refreshOnboardingPagesButton) {
        elements.refreshOnboardingPagesButton.style.display = hasPages ? '' : 'none';
      }
      if (elements.onboardingWizardSummary) {
        if (needsReconnect) {
          elements.onboardingWizardSummary.textContent = 'Meta needs to be reconnected before Omelette can trust the stored tokens. Reconnect in the browser, then retest.';
        } else {
          elements.onboardingWizardSummary.textContent = 'Connect Facebook in the browser, choose your Pages, and finish the connection. Omelette keeps app credentials and tokens under the hood.';
        }
      }
      if (elements.onboardingStepList) {
        const steps = [
          {
            title: '1. Open Meta Login',
            body: configured ? 'Omelette is ready to open the Meta browser flow.' : 'This install does not currently have the internal Meta app credentials it needs.',
            complete: configured,
            active: !configured
          },
          {
            title: '2. Connect In Browser',
            body: needsReconnect
              ? 'Reconnect Meta in the browser to refresh invalid or expired access.'
              : hasPages
                ? 'Meta login completed and Omelette fetched your available Pages.'
                : 'Run Meta onboarding to launch Facebook Login in the browser.',
            complete: hasPages && !needsReconnect,
            active: configured && (!hasPages || needsReconnect)
          },
          {
            title: '3. Choose Pages',
            body: hasPages ? `${wizard.selectedPageIds.length} Page(s) currently selected for this Omelette install.` : 'Page selection becomes available after the browser flow returns.',
            complete: hasPages && wizard.selectedPageIds.length > 0,
            active: hasPages && wizard.selectedPageIds.length === 0
          },
          {
            title: '4. Verify Connection',
            body: verifiedPages
              ? `${verifiedPages}/${wizard.availablePages.length} selected Page(s) validated successfully.`
              : (needsReconnect
                  ? 'Reconnect Meta, then retest the selected Page tokens.'
                  : 'Use Finish Onboarding or Test Pages to validate the selected Page tokens.'),
            complete: verifiedPages > 0,
            active: hasPages && wizard.selectedPageIds.length > 0 && verifiedPages === 0
          }
        ];
        elements.onboardingStepList.className = 'step-list';
        elements.onboardingStepList.innerHTML = steps.map((step) => `
          <div class="step-item${step.complete ? ' is-complete' : ''}${step.active ? ' is-active' : ''}">
            <strong>${escapeHtml(step.title)}</strong>
            <span>${escapeHtml(step.body)}</span>
          </div>
        `).join('');
      }
      if (elements.onboardingPageSelection) {
        elements.onboardingPageSelection.classList.toggle('hidden', !hasPages);
      }
      if (elements.onboardingPageList) {
        const statusByPageId = new Map((wizard.statuses || []).map((status) => [status.pageId, status]));
        elements.onboardingPageList.innerHTML = hasPages
          ? wizard.availablePages.map((page) => {
              const isSelected = wizard.selectedPageIds.includes(page.id);
              const isDefault = wizard.defaultPageId === page.id;
              const status = statusByPageId.get(page.id);
              const statusLabel = status
                ? `${status.ok ? 'Connected' : status.transient ? 'Retrying' : status.reconnectRequired ? 'Reconnect required' : 'Needs attention'}: ${status.message}`
                : 'Not tested yet.';
              return `
                <label class="onboarding-page-row">
                  <input type="checkbox" data-onboarding-page-id="${escapeHtml(page.id)}" ${isSelected ? 'checked' : ''} />
                  <input type="radio" name="onboarding-default-page" data-onboarding-default-page-id="${escapeHtml(page.id)}" ${isDefault ? 'checked' : ''} ${isSelected ? '' : 'disabled'} />
                  <span>
                    <strong>${escapeHtml(page.name)}</strong>
                    <span class="muted">${escapeHtml(statusLabel)}</span>
                  </span>
                </label>
              `;
            }).join('')
          : '<div class="muted">No Pages loaded yet. Run Meta onboarding to fetch available Pages.</div>';
      }
      renderOnboardingDiagnostics();
    }

    function onOnboardingWizardChange(event) {
      const target = event?.target;
      const wizard = ensureOnboardingWizardState();
      if (!target) {
        return;
      }
      const pageId = target.dataset?.onboardingPageId;
      if (pageId) {
        const nextSelectedIds = new Set(wizard.selectedPageIds || []);
        if (target.checked) {
          nextSelectedIds.add(pageId);
        } else {
          nextSelectedIds.delete(pageId);
        }
        wizard.selectedPageIds = wizard.availablePages
          .map((page) => page.id)
          .filter((id) => nextSelectedIds.has(id));
        if (!wizard.selectedPageIds.includes(wizard.defaultPageId)) {
          wizard.defaultPageId = wizard.selectedPageIds[0] || '';
        }
        renderOnboardingWizard();
        return;
      }
      const defaultPageId = target.dataset?.onboardingDefaultPageId;
      if (defaultPageId) {
        wizard.defaultPageId = defaultPageId;
        renderOnboardingWizard();
      }
    }

    function clearPageStatusRetry() {
      if (pageStatusRetryTimer !== null && clearTimeoutFn) {
        clearTimeoutFn(pageStatusRetryTimer);
      }
      pageStatusRetryTimer = null;
    }

    function schedulePageStatusRetry() {
      if (!setTimeoutFn || pageStatusRetryTimer !== null) {
        return;
      }
      pageStatusRetryTimer = setTimeoutFn(() => {
        pageStatusRetryTimer = null;
        refreshPageStatuses().catch(() => {});
      }, PAGE_STATUS_RETRY_DELAY_MS);
    }

    async function refreshPageStatuses() {
      let snapshot = null;
      try {
        snapshot = await windowObject.schedulerApi.testAllConnections();
        const { results, pages } = snapshot;
        const displayResults = results.map((result) => {
          const previous = state.pageStatuses.get(result.pageId);
          if (!result.transient || !previous?.ok) {
            return result;
          }
          return {
            ...previous,
            transient: true,
            stale: true,
            message: `Last validated successfully. ${result.message}`
          };
        });
        state.pageStatuses = new Map(displayResults.map((result) => [result.pageId, result]));
        syncOnboardingWizard(pages, displayResults);
        if (Array.isArray(pages)) {
          state.data.settings.pages = pages;
          if (!state.data.settings.defaultPageId && pages.length > 0) {
            state.data.settings.defaultPageId = pages[0].id;
          }
        }
        if (results.some((result) => result.transient)) {
          schedulePageStatusRetry();
        } else {
          clearPageStatusRetry();
        }
      } catch {
        state.pageStatuses = new Map();
        setBannerStatusMessage('Connection test could not run.');
        schedulePageStatusRetry();
      }
      renderPageStatusBanner();
      renderOnboardingWizard();
      render();
      return snapshot;
    }

    async function loadOnboardingDiagnostics() {
      try {
        ensureOnboardingWizardState().diagnostics = await windowObject.schedulerApi.onboarding.getDiagnostics();
      } catch {
        ensureOnboardingWizardState().diagnostics = null;
      }
      renderOnboardingWizard();
    }

    function warnAboutWebhookSubscriptions() {
      const diagnostics = ensureOnboardingWizardState().diagnostics;
      if (diagnostics?.webhookFallbackRequired) {
        const failedCount = diagnostics.webhookSubscriptionTotal - diagnostics.webhookSubscriptionCount;
        elements.onboardingStatus.textContent += ` ${failedCount} Page webhook subscription(s) failed. Reconnect Facebook to grant Page permissions, then finish onboarding again.`;
      }
    }

    async function loadOnboardingConfig() {
      try {
        const config = await windowObject.schedulerApi.onboarding.getConfig();
        state.data.settings.appId = config?.appId || state.data.settings.appId || '';
        state.data.settings.redirectUri = config?.redirectUri || state.data.settings.redirectUri || '';
        state.data.settings.hostedPublishingEnabled = config?.hostedPublishingEnabled === true;
        if (elements.settingsHostedPublishingEnabled) {
          elements.settingsHostedPublishingEnabled.checked = config?.hostedPublishingEnabled === true;
          elements.settingsHostedPublishingEnabled.disabled = config?.hostedPublishingReady !== true && config?.hostedPublishingEnabled !== true;
        }
        if (elements.hostedPublishingStatus) {
          elements.hostedPublishingStatus.textContent = config?.hostedPublishingEnabled
            ? 'Enabled for newly created posts. Existing queue items remain local.'
            : config?.hostedPublishingReady
              ? 'Ready but disabled. Existing queue items remain local.'
              : 'Disabled until hosted Meta onboarding is complete.';
        }
      } catch {}
      renderOnboardingWizard();
    }

    async function onHostedPublishingToggle() {
      if (!elements.settingsHostedPublishingEnabled) return;
      const enabled = elements.settingsHostedPublishingEnabled.checked;
      elements.settingsHostedPublishingEnabled.disabled = true;
      if (elements.hostedPublishingStatus) {
        elements.hostedPublishingStatus.textContent = enabled ? 'Enabling cloud handoffs...' : 'Disabling new cloud handoffs...';
      }
      try {
        const config = await windowObject.schedulerApi.onboarding.setHostedPublishingEnabled(enabled);
        state.data.settings.hostedPublishingEnabled = config?.hostedPublishingEnabled === true;
        elements.settingsHostedPublishingEnabled.checked = state.data.settings.hostedPublishingEnabled;
        if (elements.hostedPublishingStatus) {
          elements.hostedPublishingStatus.textContent = state.data.settings.hostedPublishingEnabled
            ? 'Enabled for newly created posts. Existing queue items remain local.'
            : 'Disabled. Existing queue items remain local.';
        }
      } catch (error) {
        elements.settingsHostedPublishingEnabled.checked = false;
        state.data.settings.hostedPublishingEnabled = false;
        if (elements.hostedPublishingStatus) elements.hostedPublishingStatus.textContent = error?.message || 'Cloud publishing could not be changed.';
      } finally {
        elements.settingsHostedPublishingEnabled.disabled = false;
      }
    }

    async function submitSettings(event) {
      event.preventDefault();
      await persist();
      elements.connectionStatus.textContent = 'Settings refreshed.';
      await loadOnboardingConfig();
      await loadOnboardingDiagnostics();
      await refreshPageStatuses();
    }

    async function testConnection() {
      await persist();
      elements.connectionStatus.textContent = 'Testing Pages...';
      setBannerStatusMessage('Testing Pages...');
      const statusSnapshot = await windowObject.schedulerApi.testAllConnections().catch(() => ({ mode: '' }));
      await refreshPageStatuses();
      const summary = [...state.pageStatuses.values()].filter((item) => item.ok).length;
      elements.connectionStatus.textContent = `${summary}/${state.data.settings.pages.length} Pages connected.`;
      setBannerStatusMessage(`${summary}/${state.data.settings.pages.length} Pages connected. Hover a page dot for details.`);
    }

    async function startOnboarding() {
      elements.onboardingStatus.textContent = 'Running Meta onboarding wizard...';
      try {
        const result = await windowObject.schedulerApi.onboarding.startWizard({});
        if (result?.ok) {
          syncOnboardingWizard(result.pages || [], result.statuses || []);
          state.onboardingRequired = false;
          ensureOnboardingWizardState().diagnostics = result.diagnostics || ensureOnboardingWizardState().diagnostics;
          elements.onboardingStatus.textContent = `Browser onboarding captured ${result.pages?.length || 0} Page(s). Review the list below and finish onboarding.`;
          renderOnboardingWizard();
          await refreshPageStatuses();
          await loadOnboardingDiagnostics();
          warnAboutWebhookSubscriptions();
          await loadOnboardingConfig();
          await persist();
        } else {
          elements.onboardingStatus.textContent = result?.message || 'Onboarding wizard did not complete.';
        }
      } catch (error) {
        elements.onboardingStatus.textContent = error?.message || 'Onboarding wizard failed.';
      }
    }

    async function refreshOnboardingPages() {
      elements.onboardingStatus.textContent = 'Refreshing available Pages...';
      try {
        const pages = await windowObject.schedulerApi.onboarding.fetchPages();
        syncOnboardingWizard(pages || [], []);
        renderOnboardingWizard();
        elements.onboardingStatus.textContent = pages?.length
          ? `Loaded ${pages.length} available Page(s).`
          : 'No Pages were returned for this account.';
        await loadOnboardingDiagnostics();
      } catch (error) {
        elements.onboardingStatus.textContent = error?.message || 'Could not refresh Pages.';
      }
    }

    async function saveOnboardingSelection() {
      const wizard = ensureOnboardingWizardState();
      if (!wizard.selectedPageIds.length) {
        elements.onboardingStatus.textContent = 'Select at least one Page to finish onboarding.';
        return;
      }
      elements.onboardingStatus.textContent = 'Saving selected Pages...';
      try {
        const result = await windowObject.schedulerApi.onboarding.saveSelection({
          pageIds: wizard.selectedPageIds,
          defaultPageId: wizard.defaultPageId
        });
        if (!result?.ok) {
          elements.onboardingStatus.textContent = result?.message || 'Could not save the selected Pages.';
          return;
        }
        syncOnboardingWizard(result.pages || [], result.statuses || []);
        state.onboardingRequired = false;
        renderOnboardingWizard();
        elements.onboardingStatus.textContent = `Onboarding finished with ${result.pages?.length || 0} selected Page(s).`;
        await refreshPageStatuses();
        await loadOnboardingDiagnostics();
        warnAboutWebhookSubscriptions();
        await loadOnboardingConfig();
        await persist();
      } catch (error) {
        elements.onboardingStatus.textContent = error?.message || 'Could not save the selected Pages.';
      }
    }

    return {
      onOnboardingWizardChange,
      onHostedPublishingToggle,
      loadOnboardingConfig,
      loadOnboardingDiagnostics,
      refreshOnboardingPages,
      refreshPageStatuses,
      renderOnboardingWizard,
      saveOnboardingSelection,
      startOnboarding,
      submitSettings,
      testConnection
    };
  }

  return {
    createSettingsController
  };
});
