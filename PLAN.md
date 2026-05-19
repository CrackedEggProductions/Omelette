# Omelette Plan

## Purpose

This plan reflects the current sequencing for Omelette.
The app is no longer in early scaffolding for Comment Generator.
It is now in a tuning and hardening phase, with Meta token onboarding intentionally deferred until the end.

## Current Product Direction

Omelette remains the Cracked Egg Productions follow-up to AuntieBee.
It keeps the scheduler/calendar core, adds Comment Generator controls around that core, and will only tackle the full Meta onboarding/token flow after the local app experience is stable.

## Current Phase

The project is entering a tuning phase.

That means the priority order is now:

1. tune the existing local app flows
2. harden persistence and user experience
3. verify integration between scheduler and Comment Generator
4. leave Meta token onboarding until last

## Hardening Baseline

The current hardening baseline now includes:

- repo-safe basic Archive behaviour
- isolated state-store paths for tests
- `npm test` and `npm run verify`
- shared archive and publish workflow helpers

This baseline is not the end state.
It is the minimum footing Omelette needed before more workflow work.

## What Exists Now

### Scheduler core

- queue, calendar, editor, and publish/simulate flows exist in the app
- current work should assume the scheduler is present and usable enough to tune rather than rebuild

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

### 1. Tune Comment Generator

Focus on:

- bucket UX clarity
- editing flow and save behaviour
- output quality when generating first comments
- scheduler integration edge cases
- naming, ordering, and inclusion behaviour

### 2. Harden local app behaviour

Focus on:

- persistence reliability
- renderer/preload/backend interaction stability
- status messaging
- archive/backup/import-export sanity
- reducing brittle UI behaviour before adding more product surface

### 3. Refresh documentation as reality changes

- keep the written state aligned with implemented behaviour
- remove stale notes rather than stacking new ones on top

### 4. Meta onboarding last

When the app is tuned and stable, return to:

- secure Meta OAuth flow
- token storage and page management
- diagnostics and permission validation
- end-to-end publish validation against real credentials

## What Is No Longer Current

The following older assumptions should be treated as outdated:

- Meta onboarding is not the next milestone
- the project should not be described as mostly scaffold-stage

## Risks And Open Questions

- some current repo changes are still uncommitted, so the app is mid-stream rather than at a settled release point
- docs may drift quickly if tuning decisions keep happening only in code
- the Meta onboarding code may need re-evaluation later because it is being deferred while the rest of the app evolves

## Working Rule

For the current phase, treat Omelette as a local-first tuning job.
Prefer improving the existing app behaviour over adding more unfinished surface area.
Only after that should the project move into final Meta onboarding/token work.

## Reference Docs

When Omelette is ready to return to Meta onboarding work, start with:

- `docs/meta-onboarding-wizard-spec.md`
