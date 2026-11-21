const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function installMock(paths) {
  const clone = (value) => structuredClone(value);
  const page = { id: '123', name: 'UI Test Page' };
  window.uiMock = { paths, picks: [], calls: [], errors: [], data: {
    stateRevision: 1,
    settings: { pages: [page], defaultPageId: page.id, archive: { enabled: false } },
    categories: [{ id: 'category', pageId: page.id, name: 'UI Test Queue', color: '#126479', schedule: { weekdays: [] } }],
    queueItems: [{ id: 'editable', pageId: page.id, categoryId: 'category', text: 'Original post', type: 'image',
      status: 'queued', mediaPaths: paths.slice(0, 2), finalMediaPaths: paths.slice(0, 2), firstComment: 'A comment', order: 1 }],
    scheduleSlots: []
  } };
  window.addEventListener('error', (event) => uiMock.errors.push(event.message));
  window.addEventListener('unhandledrejection', (event) => uiMock.errors.push(String(event.reason)));
  window.schedulerApi = {
    loadState: async () => clone(uiMock.data),
    saveState: async (data) => { uiMock.calls.push(['save', clone(data)]); uiMock.data = clone(data); return clone(uiMock.data); },
    pickMedia: async () => uiMock.picks.shift() || { canceled: true },
    archiveMedia: async (files) => ({ paths: files }),
    getArchiveInfo: async () => ({ enabled: false, fileCount: 0, totalBytes: 0 }),
    testAllConnections: async () => ({ pages: [page], results: [{ pageId: page.id, ok: true }] }),
    commentGenerator: { getFields: async () => [] },
    onboarding: { getConfig: async () => ({ pages: [page] }), getDiagnostics: async () => ({}) },
    publishDirectPost: async (payload) => {
      uiMock.calls.push(['publish', clone(payload)]);
      await new Promise((resolve) => { uiMock.releasePublish = resolve; });
      return { id: '123_456' };
    },
    mutateScheduledContent: async (request) => {
      uiMock.calls.push(['mutate', clone(request)]);
      const item = uiMock.data.queueItems.find((entry) => entry.id === request.id);
      if (item && request.action === 'update-item') Object.assign(item, request.updates);
      uiMock.data.stateRevision++;
      return clone(uiMock.data);
    }
  };
  window.omeletteRuntime = { preloadOk: true };
}

