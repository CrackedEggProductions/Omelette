# Omelette Plan

## Purpose

This plan reflects the current sequencing for Omelette.
The app is no longer in early scaffolding for Frame Maker or Comment Generator.
It is now in a tuning and hardening phase, with Meta token onboarding intentionally deferred until the end.

## Current Product Direction

Omelette remains the Cracked Egg Productions follow-up to AuntieBee.
It keeps the scheduler/calendar core, adds Frame Maker and Comment Generator controls around that core, and will only tackle the full Meta onboarding/token flow after the local app experience is stable.

## Current Phase

The project is entering a tuning phase.

That means the priority order is now:

1. tune the existing local app flows
2. harden persistence and user experience
3. verify integration between scheduler, Frame Maker, and Comment Generator
4. leave Meta token onboarding until last

## Hardening Baseline

The current hardening baseline now includes:

- shared Frame Maker defaults/contracts
- repo-safe basic Archive behaviour
- isolated state-store paths for tests
- `npm test` and `npm run verify`
- shared archive/publish/frame-render workflow helpers

This baseline is not the end state.
It is the minimum footing Omelette needed before more workflow work.

## What Exists Now

### Scheduler core

- queue, calendar, editor, and publish/simulate flows exist in the app
- current work should assume the scheduler is present and usable enough to tune rather than rebuild

### Frame Maker

- builder UI exists
- border thickness is already a slider
- jitter toggle already exists
- live preview wiring exists
- saved/generated frame rendering exists in the backend
- profile and working-setting persistence already exist
- imported asset support exists for backgrounds, frames, and corner graphics

### Comment Generator

- configurable buckets/fields exist
- CRUD flows exist in the UI and backend
- persisted comment-generator state exists
- generator output is already connected to scheduler-side comment creation paths

### Onboarding

- onboarding and token-management code exists in the codebase
- UI hooks and service plumbing exist
- this is not the current implementation target
- full Meta onboarding polish and rollout come last

## Immediate Priorities

### 1. Tune Frame Maker

Focus on:

- preview accuracy versus saved output
- geometry and spacing quality
- pattern quality and visual balance
- imported asset behaviour across sessions
- profile usability and settings clarity
- eliminating awkward or redundant controls

### 2. Tune Comment Generator

Focus on:

- bucket UX clarity
- editing flow and save behaviour
- output quality when generating first comments
- scheduler integration edge cases
- naming, ordering, and inclusion behaviour

### 3. Harden local app behaviour

Focus on:

- persistence reliability
- renderer/preload/backend interaction stability
- status messaging
- archive/backup/import-export sanity
- reducing brittle UI behaviour before adding more product surface

### 4. Refresh documentation as reality changes

- keep the written state aligned with implemented behaviour
- remove stale notes rather than stacking new ones on top

### 5. Meta onboarding last

When the app is tuned and stable, return to:

- secure Meta OAuth flow
- token storage and page management
- diagnostics and permission validation
- end-to-end publish validation against real credentials

## What Is No Longer Current

The following older assumptions should be treated as outdated:

- Frame Maker is not merely preview-only planning work anymore
- border-thickness slider and jitter toggle are not future scope items anymore
- Meta onboarding is not the next milestone
- the project should not be described as mostly scaffold-stage

## Risks And Open Questions

- some current repo changes are still uncommitted, so the app is mid-stream rather than at a settled release point
- docs may drift quickly if tuning decisions keep happening only in code
- imported asset persistence and render consistency still need practical verification
- the Meta onboarding code may need re-evaluation later because it is being deferred while the rest of the app evolves

## Working Rule

For the current phase, treat Omelette as a local-first tuning job.
Prefer improving the existing app behaviour over adding more unfinished surface area.
Only after that should the project move into final Meta onboarding/token work.

## Reference Docs

When Omelette is ready to return to Meta onboarding work, start with:

- `docs/meta-onboarding-wizard-spec.md`
