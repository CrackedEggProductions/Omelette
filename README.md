# Omelette

Omelette is Cracked Egg Productions' local-first scheduling app. The scheduler, Comment Generator, archive handling, and local persistence are already in the repo; the project is no longer in scaffold-stage.

## Current Status

- Source release 0.7.5 repairs publication receipts, duplicate prevention, cancellation, archive recovery and image composition. Production rollout is a separate step.
- Hosted publishing and Meta onboarding are implemented. Worker release `0.7.5-receipts-1` requires additive migration `0003_publish_receipts.sql`; deploy the coordinated Worker/desktop release only after reviewing existing Workflow ownership.
- An uncertain publication stays visible and held for reconciliation. A confirmed live post stays published even while its first comment needs attention.

## Verification

- `npm run check` runs syntax checks across the main app files.
- `npm test` runs smoke tests for the Comment Generator, scheduler backend, and state-store layers.
- `npm run verify` runs syntax and regression checks.
- `npm run verify:ui` runs isolated sandboxed Electron layout and interaction checks (`OMELETTE_ELECTRON` may point to an existing Linux runtime).
- `npm run verify:worker` runs actual local D1/Workflow integration with mocked Meta networking. `OMELETTE_MINIFLARE_PATH` can point to an existing platform-compatible Miniflare module.
- `npm run dist` builds the Windows NSIS installer into `dist/`.
- `npm run build:win` writes the packaged Windows app to `dist/`.

## Ubuntu Studio 26.04 (amd64)

Install the Debian package from a terminal in its download folder:

```sh
sudo apt install ./Omelette-0.7.5-amd64.deb
```

Open **Omelette** from the application menu. Run the app as your normal user.
The installer supplies Electron; users do not need Node.js, npm or Python.
KWallet or another supported Secret Service must be available and unlocked to
save Meta credentials. Omelette refuses insecure credential storage.

Omelette adds a per-user login entry on its first packaged launch. Manage it in
KDE System Settings > Autostart. Closing the window normally leaves Omelette in
the tray; choose **Quit** from its tray menu to exit. If the tray cannot be
created, closing exits and minimizing uses the taskbar instead.

Local data normally lives in `$XDG_CONFIG_HOME/Omelette`, or
`~/.config/Omelette` when that variable is unset. `OMELETTE_DATA_DIR` overrides
the location. When moving from Windows, sign in again and reselect media/archive
folders; Windows credentials and absolute file paths are not portable.

Install a newer `.deb` with the same `apt install ./filename.deb` command.
To uninstall the application, use `sudo apt remove omelette-scheduler`.
Your local profile is retained. Disable its per-user Autostart entry if needed.
Never disable AppArmor or use `--no-sandbox` to make Omelette start.

### Building the Linux installer

Use Node.js 24 and Python 3.11 or newer. Run `npm ci` in a clean checkout, then
`npm run verify` and `npm run dist:linux`. The result is
`dist/linux/Omelette-0.7.5-amd64.deb`. Back up `dist/linux` before rebuilding;
the build refuses to overwrite an existing output folder.

The build also validates the final archive's checksums, permissions, architecture
and desktop files. To repeat that check, run
`python3 -B scripts/verify-linux-deb.py dist/linux/Omelette-0.7.5-amd64.deb`
(use `python` on Windows).

The build downloads the Linux Electron runtime using electron-builder, then
assembles the standard Debian archive with Python's standard library. This lets
the same command run on Windows without WSL, Docker or Ruby/FPM. PNG icons are
tracked; regenerating icons with `npm run build:icons` also needs Pillow.
Node and Python are build tools, not installed application dependencies.

On Linux, the ordinary electron-builder DEB target is also available using
`node scripts/run-electron-builder.js --linux deb --x64 --publish never`.
The dependency list targets Ubuntu 26.04 and uses its `t64` package names.

Before distributing a release, validate the package on Ubuntu Studio 26.04:
`dpkg-deb --info`, installation through `apt`, menu launch, login startup,
tray restore/Quit, media selection/playback, archive/backup restore, restart
persistence and Meta login with KWallet. Check the normal Wayland desktop.
A successful cross-build does not establish those desktop integration results.

## Current Focus

1. tune the existing local app flows
2. harden persistence, archive, backup, and publish-simulation behaviour
3. reduce renderer/backend coupling and split oversized files into clearer feature boundaries
4. add workflow-level checks before returning to Meta onboarding

## Project Notes

- `PLAN.md` remains the higher-level sequencing note
- `docs/current-state.md` describes the repo as it exists now
- `docs/milestones.md` tracks the active hardening milestone and the next milestone gate
- package metadata and installer publish settings target `CrackedEggProductions/Omelette`
- local config, tokens, Archive data, `node_modules/`, `build/`, and `dist/` are intentionally excluded from Git
