# Architecture Notes

This document will capture the relationships between the scheduler core, onboarding/token manager, Frame Maker, and Comment Generator. For now, the plan is:

- **Scheduler core** (from AuntieBee) remains the source of truth for queueing/publishing and calendar display.
- **Onboarding/token manager** provides Meta credentials and Page metadata via a secure configuration store; the scheduler reads from that store instead of embedding tokens.
- **Frame Maker** exposes palette/pattern/background customization; the scheduler consumes those settings to style posts.
- **Comment Generator** produces structured comment data that the scheduler uses when publishing the first comment.

Later drafts will detail the data contracts between these modules and the storage format for user-generated assets.
