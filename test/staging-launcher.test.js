const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const launcherPath = path.resolve(__dirname, '../scripts/run-staging.ps1');
const launcher = fs.readFileSync(launcherPath, 'utf8');
const mainProcess = fs.readFileSync(path.resolve(__dirname, '../src/main.js'), 'utf8');

function runSingleInstanceBootstrap({ staging, lockAcquired }) {
  const start = mainProcess.indexOf('const isStagingRuntime');
  const end = mainProcess.indexOf('let mainWindow');
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  const calls = { exit: [], quit: 0, log: [], error: [] };
  const context = {
    process: { env: staging ? { OMELETTE_STAGING_MODE: '1' } : {} },
    app: {
      requestSingleInstanceLock: () => lockAcquired,
      exit: (code) => calls.exit.push(code),
      quit: () => { calls.quit += 1; }
    },
    console: {
      log: (message) => calls.log.push(message),
      error: (message) => calls.error.push(message)
    }
  };
  vm.runInNewContext(mainProcess.slice(start, end), context);
  return calls;
}

test('staging launcher isolates app data and OAuth from the live installation', () => {
  assert.match(launcher, /Artifacts\\Omelette-Staging-Profile/);
  assert.match(launcher, /OMELETTE_DATA_DIR/);
  assert.match(launcher, /OMELETTE_HOSTED_REDIRECT_URI/);
  assert.match(launcher, /omelette-meta-worker-staging\.rochelle-0c9\.workers\.dev\/omelette\/auth\/callback/);
  assert.doesNotMatch(launcher, /C:\\omelette|AppData\\Roaming\\Omelette/i);
});

test('staging launcher identifies the exact source used for a canary', () => {
  assert.match(launcher, /OMELETTE_STAGING_MODE/);
  assert.match(launcher, /src[\\/]main\.js/);
  assert.match(launcher, /src[\\/]backend[\\/]service\.js/);
  assert.match(launcher, /src[\\/]backend[\\/]hosted-post-client\.js/);
  assert.match(launcher, /Get-FileHash/);
  assert.match(
    launcher,
    /Omelette staging source fingerprint: main=\$mainHash service=\$serviceHash hosted-post-client=\$hostedPostClientHash/
  );
  assert.match(launcher, /\$env:OMELETTE_STAGING_MODE = \$previousStagingMode/);
});

test('Windows staging launcher restores the prior environment', { skip: process.platform !== 'win32' }, () => {
  const quotedLauncher = launcherPath.replaceAll("'", "''");
  const smoke = spawnSync('pwsh.exe', [
    '-NoProfile',
    '-Command',
    `$env:OMELETTE_STAGING_MODE='prior-value'; function npm { $global:LASTEXITCODE=0 }; & '${quotedLauncher}'; Write-Output ('RESTORED=' + $env:OMELETTE_STAGING_MODE)`
  ], { encoding: 'utf8' });
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.match(smoke.stdout, /Omelette staging source fingerprint: main=[0-9a-f]{12} service=[0-9a-f]{12} hosted-post-client=[0-9a-f]{12}/);
  assert.match(smoke.stdout, /RESTORED=prior-value/);
});

test('staging runtime rejects a hidden stale instance instead of reopening it', () => {
  assert.match(mainProcess, /const isStagingRuntime = process\.env\.OMELETTE_STAGING_MODE === '1';/);
  assert.match(mainProcess, /Omelette staging runtime: lock acquired/);
  assert.match(mainProcess, /Omelette staging is already running\. Closing its window hides it; choose Quit from the Omelette tray icon before relaunching updated source\./);
  assert.match(mainProcess, /app\.exit\(73\)/);
  assert.match(mainProcess, /if \(isStagingRuntime\)[\s\S]*app\.exit\(73\)[\s\S]*else \{[\s\S]*app\.quit\(\)/);

  const collision = runSingleInstanceBootstrap({ staging: true, lockAcquired: false });
  assert.deepEqual(collision.exit, [73]);
  assert.equal(collision.quit, 0);
  assert.deepEqual(collision.error, [
    'Omelette staging is already running. Closing its window hides it; choose Quit from the Omelette tray icon before relaunching updated source.'
  ]);

  const fresh = runSingleInstanceBootstrap({ staging: true, lockAcquired: true });
  assert.deepEqual(fresh.log, ['Omelette staging runtime: lock acquired']);
  assert.deepEqual(fresh.exit, []);

  const productionCollision = runSingleInstanceBootstrap({ staging: false, lockAcquired: false });
  assert.equal(productionCollision.quit, 1);
  assert.deepEqual(productionCollision.exit, []);
});
