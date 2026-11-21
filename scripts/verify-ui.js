const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run() {
  const args = process.argv.slice(2);
  const option = (name) => args[args.indexOf(name) + 1];
  const output = args.includes('--output-dir') ? path.resolve(option('--output-dir'))
    : fs.mkdtempSync(path.join(os.tmpdir(), 'omelette-ui-'));
  let electron = process.env.OMELETTE_ELECTRON || require('electron');
  if (process.platform === 'linux' && !fs.existsSync(electron.replace(/electron\.exe$/, 'electron'))) {
    throw new Error('Linux Electron is required. Set OMELETTE_ELECTRON to an existing compatible Linux Electron executable.');
  }
  fs.mkdirSync(output, { recursive: true });
  const env = { ...process.env, OMELETTE_UI_OUTPUT: output };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(electron, [path.join(__dirname, 'ui', 'media-layout.cjs'),
    '--headless', '--ozone-platform=headless', ...args], { env, stdio: 'inherit', timeout: 120000 });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

try { run(); } catch (error) { console.error(error.message); process.exitCode = 1; }
