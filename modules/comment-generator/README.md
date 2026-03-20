# Module: Comment Generator

Goals:
- allow the user to define how many fields exist and how many entries (“buckets”) each field contains.
- provide management UI for adding/removing fields, re-ordering entries, and tagging/prioritizing specific comments.
- expose an API so the scheduler can draw from those buckets when posting the first comment or follow-up interactions.
- ensure user data is persisted (e.g., JSON configuration) and easily backed up or imported.

Extension ideas: seeded templates, comment tone tagging, frequency controls.
