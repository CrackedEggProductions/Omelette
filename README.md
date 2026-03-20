# Omlette

Omlette is the Cracked Egg Productions follow-up to AuntieBee. It will reuse the proven scheduler/calendar core but layer in a secure Meta onboarding flow plus customizable Frame Maker and Comment Generator modules before we polish the UI.

Current status:
- detailed requirements and milestones live in `PLAN.md`
- workspace skeleton created for `src`, `modules`, `docs`, and `build`
- scheduler/code migration will happen in a later sprint once the onboarding/token pipeline is in place

Next steps for development teams:
1. Flesh out the onboarding/token module at `modules/onboarding`.
2. Empower Frame Maker and Comment Generator modules with user-controlled configuration APIs.
3. Hook the new modules into the scheduler in `src` without migrating any tokens or page IDs.
