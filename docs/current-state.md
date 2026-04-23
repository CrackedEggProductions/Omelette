# Omelette Current State

## Summary

Omelette is a working Electron app with a scheduler, queue/editor flows, Frame Maker tooling, Comment Generator tooling, archive handling, local persistence, and partial onboarding infrastructure already in place.

The practical question is no longer "can these modules exist?"
The practical question is "how stable, testable, and maintainable are the flows that already exist?"

## Phase

Current phase: tuning and hardening.

Deferred until last: Meta token onboarding completion and rollout.

## Hardening Baseline Landed

- Frame Maker defaults and pattern metadata now have a shared contract source
- preload exposes that shared frame metadata to the renderer
- basic Archive mode now targets Omelette's app-data folder instead of polluting the repo
- repo ignores `Archive/` if an older local Archive folder still exists beside the code
- the state-store supports isolated config paths for tests
- verification now includes:
  - `npm run check`
  - `npm test`
  - `npm run verify`

## Workflow Hardening In Progress

- archive normalization now lives in a shared helper used by renderer, main, and state-store code
- publish policy now lives in an explicit backend helper instead of being buried in the service class
- frame render geometry, jitter, and pattern-markup logic now live in a dedicated frame-render helper
- workflow tests now cover:
  - archive normalization
  - publish simulation policy
  - frame render geometry and settings sanitization
  - backup/import state flow

## Implemented Areas

### Shell and app structure

- Electron main process, preload bridge, and renderer app are present
- state persistence is handled through backend storage rather than ad hoc renderer-only state
- smoke coverage exists for the pure Comment Generator, Frame Maker, and state-store layers

### Scheduler

- queue and scheduling flows exist
- calendar and editor flows exist
- publish-now flow exists, including local simulation paths when live token conditions are not available
- metrics and status surfaces exist in the UI

### Frame Maker

- builder controls exist in the renderer
- live preview and saved output paths exist
- settings, profiles, and imported assets persist
- current work is about preview fidelity, output quality, and reducing duplicated logic across layers

### Comment Generator

- bucket CRUD exists
- entry CRUD exists
- comment-generator state persists
- generated comments feed scheduler-side behaviour

### Onboarding

- configuration storage exists
- OAuth/token-management code exists
- onboarding UI hooks exist
- token/page testing paths exist
- this is intentionally not the current milestone target

## Immediate Priorities

1. improve reliability around archive, backup/import, and save/reload behaviour
2. split oversized renderer/backend responsibilities into clearer feature boundaries
3. add workflow-level verification for the main local app flows
4. keep documentation aligned with the real state of the app
5. return to Meta onboarding only after the local baseline is stable

## Notes For Resuming

Use these notes first when resuming Omelette work:

- `J:\Jane\Omelette\PLAN.md`
- `J:\Jane\Omelette\docs\current-state.md`
- `J:\Jane\Omelette\docs\milestones.md`