module.exports = async function verifyAppWorkflows(win, output, source) {
  const results = [];
  const run = (fn, value) => win.webContents.executeJavaScript(`(${fn.toString()})(${JSON.stringify(value)})`);
  const rasterFixtures = await run(() => [[500, 500], [1000, 500], [500, 1000], [500, 2500]].map(([width, height]) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d');
    context.fillStyle = '#c4dddf'; context.fillRect(0, 0, width, height);
    context.strokeStyle = '#126479'; context.lineWidth = 16; context.strokeRect(8, 8, width - 16, height - 16);
    context.fillStyle = '#edc64f'; context.beginPath(); context.arc(width / 2, height / 2, 100, 0, 2 * Math.PI); context.fill();
    return canvas.toDataURL('image/png').split(',')[1];
  }));
  const paths = Array.from({ length: 11 }, (_, i) => {
    const file = path.join(output, `attachment-${i}.png`);
    fs.writeFileSync(file, Buffer.from(rasterFixtures[i % 4], 'base64'));
    return file;
  });
  const mock = path.join(output, 'mock-api.js');
  fs.writeFileSync(mock, `(${installMock.toString()})(${JSON.stringify(paths)});`);
  const html = fs.readFileSync(path.join(source, 'index.html'), 'utf8')
    .replace(/(src|href)="\.\/([^"#]+)"/g, (_, attr, relative) => `${attr}="${pathToFileURL(path.join(source, relative))}"`)
    .replace('<script ', `<script src="${pathToFileURL(mock)}"></script><script `);
  const fixture = path.join(output, 'application-fixture.html');
  fs.writeFileSync(fixture, html);
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, callback) => callback({ cancel: true }));
  win.setContentSize(1280, 900);
  win.webContents.setZoomFactor(1);
  await win.loadFile(fixture);
  await run(async () => {
    for (let i = 0; i < 100 && !scheduleAutoRefreshTimer; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    if (!scheduleAutoRefreshTimer) throw new Error('Application bootstrap did not complete');
    clearTimeout(scheduleAutoRefreshTimer); clearInterval(pageStatusRefreshTimer);
  });
  results.push(await run(async () => {
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
    const click = async (id) => { document.getElementById(id).click(); await tick(); };
    const equal = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected);
    const pick = async (files, id = 'pick-media-button') => { uiMock.picks.push({ paths: files }); await click(id); };
    document.getElementById('post-now-toolbar-button').click();
    await pick([uiMock.paths[0]]);
    await pick([uiMock.paths[1]]);
    const appended = equal(state.draftMediaPaths, uiMock.paths.slice(0, 2));
    uiMock.picks.push({ canceled: true }); await click('pick-media-button');
    const cancelled = equal(state.draftMediaPaths, uiMock.paths.slice(0, 2));
    uiMock.picks.push({ paths: [uiMock.paths[2]] });
    [...document.querySelectorAll('#media-preview button')].find((button) => button.textContent === 'Replace').click();
    await tick();
    const replaced = equal(state.draftMediaPaths, [uiMock.paths[2], uiMock.paths[1]]);
    [...document.querySelectorAll('#media-preview button')].find((button) => button.textContent === 'Remove').click();
    const removed = equal(state.draftMediaPaths, [uiMock.paths[1]]);
    await click('clear-media-button');
    const cleared = state.draftMediaPaths.length === 0 && elements.queueType.value === 'text';
    await pick(['/unsupported/notes.txt']);
    const unsupported = state.draftMediaPaths.length === 0;
    await pick(uiMock.paths.slice(0, 10));
    const tenImages = state.draftMediaPaths.length === 10 && document.querySelectorAll('#media-preview .media-preview-item').length === 10;
    await pick(uiMock.paths.slice(10));
    const elevenImages = equal(state.draftMediaPaths, uiMock.paths) && document.querySelectorAll('#media-preview .media-preview-item').length === 11;
    await pick(['/unsupported/notes.txt']);
    const unsupportedPreservesDraft = equal(state.draftMediaPaths, uiMock.paths);
    return { test: 'integrated add/replace/remove/cancel/clear/10 and 11 images', appended, cancelled, replaced, removed, cleared, tenImages, elevenImages, unsupported, unsupportedPreservesDraft,
      pass: appended && cancelled && replaced && removed && cleared && tenImages && elevenImages && unsupported && unsupportedPreservesDraft };
  }));
  await run(async () => {
    await Promise.all([...document.querySelectorAll('#media-preview img')].map((image) => image.decode().catch(() => {})));
    document.querySelector('#media-preview').scrollIntoView({ block: 'center' });
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  fs.writeFileSync(path.join(output, 'integrated-composer.png'), (await win.webContents.capturePage()).toPNG());
  results.push(await run(async () => {
    elements.queueText.value = 'A deterministic publication request';
    const event = () => new Event('submit', { bubbles: true, cancelable: true });
    elements.queueForm.dispatchEvent(event()); elements.queueForm.dispatchEvent(event());
    await new Promise((resolve) => setTimeout(resolve, 20));
    const requests = uiMock.calls.filter(([name]) => name === 'publish');
    const locked = [...elements.queueForm.querySelectorAll('button, input, textarea, select')].every((control) => control.disabled);
    const exactOrder = JSON.stringify(requests[0]?.[1].mediaPaths) === JSON.stringify(uiMock.paths);
    uiMock.releasePublish();
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { test: 'integrated double submit', requests: requests.length, locked, exactOrder,
      pass: requests.length === 1 && locked && exactOrder && Boolean(requests[0][1].submissionId) };
  }));
  results.push(await run(async () => {
    openPostEditor('editable');
    uiMock.picks.push({ paths: [uiMock.paths[2]] });
    elements.postEditorPickMedia.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const buttons = [...document.querySelectorAll('#post-editor-media-preview button')];
    buttons.find((button) => button.textContent === 'Right').click();
    const expected = [uiMock.paths[1], uiMock.paths[0], uiMock.paths[2]];
    elements.postEditorText.value = 'Saved post edit';
    elements.postEditorForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    openPostEditor('editable');
    const order = JSON.stringify(state.editorMediaPaths) === JSON.stringify(expected);
    const caption = elements.postEditorText.value === 'Saved post edit';
    const mutation = uiMock.calls.filter(([name]) => name === 'mutate').at(-1)?.[1];
    return { test: 'integrated editor append/reorder/save/reopen', order, caption,
      pass: order && caption && mutation?.action === 'update-item' && JSON.stringify(mutation.updates.mediaPaths) === JSON.stringify(expected) };
  }));
  results.push(await run(async () => {
    elements.postEditorText.value = 'An unsaved draft must survive';
    const paths = [...state.editorMediaPaths];
    openDayDetailModal(toDateKey(new Date()));
    const item = uiMock.data.queueItems.find((entry) => entry.id === 'editable');
    Object.assign(item, { status: 'published', publishedPostId: '123_456', hostedPostStatus: 'commenting',
      deliveryCheckedAt: new Date().toISOString(), firstCommentStatus: 'pending' });
    await refreshScheduleScreenState('ui-test');
    const draft = elements.postEditorText.value === 'An unsaved draft must survive'
      && JSON.stringify(state.editorMediaPaths) === JSON.stringify(paths);
    const delivery = elements.postEditorDelivery.textContent.includes('Published')
      && Boolean(elements.postEditorDelivery.querySelector('a[href="https://www.facebook.com/123_456"]'));
    const dayStayedOpen = !elements.dayDetailModal.classList.contains('hidden');
    const before = [...state.editorMediaPaths];
    [...document.querySelectorAll('#post-editor-media-preview button')].find((button) => button.textContent === 'Right').click();
    renderEditorMediaPreview();
    const locked = [...elements.postEditorForm.querySelectorAll('input, textarea, select, button')].every((control) => control.disabled);
    const unchanged = JSON.stringify(state.editorMediaPaths) === JSON.stringify(before);
    closeDayDetailModal();
    return { test: 'integrated live refresh preserves draft and locks media', draft, delivery, dayStayedOpen, locked, unchanged,
      pass: draft && delivery && dayStayedOpen && locked && unchanged };
  }));
  await run(async () => {
    document.querySelector('#post-editor-delivery').scrollIntoView({ block: 'start' });
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  fs.writeFileSync(path.join(output, 'integrated-live-editor.png'), (await win.webContents.capturePage()).toPNG());
  results.push(await run(async () => {
    let violations = 0;
    document.addEventListener('securitypolicyviolation', () => { violations++; });
    const script = document.createElement('script');
    script.textContent = 'window.forbiddenInlineExecution = true';
    document.body.appendChild(script);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await document.fonts.ready;
    const images = [...document.querySelectorAll('#post-editor-media-preview img')];
    const imagesLoaded = images.length === 4 && images.every((image) => image.complete && image.naturalWidth > 0);
    return { test: 'integrated CSP and resource loading', blocked: !window.forbiddenInlineExecution, violations, imagesLoaded,
      pass: !window.forbiddenInlineExecution && violations > 0 && imagesLoaded && document.fonts.status === 'loaded' };
  }));
  const errors = await run(() => uiMock.errors);
  results.push({ test: 'integrated renderer errors', errors, pass: errors.length === 0 });
  return results;
};
