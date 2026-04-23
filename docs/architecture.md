# Architecture Notes

Omelette currently runs as an Electron app with a fairly direct renderer -> preload -> backend shape.

## Runtime Layers

- **Renderer**: `src/app.js`
  - owns UI state, screen rendering, modal flows, and user interactions
  - talks to the backend only through preload bridges
- **Preload**: `preload.js`
  - exposes `schedulerApi`, `frameMakerApi`, `archiveApi`, and runtime metadata to the renderer
  - instantiates the backend service inside the privileged preload context
- **Main process**: `src/main.js`
  - owns the BrowserWindow lifecycle, dev-log window, archive file picking/clearing, and frame asset imports
- **Backend service**: `src/backend/service.js`
  - orchestrates persistence, Frame Maker behaviour, Comment Generator behaviour, onboarding/token calls, publishing, and metrics access
- **State store**: `src/backend/state-store.js`
  - persists renderer, frame-maker, and comment-generator state sections together
  - now supports isolated config paths so tests can run without touching the repo's live config data
- **Shared workflow helpers**
  - `src/shared/archive-settings.js` normalizes archive settings across renderer, main, and state-store
  - `src/backend/publish-policy.js` owns same-day publish and live-vs-simulated publish rules
  - `modules/frame-maker/frame-render.js` owns testable frame geometry, seeded jitter, and pattern-markup generation

## Module Contracts

- **Frame Maker**
  - `modules/frame-maker/frame-contract.js` is the shared source of truth for default patterns, aliases, and working-setting defaults
  - `modules/frame-maker/frame-maker.js` owns frame-maker state behaviour and profile/asset manipulation
- **Comment Generator**
  - `modules/comment-generator/comment-schema.js` owns bucket and entry behaviour
- **Onboarding**
  - `modules/onboarding/*` owns Meta app configuration, OAuth flow, token storage, and Page testing helpers

## Persistence And Files

- renderer state, frame-maker state, and comment-generator state are stored together in Omelette's config data
- basic Archive mode now writes to Omelette's app-data folder rather than the repo itself
- advanced Archive mode can still target a user-chosen custom folder

## Verification Baseline

- `npm run check` validates syntax across the main JavaScript files
- `npm test` runs smoke coverage around archive settings, publish policy, frame rendering, Comment Generator, Frame Maker, and state-store layers
- `npm run verify` runs the combined baseline

## Next Architecture Work

- split `src/app.js` into smaller feature-oriented renderer modules
- keep reducing the responsibility load inside `src/backend/service.js`
- add workflow-level verification around archive, backup/import, frame output, and publish simulation paths
