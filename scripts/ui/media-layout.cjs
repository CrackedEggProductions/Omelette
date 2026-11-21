const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const output = process.env.OMELETTE_UI_OUTPUT;
const args = process.argv.slice(2);
const label = args.includes('--label') ? args[args.indexOf('--label') + 1] : 'after';
const source = args.includes('--source-root') ? path.resolve(args[args.indexOf('--source-root') + 1])
  : path.resolve(__dirname, '../../src');
app.setPath('userData', fs.mkdtempSync(path.join(output, 'profile-')));
app.disableHardwareAcceleration();
app.enableSandbox();
const results = [];

async function main() {
  await app.whenReady();
  const fixtures = [[500, 500], [1000, 500], [500, 1000], [500, 2500]].map(([w, h], i) => {
    const file = path.join(output, `aspect-${i}.svg`);
    fs.writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#c4dddf"/><rect x="8" y="8" width="${w - 16}" height="${h - 16}" fill="none" stroke="#126479" stroke-width="16"/><circle cx="${w / 2}" cy="${h / 2}" r="100" fill="#edc64f"/><text x="50%" y="55%" text-anchor="middle" font-size="40">${w}:${h}</text></svg>`);
    return file;
  });
  const fixture = path.join(output, `${label}-fixture.html`);
  fs.writeFileSync(fixture, `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${pathToFileURL(path.join(source, 'styles.css'))}"></head><body><main class="modal"><section class="modal-card composer-modal-card"><h2>Schedule a post</h2><div class="composer-layout"><div class="composer-fields"><p>Selected images</p><p id="path"></p></div><div class="composer-preview-panel"><div id="preview" class="media-preview composer-media-preview"></div></div></div></section></main><script src="${pathToFileURL(path.join(source, 'media-preview.js'))}"></script></body></html>`);
  const win = new BrowserWindow({ width: 1920, height: 1080, show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true } });
  await win.loadFile(fixture);
  const run = (fn, value) => win.webContents.executeJavaScript(`(${fn.toString()})(${JSON.stringify(value)})`);
  const settle = () => run(async () => {
    await Promise.all([...document.images].map((image) => image.decode().catch(() => {})));
    await new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); setTimeout(resolve, 100); });
    return true;
  });
  await run(() => {
    window.previewState = { draftMediaPaths: [] };
    window.actions = [];
    window.controller = OmeletteMediaPreview.createMediaPreviewController({
      elements: { mediaPath: document.querySelector('#path'), mediaPreview: document.querySelector('#preview') },
      state: previewState,
      onMoveComposer: (i, delta) => { actions.push(['move', i, delta]); previewState.draftMediaPaths = OmeletteMediaPreview.movePathIndex(previewState.draftMediaPaths, i, delta); controller.renderComposer(); },
      onRemoveComposer: (i) => actions.push(['remove', i]),
      onReplaceComposer: (i) => actions.push(['replace', i])
    });
  });
  for (const [width, height] of [[1920, 1080], [1280, 720], [1024, 768]]) {
    win.setContentSize(width, height);
    for (const zoom of [1, 1.25, 1.5]) {
      win.webContents.setZoomFactor(zoom);
      for (const mode of ['composer', 'editor']) {
        for (const [aspect, file] of fixtures.entries()) {
          await run(({ file, mode }) => {
            document.querySelector('section').className = `modal-card ${mode === 'editor' ? 'post-editor-card' : 'composer-modal-card'}`;
            document.querySelector('#preview').className = `media-preview ${mode === 'composer' ? 'composer-media-preview' : ''}`;
            previewState.draftMediaPaths = [file]; controller.renderComposer();
          }, { file, mode });
          await settle();
          const bounds = await run(() => {
            const container = (document.querySelector('.media-preview-main') || document.querySelector('#preview')).getBoundingClientRect();
            const image = document.querySelector('#preview img').getBoundingClientRect();
            return { fits: image.top >= container.top && image.bottom <= container.bottom && image.left >= container.left && image.right <= container.right,
              loaded: document.querySelector('#preview img').naturalWidth > 0,
              image: image.toJSON(), container: container.toJSON(),
              contained: getComputedStyle(document.querySelector('#preview img')).objectFit === 'contain' };
          });
          results.push({ width, height, zoom, mode, aspect, ...bounds, pass: bounds.fits && bounds.loaded && bounds.contained });
          if (width === 1920 && zoom === 1 && mode === 'composer' && aspect === 3) {
            fs.writeFileSync(path.join(output, `${label}-portrait.png`), (await win.webContents.capturePage()).toPNG());
          }
        }
      }
    }
  }
  win.setContentSize(1024, 768);
  win.webContents.setZoomFactor(1.5);
  await run((fixtures) => {
    document.querySelector('section').className = 'modal-card composer-modal-card';
    document.querySelector('#preview').className = 'media-preview composer-media-preview';
  });
  const galleryPaths = Array.from({ length: 10 }, (_, i) => {
    const file = path.join(output, `gallery-${i}.svg`); fs.copyFileSync(fixtures[i % 4], file); return file;
  });
  await run((paths) => { previewState.draftMediaPaths = paths; controller.renderComposer(); }, galleryPaths);
  await settle();
  fs.writeFileSync(path.join(output, `${label}-gallery.png`), (await win.webContents.capturePage()).toPNG());
  const interactions = await run(() => {
    const grid = document.querySelector('.media-preview-grid');
    const cards = [...grid.children];
    const button = (card, text) => [...card.querySelectorAll('button')].find((node) => node.textContent === text);
    const accessible = cards.every((card) => ['Left', 'Right', 'Remove', 'Replace'].every((text) => button(card, text)));
    const scrollable = grid.scrollWidth > grid.clientWidth && ['auto', 'scroll'].includes(getComputedStyle(grid).overflowX);
    if (accessible) {
      button(cards[0], 'Replace').click(); button(cards[0], 'Remove').click();
      button(cards[0], 'Right').focus();
    }
    return { accessible, scrollable, count: cards.length, actions: window.actions };
  });
  if (interactions.accessible) {
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
    await win.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    win.webContents.debugger.detach();
    await settle();
    const drag = await run(() => {
      const cards = document.querySelectorAll('.media-preview-item');
      const dataTransfer = new DataTransfer();
      cards[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }));
      cards[2].dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
      return window.actions;
    });
    interactions.keyboard = drag.some((action) => action[0] === 'move' && action[1] === 0 && action[2] === 1);
    interactions.drag = drag.some((action) => action[0] === 'move' && action[1] === 0 && action[2] === 2);
    Object.assign(interactions, await run(() => {
      const grid = document.querySelector('.media-preview-grid');
      const reachable = [...grid.children].every((card) => {
        card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const outer = grid.getBoundingClientRect();
        return [...card.querySelectorAll('button')].every((button) => {
          const rect = button.getBoundingClientRect();
          return rect.left >= outer.left - 1 && rect.right <= outer.right + 1
            && rect.top >= outer.top - 1 && rect.bottom <= outer.bottom + 1;
        });
      });
      grid.lastElementChild.querySelector('.media-preview-thumbnail').click();
      const selected = document.querySelector('.media-preview-main img').src;
      controller.renderComposer();
      const retained = document.querySelector('.media-preview-main img').src === selected;
      document.querySelector('.media-preview-grid').lastElementChild.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return { reachable, retained,
        postingOrder: previewState.draftMediaPaths.slice(0, 3).map((file) => file.split('/').pop()).join(',') === 'gallery-0.svg,gallery-2.svg,gallery-1.svg' };
    }));
    await settle();
    fs.writeFileSync(path.join(output, `${label}-gallery-end.png`), (await win.webContents.capturePage()).toPNG());
  }
  results.push({ test: 'gallery interactions', ...interactions,
    pass: interactions.accessible && interactions.scrollable && interactions.keyboard && interactions.drag
      && interactions.reachable && interactions.retained && interactions.postingOrder });
  if (!args.includes('--component-only')) {
    results.push(...await require('./app-workflows.cjs')(win, output, source));
  }
  fs.writeFileSync(path.join(output, `${label}-results.json`), JSON.stringify(results, null, 2));
  const failed = results.filter((result) => !result.pass);
  console.log(`Media UI: ${results.length - failed.length}/${results.length} checks passed; sandbox enabled; Electron ${process.versions.electron}. Evidence: ${output}`);
  if (failed.length) console.error(JSON.stringify(failed.slice(0, 3), null, 2));
  win.destroy();
  app.exit(failed.length ? 1 : 0);
}
main().catch((error) => { console.error(error); app.exit(1); });
