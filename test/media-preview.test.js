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
  assert.deepEqual(buildPreviewMediaPaths({ primaryPaths: [], fallbackPath: 'fallback.png' }), ['fallback.png']);
  assert.deepEqual(buildPreviewMediaPaths({ primaryPaths: ['primary.png'], fallbackPath: 'fallback.png' }), ['primary.png']);
});

test('media helpers normalize queue media and Windows file URLs', () => {
  assert.deepEqual(normalizeQueueItemMedia({ type: 'text', mediaPath: 'C:\\Media\\clip.mp4' }), {
    type: 'video',
    mediaPaths: ['C:\\Media\\clip.mp4'],
    mediaPath: 'C:\\Media\\clip.mp4',
    finalMediaPaths: ['C:\\Media\\clip.mp4'],
    finalMediaPath: 'C:\\Media\\clip.mp4'
  });
  assert.equal(toFileUrl('C:\\Media Folder\\one image.png'), 'file:///C:/Media%20Folder/one%20image.png');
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
  assert.equal(elements.mediaPreview.children[0].className, 'media-preview-grid');
  const firstCard = elements.mediaPreview.children[0].children[0];
  assert.equal(firstCard.children[0].children[1].disabled, false);
  assert.equal(firstCard.children[0].children[0].disabled, true);
  firstCard.children[0].children[1].getListener('click')();
  assert.deepEqual(moves, [[0, 1]]);
});
