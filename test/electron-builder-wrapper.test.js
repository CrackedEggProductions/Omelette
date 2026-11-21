const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Windows builder launcher uses the supported Electron Builder CLI', () => {
  const filename = path.join(__dirname, '..', 'scripts', 'run-electron-builder.js');
  const loaded = [];
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require(name) {
      if (name === 'path') return path;
      loaded.push(name);
      if (name.endsWith(path.join('electron-builder', 'cli.js'))) return {};
      throw new Error(`Unexpected private dependency: ${name}`);
    },
    __dirname: path.dirname(filename),
    process: { platform: 'win32' }
  }, { filename });
  assert.deepEqual(loaded, [path.join(__dirname, '..', 'node_modules', 'electron-builder', 'cli.js')]);
});
