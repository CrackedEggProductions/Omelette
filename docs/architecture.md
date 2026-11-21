# Architecture Notes

Omelette currently runs as an Electron app with a fairly direct renderer -> preload -> backend shape.

## Runtime Layers

- **Renderer entry**: `src/app.js`
  - owns shared UI state and composes focused renderer controllers
  - still contains the calendar, composer, queue rendering, and shared utility code awaiting staged extraction
- **Renderer controllers**
  - `src/archive-controller.js` owns Archive actions and bridge coordination
  - `src/calendar-utils.js` owns pure local-date calculations used by calendar rendering and slot generation
  - `src/calendar-view.js` owns month, week, day-detail, and slot markup while receiving interaction callbacks from the renderer
  - `src/settings-controller.js` owns onboarding and settings interactions
  - `src/media-preview.js` owns media path normalization, file URL conversion, and composer/editor previews
  - `src/comment-generator-controller.js` owns Comment Generator rendering, modal state, events, and API mutations
  - talks to the backend only through preload bridges
- **Preload**: `preload.js`
  - exposes `schedulerApi`, `archiveApi`, and runtime metadata to the renderer
- **Main process**: `src/main.js`
  - owns the BrowserWindow lifecycle, dev-log window, and archive file picking/clearing
- **Backend IPC contract**: `src/backend/ipc-methods.js`
  - owns the explicit renderer-to-backend allowlist independently of Electron startup
- **Backend service**: `src/backend/service.js`
  - orchestrates persistence, Comment Generator behaviour, onboarding/token calls, and publishing
- **State store**: `src/backend/state-store.js`
  - persists renderer and comment-generator state sections together
  - now supports isolated config paths so tests can run without touching the repo's live config data
- **Shared workflow helpers**
  - `src/shared/archive-settings.js` normalizes archive settings across renderer, main, and state-store
  - `src/backend/publish-policy.js` owns same-day publish and live-vs-simulated publish rules

## Module Contracts

- **Comment Generator**
  - `modules/comment-generator/comment-schema.js` owns bucket and entry behaviour
- **Onboarding**
  - `modules/onboarding/*` owns Meta app configuration, OAuth flow, token storage, and Page testing helpers
- **Hosted first-comment delivery**
  - `src/backend/hosted-comment-client.js` registers and reconciles idempotent comment jobs through the hosted Worker
  - `worker/src/*` owns OAuth handoff, signed Page webhooks, D1 job state, canonical live-post resolution, and comment deduplication
  - the desktop publisher loop remains a fallback when no hosted connection is configured

## Persistence And Files

- renderer state and comment-generator state are stored together in Omelette's config data
- basic Archive mode now writes to Omelette's app-data folder rather than the repo itself
- advanced Archive mode can still target a user-chosen custom folder

## Verification Baseline

- `npm run check` validates syntax across the main JavaScript files
- `npm test` covers archive settings, credential encryption, IPC and renderer contracts, publish policy, Comment Generator, scheduler service, state-store, and Worker contracts
- `npm run verify` runs the combined baseline

## Next Architecture Work

- split `src/app.js` incrementally along calendar, composer, and queue-rendering boundaries, preserving the explicit dependency-injection pattern used by the existing controllers
- keep moving cohesive, pure scheduler-state responsibilities out of `src/backend/service.js` when those areas are next changed
- add workflow-level verification around archive, backup/import, and publish simulation paths
