# Omelette Milestones

## Active Milestone

### Hardening Baseline

Status: complete

This milestone existed to get Omelette into a safer working shape before more feature work or Meta rollout.

Completed in this baseline:

- shared Frame Maker contract/defaults
- renderer access to Frame Maker defaults through preload
- basic Archive mode moved into Omelette app data
- `Archive/` ignored at the repo level
- isolated state-store config paths for tests
- `npm test` and `npm run verify`
- smoke coverage for Comment Generator, Frame Maker, and state-store behaviour

## Next Milestone

### Workflow Hardening

Status: in progress

Focus:

1. split `src/app.js` and `src/backend/service.js` into clearer feature-oriented boundaries
2. add workflow-level checks around archive, backup/import, publish simulation, and frame output
3. tighten save/reload confidence and reduce brittle renderer/backend coupling
4. only after that reopen the Meta onboarding milestone

Progress landed so far:

- shared archive normalization helper
- extracted publish-policy helper
- extracted frame-render helper
- workflow tests for archive, publish policy, and frame rendering

## Milestone Rule

Do not treat Meta onboarding as the next milestone unless the local app flows above are stable enough to trust.
