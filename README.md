# Omelette

Omelette is Cracked Egg Productions' local-first scheduling app. The scheduler, Comment Generator, archive handling, metrics view, and local persistence are already in the repo; the project is no longer in scaffold-stage.

## Current Status

- Omelette is in a tuning and hardening phase.
- Meta onboarding and token rollout still exist in the codebase, but they are intentionally deferred until the local app is stable.
- The main implementation pressure is now reliability, workflow polish, and clearer boundaries between renderer, preload, and backend code.

## Verification

- `npm run check` runs syntax checks across the main app files.
- `npm test` runs smoke tests for the Comment Generator, scheduler backend, and state-store layers.
- `npm run verify` runs both checks together.
- `npm run dist` builds the Windows NSIS installer into `dist/`.
- `npm run build:win` writes the packaged Windows app to `dist/`.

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
