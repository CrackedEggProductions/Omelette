(function attachMediaPreview(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.OmeletteMediaPreview = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createMediaPreviewApi() {
  function normalizeMediaPathList(paths) {
    return Array.from(new Set(
      (Array.isArray(paths) ? paths : [paths])
        .map((entry) => String(entry || '').trim())
        .filter(Boolean)
    ));
  }

  function isImagePath(filePath) {
    return /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(filePath || '');
  }

  function isVideoPath(filePath) {
    return /\.(mp4|mov|m4v|avi)$/i.test(filePath || '');
  }

  function toFileUrl(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const parts = normalized.split('/').map((part, index) => (index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)));
    return `file://${normalized.startsWith('/') ? '' : '/'}${parts.join('/')}`;
  }

  function normalizeSelectedMediaPaths(paths) {
    const normalizedPaths = normalizeMediaPathList(paths);
    const imagesOnly = normalizedPaths.every((filePath) => isImagePath(filePath));
    const singleVideo = normalizedPaths.length === 1 && isVideoPath(normalizedPaths[0]);
    return imagesOnly || singleVideo ? normalizedPaths : [];
  }

  function buildPreviewMediaPaths({ primaryPaths = [], fallbackPath = '' } = {}) {
    const normalizedPaths = normalizeMediaPathList(primaryPaths);
    return normalizedPaths.length ? normalizedPaths : normalizeMediaPathList([fallbackPath]);
  }

  function mediaSelectionLabel(paths) {
    const normalizedPaths = normalizeMediaPathList(paths);
    if (!normalizedPaths.length) {
      return 'No file selected';
    }
    if (normalizedPaths.length === 1) {
      return String(normalizedPaths[0]).split(/[/\\]/).pop() || 'Media selected';
    }
    return `${normalizedPaths.length} files selected`;
  }

  function normalizeQueueItemMedia({
    type = 'text',
    mediaPaths = [],
    mediaPath = '',
    finalMediaPaths = [],
    finalMediaPath = ''
  } = {}) {
    const normalizedType = type === 'image' ? 'image' : 'text';
    const sourcePaths = normalizeMediaPathList(mediaPaths.length ? mediaPaths : [mediaPath]);
    const currentPaths = normalizeMediaPathList(finalMediaPaths.length ? finalMediaPaths : [finalMediaPath || mediaPath]);
    const hasMedia = Boolean(currentPaths.length || sourcePaths.length);
    const effectiveSourcePaths = sourcePaths.length ? sourcePaths : currentPaths;
    const effectiveFinalPaths = currentPaths.length ? currentPaths : effectiveSourcePaths;
    const effectiveFinalPath = effectiveFinalPaths[0] || '';
    return {
      type: hasMedia ? 'image' : normalizedType,
      mediaPaths: hasMedia ? effectiveSourcePaths : [],
      mediaPath: hasMedia ? effectiveSourcePaths[0] || '' : '',
      finalMediaPaths: hasMedia ? effectiveFinalPaths : [],
      finalMediaPath: hasMedia ? effectiveFinalPath : ''
    };
  }

  function queueItemMediaCount(item = {}) {
    const mediaPaths = normalizeMediaPathList(item.finalMediaPaths?.length ? item.finalMediaPaths : item.mediaPaths);
    if (mediaPaths.length) {
      return mediaPaths.length;
    }
    return item.finalMediaPath || item.mediaPath ? 1 : 0;
  }

  function movePathIndex(paths, index, direction) {
    const normalized = normalizeMediaPathList(paths);
    const targetIndex = index + direction;
    if (index < 0 || index >= normalized.length || targetIndex < 0 || targetIndex >= normalized.length) {
      return normalized;
    }
    const next = normalized.slice();
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved);
    return next;
  }

  function createMediaPreviewController(dependencies = {}) {
    const {
      documentObject = typeof document !== 'undefined' ? document : null,
      elements = {},
      escapeHtml = (value) => String(value || ''),
      onMoveComposer = () => {},
      onMoveEditor = () => {},
      onRemoveComposer = () => {},
      onReplaceComposer = () => {},
      onRemoveEditor = () => {},
      onReplaceEditor = () => {},
      state = {}
    } = dependencies;
    const selectedPaths = new WeakMap();

    function renderImageInto(container, filePath, altText) {
      const img = documentObject.createElement('img');
      img.alt = altText;
      img.src = toFileUrl(filePath);
      img.addEventListener('error', () => {
        container.innerHTML = '';
        const message = documentObject.createElement('div');
        message.className = 'muted';
        message.textContent = `Preview unavailable: ${String(filePath).split(/[/\\]/).pop()}`;
        message.title = filePath;
        container.appendChild(message);
      }, { once: true });
      container.innerHTML = '';
      container.appendChild(img);
    }

    function renderCollection(container, filePaths, altText, reorderOptions = null) {
      const paths = normalizeMediaPathList(filePaths);
      if (!paths.length) {
        container.innerHTML = '<div class="muted">Attach image or video media when needed.</div>';
        return;
      }
      if (paths.length === 1 && !reorderOptions) {
        if (isVideoPath(paths[0])) {
          const video = documentObject.createElement('video');
          video.controls = true;
          video.src = toFileUrl(paths[0]);
          container.innerHTML = '';
          container.appendChild(video);
          return;
        }
        renderImageInto(container, paths[0], altText);
        return;
      }
      const gallery = documentObject.createElement('div');
      gallery.className = 'media-preview-grid';
      gallery.setAttribute('role', 'group');
      gallery.setAttribute('aria-label', 'Images in posting order');
      const main = documentObject.createElement('div');
      main.className = 'media-preview-main';
      let selectedPath = selectedPaths.get(container);
      if (!paths.includes(selectedPath)) selectedPath = paths[0];
      let dragIndex = null;
      function select(filePath) {
        selectedPaths.set(container, filePath);
        renderCollection(main, [filePath], altText);
        Array.from(gallery.children).forEach((card, i) => {
          card.children[reorderOptions ? 1 : 0].setAttribute('aria-pressed', String(paths[i] === filePath));
        });
      }
      function move(index, delta, label) {
        if (reorderOptions.onMove) reorderOptions.onMove(index, delta);
        else if (delta < 0) for (let step = 0; step > delta; step--) reorderOptions.onMoveLeft?.(index + step);
        else for (let step = 0; step < delta; step++) reorderOptions.onMoveRight?.(index + step);
        const card = container.querySelector?.('.media-preview-grid')?.children[index + delta];
        const buttons = Array.from(card?.querySelectorAll('button') || []);
        (buttons.find((button) => button.textContent === label && !button.disabled)
          || buttons.find((button) => !button.disabled))?.focus();
      }
      paths.forEach((filePath, index) => {
        const card = documentObject.createElement('figure');
        card.className = 'media-preview-item';
        if (reorderOptions) {
          const controls = documentObject.createElement('div');
          controls.className = 'media-preview-controls';

          const leftButton = documentObject.createElement('button');
          leftButton.type = 'button';
          leftButton.className = 'button button-secondary button-small';
          leftButton.textContent = 'Left';
          leftButton.disabled = index === 0;
          leftButton.setAttribute('aria-label', `Move image ${index + 1} left`);
          leftButton.addEventListener('click', () => move(index, -1, 'Left'));

          const rightButton = documentObject.createElement('button');
          rightButton.type = 'button';
          rightButton.className = 'button button-secondary button-small';
          rightButton.textContent = 'Right';
          rightButton.disabled = index === paths.length - 1;
          rightButton.setAttribute('aria-label', `Move image ${index + 1} right`);
          rightButton.addEventListener('click', () => move(index, 1, 'Right'));

          controls.appendChild(leftButton);
          controls.appendChild(rightButton);
          for (const [label, callback] of [['Replace', reorderOptions.onReplace], ['Remove', reorderOptions.onRemove]]) {
            if (!callback) continue;
            const button = documentObject.createElement('button');
            button.type = 'button';
            button.className = 'button button-secondary button-small';
            button.textContent = label;
            button.setAttribute('aria-label', `${label} image ${index + 1}`);
            button.addEventListener('click', () => callback(index));
            controls.appendChild(button);
          }
          card.appendChild(controls);
          card.draggable = true;
          card.addEventListener('dragstart', (event) => {
            dragIndex = index;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', String(index));
          });
          card.addEventListener('dragend', () => { dragIndex = null; });
          card.addEventListener('dragover', (event) => { if (dragIndex !== null) event.preventDefault(); });
          card.addEventListener('drop', (event) => {
            event.preventDefault();
            const from = dragIndex;
            dragIndex = null;
            if (from !== null && from !== index) move(from, index - from, 'Right');
          });
        }
        const caption = documentObject.createElement('figcaption');
        caption.textContent = `${index + 1}. ${String(filePath).split(/[/\\]/).pop() || `Media ${index + 1}`}`;
        const thumbnail = documentObject.createElement('button');
        thumbnail.type = 'button';
        thumbnail.className = 'media-preview-thumbnail';
        thumbnail.setAttribute('aria-label', `Preview image ${index + 1}`);
        thumbnail.addEventListener('click', () => select(filePath));
        if (isVideoPath(filePath)) thumbnail.textContent = 'Video';
        else renderImageInto(thumbnail, filePath, `${altText} ${index + 1}`);
        card.appendChild(thumbnail);
        card.appendChild(caption);
        gallery.appendChild(card);
      });
      container.innerHTML = '';
      container.appendChild(main);
      container.appendChild(gallery);
      select(selectedPath);
    }

    function renderPreview(target, paths, fallbackPath, onMove, onRemove, onReplace) {
      const previewPaths = buildPreviewMediaPaths({ primaryPaths: paths, fallbackPath });
      target.path.textContent = previewPaths.length ? mediaSelectionLabel(previewPaths) : 'No file selected';
      if (!previewPaths.length) {
        target.preview.innerHTML = '<div class="muted">Attach image or video media when needed.</div>';
        return;
      }
      renderCollection(target.preview, previewPaths, 'Selected media', {
        onMove,
        onRemove,
        onReplace,
        onMoveLeft: (index) => onMove(index, -1),
        onMoveRight: (index) => onMove(index, 1)
      });
    }

    function renderComposer() {
      renderPreview({
        path: elements.mediaPath,
        preview: elements.mediaPreview
      }, state.draftMediaPaths, state.draftMediaPath, onMoveComposer, onRemoveComposer, onReplaceComposer);
    }

    function renderEditor() {
      renderPreview({
        path: elements.postEditorMediaPath,
        preview: elements.postEditorMediaPreview
      }, state.editorMediaPaths, state.editorMediaPath, onMoveEditor, onRemoveEditor, onReplaceEditor);
    }

    return {
      movePathIndex,
      renderCollection,
      renderComposer,
      renderEditor
    };
  }

  return {
    buildPreviewMediaPaths,
    createMediaPreviewController,
    isImagePath,
    isVideoPath,
    mediaSelectionLabel,
    movePathIndex,
    normalizeMediaPathList,
    normalizeQueueItemMedia,
    normalizeSelectedMediaPaths,
    queueItemMediaCount,
    toFileUrl
  };
});
