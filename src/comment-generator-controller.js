(function attachCommentGeneratorController(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteCommentGeneratorController = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createCommentGeneratorControllerApi() {
  function createCommentGeneratorController(dependencies) {
    const {
      api,
      elements,
      escapeHtml,
      logger = typeof console !== 'undefined' ? console : { error() {} },
      onClose = () => {},
      onOpen = () => {},
      requestFrame = (callback) => callback(),
      state
    } = dependencies;
    let eventsBound = false;

    function renderEntry(bucketId, entry) {
      return `
        <article class="comment-entry-card" data-comment-entry-id="${Number(entry.id) || 0}">
          <div class="row compact-row">
            <strong>${escapeHtml(entry.label || 'Entry')}</strong>
            <button class="button button-secondary" type="button" data-comment-action="remove-entry" data-bucket-id="${Number(bucketId) || 0}" data-entry-id="${Number(entry.id) || 0}">Remove Entry</button>
          </div>
          <textarea rows="4" placeholder="Your text here" data-comment-entry-text="${Number(bucketId) || 0}:${Number(entry.id) || 0}">${escapeHtml(entry.text || '')}</textarea>
        </article>
      `;
    }

    function renderBucket(field, index, totalCount) {
      const includeProbability = Math.max(0, Math.min(100, Number(field?.includeProbability) || 0));
      const entries = Array.isArray(field?.entries) ? field.entries : [];
      return `
        <article class="comment-bucket-card" data-comment-bucket-id="${Number(field.id) || 0}">
          <div class="comment-bucket-grid">
            <label class="comment-bucket-name-field">
              <input type="text" value="${escapeHtml(field.name || '')}" data-comment-bucket-name="${Number(field.id) || 0}" />
            </label>
            <div class="comment-bucket-controls">
              <button class="button button-secondary" type="button" data-comment-action="move-bucket-up" data-bucket-id="${Number(field.id) || 0}" ${index === 0 ? 'disabled' : ''}>Up</button>
              <button class="button button-secondary" type="button" data-comment-action="move-bucket-down" data-bucket-id="${Number(field.id) || 0}" ${index === totalCount - 1 ? 'disabled' : ''}>Down</button>
              <button class="button button-secondary ${field.alwaysInclude ? 'is-enabled' : 'is-danger'}" type="button" data-comment-action="toggle-always" data-bucket-id="${Number(field.id) || 0}">
                Always On
              </button>
              <input class="comment-probability-input" type="number" min="0" max="100" step="1" value="${includeProbability}" data-comment-bucket-probability="${Number(field.id) || 0}" />
              <span class="muted">% of time added to comment</span>
              <button class="button button-secondary" type="button" data-comment-action="remove-bucket" data-bucket-id="${Number(field.id) || 0}">Delete Bucket</button>
            </div>
          </div>
          <div class="comment-entry-list">
            ${entries.length ? entries.map((entry) => renderEntry(field.id, entry)).join('') : '<div class="muted">No entries yet. Add one below.</div>'}
          </div>
          <div class="row compact-row">
            <button class="button button-secondary" type="button" data-comment-action="add-entry" data-bucket-id="${Number(field.id) || 0}">Add Entry</button>
          </div>
        </article>
      `;
    }

    function render() {
      if (!elements.list) {
        return;
      }
      if (!state.commentFields.length) {
        elements.list.innerHTML = '<div class="card"><div class="muted">No buckets yet. Add Bucket to start building your comment generator.</div></div>';
        return;
      }
      elements.list.innerHTML = state.commentFields
        .map((field, index, fields) => renderBucket(field, index, fields.length))
        .join('');
    }

    async function load() {
      try {
        const fields = await api.getFields();
        state.commentFields = Array.isArray(fields) ? fields : [];
      } catch {
        state.commentFields = [];
      }
      render();
    }

    function setStatus(message) {
      if (elements.status) {
        elements.status.textContent = String(message || '').trim() || 'Buckets save automatically as you edit them.';
      }
    }

    function open() {
      onOpen();
      setStatus('');
      elements.modal?.classList.remove('hidden');
      requestFrame(() => {
        elements.list?.querySelector('[data-comment-bucket-name]')?.focus();
      });
    }

    function close() {
      elements.modal?.classList.add('hidden');
      onClose();
    }

    async function addBucket() {
      try {
        const created = await api.addField('', []);
        await load();
        setStatus('Bucket added.');
        requestFrame(() => {
          const input = elements.list?.querySelector(`[data-comment-bucket-name="${Number(created?.id) || 0}"]`);
          input?.focus();
          input?.select();
        });
      } catch (error) {
        logger.error(error);
        setStatus(error?.message || 'Unable to add comment bucket.');
      }
    }

    function parseEntryKey(value) {
      const [bucketIdRaw, entryIdRaw] = String(value || '').split(':');
      return {
        bucketId: Number(bucketIdRaw),
        entryId: Number(entryIdRaw)
      };
    }

    async function onListClick(event) {
      const button = event?.target?.closest?.('[data-comment-action]');
      if (!button) {
        return;
      }
      const action = button.dataset.commentAction;
      const bucketId = Number(button.dataset.bucketId);
      const entryId = Number(button.dataset.entryId);
      try {
        if (action === 'toggle-always' && bucketId) {
          const bucket = state.commentFields.find((entry) => Number(entry.id) === bucketId);
          const nextAlwaysInclude = !bucket?.alwaysInclude;
          await api.updateField(bucketId, {
            alwaysInclude: nextAlwaysInclude,
            includeProbability: 100
          });
          await load();
          setStatus(nextAlwaysInclude ? 'Bucket set to always on.' : 'Bucket no longer forced on.');
          return;
        }
        if (action === 'add-entry' && bucketId) {
          const created = await api.addEntry(bucketId, {});
          await load();
          setStatus('Entry added.');
          requestFrame(() => {
            const input = elements.list?.querySelector(`[data-comment-entry-text="${bucketId}:${Number(created?.id) || 0}"]`);
            input?.focus();
            input?.select();
          });
          return;
        }
        if (action === 'remove-bucket' && bucketId) {
          await api.removeField(bucketId);
          await load();
          setStatus('Bucket removed.');
          return;
        }
        if ((action === 'move-bucket-up' || action === 'move-bucket-down') && bucketId) {
          await api.moveField(bucketId, action === 'move-bucket-up' ? -1 : 1);
          await load();
          setStatus('Bucket order updated.');
          return;
        }
        if (action === 'remove-entry' && bucketId && entryId) {
          await api.removeEntry(bucketId, entryId);
          await load();
          setStatus('Entry removed.');
        }
      } catch (error) {
        logger.error(error);
        setStatus(error?.message || 'Comment Generator change failed.');
      }
    }

    async function onListChange(event) {
      const target = event?.target;
      if (!target?.matches) {
        return;
      }
      try {
        if (target.matches('[data-comment-bucket-name]')) {
          const bucketId = Number(target.dataset.commentBucketName);
          await api.updateField(bucketId, { name: target.value });
          await load();
          setStatus('Bucket name saved.');
          return;
        }
        if (target.matches('[data-comment-bucket-probability]')) {
          const bucketId = Number(target.dataset.commentBucketProbability);
          const includeProbability = Math.max(0, Math.min(100, Number(target.value) || 0));
          await api.updateField(bucketId, { includeProbability });
          await load();
          setStatus(`Bucket include chance set to ${includeProbability}%.`);
          return;
        }
        if (target.matches('[data-comment-entry-text]')) {
          const { bucketId, entryId } = parseEntryKey(target.dataset.commentEntryText);
          await api.updateEntry(bucketId, entryId, { text: target.value });
          await load();
          setStatus('Entry text saved.');
        }
      } catch (error) {
        logger.error(error);
        setStatus(error?.message || 'Comment Generator change failed.');
      }
    }

    function bindEvents() {
      if (eventsBound) {
        return;
      }
      eventsBound = true;
      elements.toolbarButton?.addEventListener('click', open);
      elements.openSettingsButton?.addEventListener('click', open);
      elements.addBucketButton?.addEventListener('click', addBucket);
      elements.closeButton?.addEventListener('click', close);
      elements.list?.addEventListener('click', onListClick);
      elements.list?.addEventListener('change', onListChange);
    }

    return {
      addBucket,
      bindEvents,
      close,
      load,
      onListChange,
      onListClick,
      open,
      render,
      setStatus
    };
  }

  return {
    createCommentGeneratorController
  };
});
