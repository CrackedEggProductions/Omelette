const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { configureLinuxAutostart, quoteDesktopExecutable } = require('../src/shared/linux-autostart');

const mainSource = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');

function loadFunctions(startName, endName, context) {
  const start = mainSource.indexOf(`function ${startName}(`);
  const end = mainSource.indexOf(`function ${endName}(`, start);
  vm.runInNewContext(mainSource.slice(start, end), context);
  return context;
}

test('Linux autostart uses XDG configuration and never replaces a user override', () => {
  const files = new Map();
  const fileSystem = {
    mkdirSync(directory) { assert.equal(directory, '/home/ro/custom/autostart'); },
    writeFileSync(filePath, contents, options) {
      assert.equal(options.flag, 'wx');
      assert.equal(options.mode, 0o600);
      if (files.has(filePath)) throw Object.assign(new Error('Exists'), { code: 'EEXIST' });
      files.set(filePath, contents);
    }
  };
  const options = { executable: '/opt/Omelette/omelette-scheduler', configHome: '/home/ro/custom', fileSystem };
  const filePath = configureLinuxAutostart(options);
  assert.match(files.get(filePath), /Exec="\/opt\/Omelette\/omelette-scheduler" --start-hidden\n/);
  assert.match(files.get(filePath), /\nIcon=omelette\n/);
  files.set(filePath, '[Desktop Entry]\nHidden=true\n');
  configureLinuxAutostart(options);
  assert.equal(files.get(filePath), '[Desktop Entry]\nHidden=true\n');
});

test('Linux autostart ignores relative XDG paths and propagates write failure', () => {
  assert.throws(() => configureLinuxAutostart({
    executable: '/opt/Omelette/omelette-scheduler',
    homeDirectory: '/home/ro',
    configHome: 'relative',
    fileSystem: {
      mkdirSync(directory) { assert.equal(directory, '/home/ro/.config/autostart'); },
      writeFileSync() { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); }
    }
  }), /Permission denied/);
});

test('desktop executable escaping preserves spaces and neutralizes field codes and special characters', () => {
  const executable = '/opt/space name/$cash`tick"quote\\slash%f';
  const quoted = quoteDesktopExecutable(executable);
  const decoded = quoted.slice(1, -1).replace(/\\\\/g, '\\').replace(/\\(["`$\\])/g, '$1').replace(/%%/g, '%');
  assert.equal(decoded, executable);
  assert.ok(quoted.includes('%%f'));
  for (const invalid of ['relative', '/opt/bad\nExec=evil', '/opt/bad\0name', '/opt/bad=name']) {
    assert.throws(() => quoteDesktopExecutable(invalid), /absolute Linux path/);
  }
});

test('packaged Linux never calls unsupported login APIs and autostart errors stay nonfatal', () => {
  let calls = 0;
  const warnings = [];
  const context = loadFunctions('configureLaunchAtLogin', 'installDevLogMirrors', {
    app: { isPackaged: true },
    process: { platform: 'linux' },
    configureLinuxAutostart() { calls += 1; throw new Error('Read-only config'); },
    console: { warn(...args) { warnings.push(args); } }
  });
  assert.doesNotThrow(() => context.configureLaunchAtLogin());
  assert.equal(calls, 1);
  assert.equal(warnings.length, 1);
  context.app.isPackaged = false;
  context.configureLaunchAtLogin();
  assert.equal(calls, 1);
});

test('window remains accessible without a tray, including hidden autostart', () => {
  for (const hasTray of [false, true]) {
    const handlers = {};
    let hidden = false;
    let quit = false;
    let prevented = false;
    const context = {
      process: { argv: ['omelette', '--start-hidden'] },
      START_HIDDEN_FLAG: '--start-hidden',
      tray: hasTray ? {} : null,
      isQuitting: false,
      quitReady: false,
      mainWindow: null,
      app: { quit() { quit = true; } },
      BrowserWindow: class {
        constructor(options) { this.options = options; this.webContents = { on() {} }; }
        on(event, handler) { handlers[event] = handler; }
        loadFile() {}
        hide() { hidden = true; }
      },
      path,
      __dirname,
      resolveAppIconPath() { return 'icon.png'; },
      hardenWindowNavigation() {},
      appendDevLog() {}
    };
    loadFunctions('shouldStartHidden', 'configureLaunchAtLogin', context);
    loadFunctions('createWindow', 'createTray', context);
    const window = context.createWindow();
    assert.equal(window.options.show, !hasTray);
    handlers.minimize({ preventDefault() { prevented = true; } });
    assert.equal(hidden, hasTray);
    assert.equal(prevented, hasTray);
    hidden = false;
    prevented = false;
    handlers.close({ preventDefault() { prevented = true; } });
    assert.equal(prevented, true, 'Keep the window alive while shutdown drains, or hide to tray');
    if (!hasTray) {
      // before-quit finishes its drain, then app.quit closes the same window again.
      context.quitReady = true;
      prevented = false;
      handlers.close({ preventDefault() { prevented = true; } });
    }
    assert.equal(quit, !hasTray);
    assert.equal(hidden, hasTray);
    assert.equal(prevented, hasTray);
  }
});

test('Linux selects PNG app and tray icons', () => {
  const context = loadFunctions('resolveAppIconPath', 'formatLogEntry', {
    process: { platform: 'linux', resourcesPath: '/opt/Omelette/resources' },
    app: { isPackaged: true },
    fs: { existsSync() { return true; } },
    path: path.posix,
    __dirname: '/opt/Omelette/resources/app.asar/src'
  });
  assert.equal(context.resolveAppIconPath(), '/opt/Omelette/resources/build/icon.png');
  assert.equal(context.resolveTrayIconPath(), '/opt/Omelette/resources/build/tray-icon.png');
});

test('Linux desktop identity is set before startup when the Electron API exists', () => {
  const startup = mainSource.slice(mainSource.indexOf('configureElectronUserData(app);'), mainSource.indexOf('const isStagingRuntime'));
  let desktopName;
  const context = {
    configureElectronUserData() {},
    process: { platform: 'linux' },
    app: { setDesktopName(value) { desktopName = value; } }
  };
  vm.runInNewContext(startup, context);
  assert.equal(desktopName, 'omelette.desktop');
  context.app = {};
  assert.doesNotThrow(() => vm.runInNewContext(startup, context));
});
