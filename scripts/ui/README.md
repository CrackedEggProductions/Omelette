# Isolated media UI checks

Run `npm run verify:ui`, or `node scripts/verify-ui.js`. To use an existing Linux
Electron when `node_modules/electron` contains a Windows build, set
`OMELETTE_ELECTRON=/absolute/path/to/electron`. Use the package's Electron version.
No package download, live application profile, publisher loop, or network API is
needed. Electron sandboxing stays enabled.

The script uses a fresh profile and deterministic local image fixtures. It loads
the real media preview controller and stylesheet into an isolated Electron page,
checks composer/editor bounds at 1024×768, 1280×720 and 1920×1080, at 100%, 125%
and 150% zoom, with square, landscape, portrait and extreme portrait images.
Native Chromium keyboard input checks the reorder buttons; drag events exercise
the DOM drag handlers. It also checks selection, posting order, per-image actions
and control reachability through the scrolling strip.

Screenshots and JSON results go to a new temporary directory unless
`--output-dir /absolute/path` is given. `--source-root /absolute/path/to/src` and
`--label before --component-only` support comparing an unchanged baseline. The process exits 1
on failure and 0 only when all checks pass. A 120-second timeout guards startup
or capture failures. The full application HTML/scripts then load with a mocked
scheduler bridge and blocked network access. Checks cover append, replace,
remove, cancel, clear, 10 and 11 images in order (the backend declares no count
ceiling), unsupported selections, double submission, ordered save/reopen,
delivery refresh preserving an open editor draft, disabled controls for live
posts, and CSP blocking inline script while local images load. These tests
exercise renderer bridge calls, not production IPC or live publishing.

Linux must provide a usable Chromium sandbox. A missing or misconfigured sandbox
is a test failure, not permission to pass `--no-sandbox`. The October 2026 run
used an extracted cached Electron 41.3.0, with the artifact copy's helper backed
up and symlinked to the already-installed, root-owned Chrome sandbox helper.
No system permissions or AppArmor settings were changed. Headless offscreen
rendering avoids needing a desktop display.
