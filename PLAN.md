# Omlette Product Plan

## Purpose
Omlette is the next Cracked Egg Productions release, taking the proven scheduler/calendar core from AuntieBee and wrapping it in a user-friendly onboarding flow plus configurable Frame Maker and Comment Generator modules. The focus for this round is still practical product scaffolding, but Frame Maker now has enough surface area that its next scope needs to be treated as real implementation work rather than placeholder planning.

## Goals

1. **Strong onboarding/token management** - provide a guided wizard that negotiates with Meta to obtain the required user and Page access tokens, stores credentials securely, and lets the user add/remove Pages at any time.
2. **Frame Maker module** - expose a palette/pattern system, allow importing custom graphics (backgrounds, frames, corner icons), persist the user's selected combinations, and move from preview-only behaviour to saved assembled frame outputs.
3. **Comment Generator module** - let users define the structure: how many fields exist and how many entries per field, and drive the scheduler's comments using those buckets.
4. **Scheduler reuse** - keep the existing publishing/queue/calendar logic as-is for now, but ensure the new onboarding and modules feed their settings into that runtime.

## Milestones

1. **Workspace & documentation**
   - Create the Omlette workspace (`C:\jane\Omlette`) with shared gitignore/README placeholders.
   - Draft the high-level requirements and module notes.
2. **Onboarding/token manager**
   - Define a configuration store for Meta credentials (app ID, secret, redirect URI, user token, Page token, Page ID, scopes).
   - Build the onboarding wizard flow (first launch wizard + modal for adding Page tokens later) that handles OAuth (Facebook Login) without exposing raw tokens.
   - Add diagnostics (test button, token refresh checks, permission awareness).
3. **Frame Maker module**
   - Identify data model for palettes, patterns, backgrounds, frames, corner icons, profiles, and saved outputs.
   - Implement import paths for user graphics and allow saving named profiles.
   - Create settings UI that matches scheduler structure and exposes locking (pin preferred palette/pattern combos).
   - Replace the placeholder preview/process path with a real render-and-save flow for assembled frames.
   - Standardise size-like frame controls as sliders, starting with border thickness and then extending to other obvious on-screen sizing inputs.
   - Add a jitter toggle with explanatory copy so each generated frame can introduce mild controlled variation when requested.
4. **Comment Generator module**
   - Define schema for configurable fields and buckets, including CRUD operations.
   - Integrate comment buckets into scheduler posting (randomization, selection, editable fallback).
5. **Integration & verification**
   - Connect onboarding settings to queue/publisher (no embedded tokens).
   - Ensure Frame Maker and Comment Generator selections persist across launches and inform the scheduler.
   - Document verification steps (test connection, sample publish, customising frame/comment data).

## Immediate Frame Maker Scope

The current Frame Maker pass should deliver these concrete outcomes:

- users can save an assembled frame result instead of only confirming a preview placeholder back onto a queue item
- border thickness becomes a slider
- size-like controls continue to prefer sliders wherever that interaction is clearer
- a jitter toggle exists in the builder with copy explaining that it creates mild variation on each generation to help avoid repetitive flags in Facebook's algorithm

## Risks & unknowns

- Meta onboarding flow must be secure and hide tokens; storage decisions still affect polish and recovery flows.
- Frame Maker import paths may require bundler adjustments once we start loading custom graphics into the Electron app.
- Comment Generator data needs consistent serialization so scheduler draws from the right bucket.
- Frame Maker backend rendering is still stubbed in `src/backend/service.js`, so saved-frame work depends on replacing that placeholder first.

## Next action

- For Frame Maker, replace the stub render path with a real output pipeline, then wire in saved-frame UX, slider-first sizing controls, and jitter persistence.
