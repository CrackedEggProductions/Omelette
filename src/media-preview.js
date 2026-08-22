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
    return `file:///${parts.join('/')}`;
  }

  function normalizeSelectedMediaPaths(paths) {
    const normalizedPaths = normalizeMediaPathList(paths);
    if (!normalizedPaths.length || normalizedPaths.length === 1) {
      return normalizedPaths;
    }
    return normalizedPaths.every((filePath) => isImagePath(filePath)) ? normalizedPaths : [];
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
    const normalizedType = type || 'text';
    const sourcePaths = normalizeMediaPathList(mediaPaths.length ? mediaPaths : [mediaPath]);
    const currentPaths = normalizeMediaPathList(finalMediaPaths.length ? finalMediaPaths : [finalMediaPath || mediaPath]);
    const hasMedia = Boolean(currentPaths.length || sourcePaths.length);
    const effectiveSourcePaths = sourcePaths.length ? sourcePaths : currentPaths;
    const effectiveFinalPaths = currentPaths.length ? currentPaths : effectiveSourcePaths;
    const effectiveFinalPath = effectiveFinalPaths[0] || '';
    return {
      type: hasMedia
        ? (normalizedType === 'text' ? (isVideoPath(effectiveFinalPath) ? 'video' : 'image') : normalizedType)
        : normalizedType,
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
      state = {}
    } = dependencies;

    function renderImageInto(container, filePath, altText) {
      const img = documentObject.createElement('img');
      img.alt = altText;
      img.src = toFileUrl(filePath);
      img.addEventListener('error', () => {
        container.innerHTML = `<div class="muted">Preview could not be loaded for ${escapeHtml(filePath)}</div>`;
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
      if (paths.length === 1) {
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
          leftButton.addEventListener('click', () => reorderOptions.onMoveLeft?.(index));

          const rightButton = documentObject.createElement('button');
          rightButton.type = 'button';
          rightButton.className = 'button button-secondary button-small';
          rightButton.textContent = 'Right';
          rightButton.disabled = index === paths.length - 1;
          rightButton.addEventListener('click', () => reorderOptions.onMoveRight?.(index));

          controls.appendChild(leftButton);
          controls.appendChild(rightButton);
          card.appendChild(controls);
        }
        const caption = documentObject.createElement('figcaption');
        caption.textContent = `${index + 1}. ${String(filePath).split(/[/\\]/).pop() || `Media ${index + 1}`}`;
        if (isVideoPath(filePath)) {
          const video = documentObject.createElement('video');
          video.controls = true;
          video.src = toFileUrl(filePath);
          card.appendChild(video);
        } else {
          const img = documentObject.createElement('img');
          img.alt = `${altText} ${index + 1}`;
          img.src = toFileUrl(filePath);
          img.addEventListener('error', () => {
            card.innerHTML = `<div class="muted">Preview could not be loaded for ${escapeHtml(filePath)}</div>`;
          }, { once: true });
          card.appendChild(img);
        }
        card.appendChild(caption);
        gallery.appendChild(card);
      });
      container.innerHTML = '';
      container.appendChild(gallery);
    }

    function renderPreview(target, paths, fallbackPath, onMove) {
      const previewPaths = buildPreviewMediaPaths({ primaryPaths: paths, fallbackPath });
      target.path.textContent = previewPaths.length ? mediaSelectionLabel(previewPaths) : 'No file selected';
      if (!previewPaths.length) {
        target.preview.innerHTML = '<div class="muted">Attach image or video media when needed.</div>';
        return;
      }
      renderCollection(target.preview, previewPaths, 'Selected media', {
        onMoveLeft: (index) => onMove(index, -1),
        onMoveRight: (index) => onMove(index, 1)
      });
    }

    function renderComposer() {
      renderPreview({
        path: elements.mediaPath,
        preview: elements.mediaPreview
      }, state.draftMediaPaths, state.draftMediaPath, onMoveComposer);
    }

    function renderEditor() {
      renderPreview({
        path: elements.postEditorMediaPath,
        preview: elements.postEditorMediaPreview
      }, state.editorMediaPaths, state.editorMediaPath, onMoveEditor);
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
