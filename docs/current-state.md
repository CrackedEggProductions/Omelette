# Omelette Current State

## Current repair release — 2026-10-01

Source version 0.7.5 introduces durable publication receipts and uncertainty holds, serialized cancellation/edit operations, stale-snapshot protection, recoverable archive cleanup, validated backup recovery, and fitted multi-image previews. The Worker identifies itself as 0.7.5-receipts-1 and requires migration 0003_publish_receipts.sql. The desktop Help menu shows its running version.

Local repair verification and packaging do not imply production deployment. Existing running Workflows must be inventoried before rollout; do not replay ambiguous jobs or restore old queue snapshots. Production tests need an explicitly designated test Page and 24 hours/two slots of observation. The historical duplicate reported on Your Favorite Transbian Auntie remains unattributed.

The older progress notes below describe the development baseline. Current release evidence is recorded in the Jane repair artifact directory and release handoff.

## Hardening Baseline Landed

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
- workflow tests now cover:
  - archive normalization
  - publish simulation policy
  - backup/import state flow
  - encrypted credential storage and legacy plaintext migration
  - renderer DOM and backend IPC contracts

## Implemented Areas

### Shell and app structure

- Electron main process, preload bridge, and renderer app are present
- state persistence is handled through backend storage rather than ad hoc renderer-only state
- smoke coverage exists for the Comment Generator, scheduler backend, and state-store layers

### Scheduler

- queue and scheduling flows exist
- calendar and editor flows exist
- publish-now flow exists, including local simulation paths when live token conditions are not available
- connection and publishing status surfaces exist in the UI
- scheduled Page posts now retain canonical Meta IDs and avoid treating photo object IDs as feed post IDs
- first-comment delivery supports a hosted D1 job path with webhook-first and polling-fallback reconciliation
- installs without a hosted connection retain duplicate-safe desktop comment delivery
- cloud post handoff supports durable metadata/media upload, Workflow arming, offline publication, exact-comment confirmation, cancellation, replacement revisions, status refresh, and private-media cleanup
- ambiguous Meta writes never fall back to a second local or cloud write
- cloud ownership blocks competing local publish/edit/delete actions until cancellation is confirmed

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
- hosted onboarding now requests Page webhook metadata permission and can persist an encrypted hosted connection secret
- cloud handoffs default off and can only be enabled after hosted onboarding is complete
- non-secret Worker health reports D1, KV, R2, Workflow, and required configuration readiness
- `docs/cloudflare-setup.md` and the bundled Help page document staging bindings, secrets, Meta configuration, canary validation, and rollback
- staging bindings, secrets, Meta configuration, and a live test-Page canary have not yet been created or run

## Immediate Priorities

1. walk through the Cloudflare staging guide with explicit account/resource confirmation at each external gate
2. resolve or work around the Wrangler 4.127.1 Windows dry-run exit hang without speculative dependency changes
3. run the non-production Page matrix with Omelette closed before publication
4. keep production disabled until the staging acceptance window passes
5. set package version `0.7.0` and build an installer only after those gates pass

## Notes For Resuming

Use these notes first when resuming Omelette work:

- `J:\Jane\Omelette\PLAN.md`
- `J:\Jane\Omelette\docs\current-state.md`
- `J:\Jane\Omelette\docs\milestones.md`
