const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createMediaPreviewController,
  buildPreviewMediaPaths,
  normalizeMediaPathList,
  normalizeQueueItemMedia,
  normalizeSelectedMediaPaths,
  toFileUrl
} = require('../src/media-preview');

function createNode(tagName) {
  const listeners = new Map();
  return {
    children: [],
    className: '',
    controls: false,
    disabled: false,
    innerHTML: '',
    src: '',
    tagName,
    textContent: '',
    setAttribute(name, value) { this[name] = value; },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    getListener(type) {
      return listeners.get(type);
    }
  };
}

function createDocument() {
  return {
    createElement(tagName) {
      return createNode(tagName);
    }
  };
}

test('media helpers normalize paths and select valid image collections', () => {
  assert.deepEqual(
    normalizeMediaPathList([' C:\\A\\one.png ', 'C:\\A\\one.png', '', null, 'C:\\A\\two.jpg']),
    ['C:\\A\\one.png', 'C:\\A\\two.jpg']
  );
  assert.deepEqual(normalizeSelectedMediaPaths(['one.png', 'two.jpg']), ['one.png', 'two.jpg']);
  assert.deepEqual(normalizeSelectedMediaPaths(['one.png', 'clip.mp4']), []);
  assert.deepEqual(normalizeSelectedMediaPaths(['notes.txt']), []);
  assert.deepEqual(normalizeSelectedMediaPaths(['clip.mp4']), ['clip.mp4']);
  assert.deepEqual(buildPreviewMediaPaths({ primaryPaths: [], fallbackPath: 'fallback.png' }), ['fallback.png']);
  assert.deepEqual(buildPreviewMediaPaths({ primaryPaths: ['primary.png'], fallbackPath: 'fallback.png' }), ['primary.png']);
});

test('media helpers normalize queue media and Windows file URLs', () => {
  assert.deepEqual(normalizeQueueItemMedia({ type: 'text', mediaPath: 'C:\\Media\\clip.mp4' }), {
    type: 'image',
    mediaPaths: ['C:\\Media\\clip.mp4'],
    mediaPath: 'C:\\Media\\clip.mp4',
    finalMediaPaths: ['C:\\Media\\clip.mp4'],
    finalMediaPath: 'C:\\Media\\clip.mp4'
  });
  assert.deepEqual(normalizeQueueItemMedia({ type: 'video', mediaPath: 'C:\\Media\\one.png' }), {
    type: 'image',
    mediaPaths: ['C:\\Media\\one.png'],
    mediaPath: 'C:\\Media\\one.png',
    finalMediaPaths: ['C:\\Media\\one.png'],
    finalMediaPath: 'C:\\Media\\one.png'
  });
  assert.equal(toFileUrl('C:\\Media Folder\\one image.png'), 'file:///C:/Media%20Folder/one%20image.png');
  assert.equal(toFileUrl('/home/rochelle/one #1.png'), 'file:///home/rochelle/one%20%231.png');
});

test('media preview renders single images and videos', () => {
  const controller = createMediaPreviewController({
    documentObject: createDocument(),
    escapeHtml(value) {
      return String(value).replaceAll('<', '&lt;');
    }
  });
  const imageContainer = createNode('div');
  const videoContainer = createNode('div');

  controller.renderCollection(imageContainer, ['C:\\Media\\one.png'], 'Selected media');
  controller.renderCollection(videoContainer, ['C:\\Media\\clip.mp4'], 'Selected media');

  assert.equal(imageContainer.children[0].tagName, 'img');
  assert.equal(imageContainer.children[0].src, 'file:///C:/Media/one.png');
  assert.equal(videoContainer.children[0].tagName, 'video');
  assert.equal(videoContainer.children[0].controls, true);
});

test('media preview renders reorder controls and composer state', () => {
  const elements = {
    mediaPath: createNode('span'),
    mediaPreview: createNode('div'),
    postEditorMediaPath: createNode('span'),
    postEditorMediaPreview: createNode('div')
  };
  const state = {
    draftMediaPath: 'one.png',
    draftMediaPaths: ['one.png', 'two.jpg'],
    editorMediaPath: '',
    editorMediaPaths: []
  };
  const moves = [];
  const controller = createMediaPreviewController({
    documentObject: createDocument(),
    elements,
    escapeHtml: String,
    onMoveComposer(index, direction) {
      moves.push([index, direction]);
    },
    state
  });

  controller.renderComposer();

  assert.equal(elements.mediaPath.textContent, '2 files selected');
  assert.equal(elements.mediaPreview.children[0].className, 'media-preview-main');
  assert.equal(elements.mediaPreview.children[1].className, 'media-preview-grid');
  const firstCard = elements.mediaPreview.children[1].children[0];
  assert.equal(firstCard.children[0].children[1].disabled, false);
  assert.equal(firstCard.children[0].children[0].disabled, true);
  firstCard.children[0].children[1].getListener('click')();
  assert.deepEqual(moves, [[0, 1]]);
});

test('composer and editor expose replace/remove even with one image', () => {
  const elements = Object.fromEntries(['mediaPath', 'mediaPreview', 'postEditorMediaPath', 'postEditorMediaPreview'].map((name) => [name, createNode('div')]));
  const calls = [];
  const controller = createMediaPreviewController({ documentObject: createDocument(), elements,
    state: { draftMediaPaths: ['a.png'], editorMediaPaths: ['b.png'] },
    onRemoveComposer: (i) => calls.push(['composer-remove', i]),
    onReplaceComposer: (i) => calls.push(['composer-replace', i]),
    onRemoveEditor: (i) => calls.push(['editor-remove', i]),
    onReplaceEditor: (i) => calls.push(['editor-replace', i]) });
  controller.renderComposer(); controller.renderEditor();
  for (const preview of [elements.mediaPreview, elements.postEditorMediaPreview]) {
    const controls = preview.children[1]?.children[0]?.children[0];
    assert.ok(controls, 'one attachment keeps its editing controls');
    for (const text of ['Remove', 'Replace']) controls.children.find((node) => node.textContent === text).getListener('click')();
  }
  assert.deepEqual(calls, [['composer-remove', 0], ['composer-replace', 0], ['editor-remove', 0], ['editor-replace', 0]]);
});

test('failed thumbnails preserve attachment controls and drag only accepts this gallery', () => {
  const calls = [];
  const controller = createMediaPreviewController({ documentObject: createDocument() });
  const container = createNode('div');
  controller.renderCollection(container, ['a.png', 'b.png', 'c.png'], 'Image', { onMove: (i, delta) => calls.push([i, delta]), onRemove() {}, onReplace() {} });
  const gallery = container.children[1];
  assert.ok(gallery, 'main preview and ordered gallery are separate');
  const [first, , last] = gallery.children;
  const event = { preventDefault() {}, dataTransfer: { setData() {} } };
  last.getListener('drop')(event);
  assert.deepEqual(calls, [], 'external drops cannot reorder');
  first.getListener('dragstart')(event);
  last.getListener('drop')(event);
  assert.deepEqual(calls, [[0, 2]]);
  first.children[1].children[0].getListener('error')();
  assert.equal(first.children[0].children.find((node) => node.textContent === 'Remove').tagName, 'button');
});
