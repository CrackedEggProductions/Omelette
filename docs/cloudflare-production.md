# Omelette production cloud scheduling

Deployed on 2026-09-06 with Ro's authorization. The installed desktop app uses
the production Worker at `https://omelette-auth.rochelle-0c9.workers.dev`.

## Deployment configuration

Use `worker/wrangler.production.jsonc` for production. The existing
`worker/wrangler.jsonc` remains staging-only.

| Resource | Production |
| --- | --- |
| Worker | `omelette-auth` |
| Entrypoint | `worker/src/entry.js` |
| Meta app | `800381186101366` |
| Callback | `https://omelette-auth.rochelle-0c9.workers.dev/omelette/auth/callback` |
| D1 | `omelette-meta-production` |
| Private R2 bucket | `omelette-media-production` |
| Workflow | `omelette-post-workflow-production` |
| Cron | Every minute |
| KV | Existing production `OMELETTE_AUTH_HANDOFF` |

Production and staging use separate D1 databases, R2 buckets, Workflows, KV
namespaces, Meta apps, and encryption keys. Keep this separation when updating.
R2 public access is disabled.

The existing production `META_APP_SECRET` was preserved. The Worker also requires
`META_WEBHOOK_VERIFY_TOKEN`, `OMELETTE_TOKEN_ENCRYPTION_KEY`, and
`OMELETTE_CONTENT_ENCRYPTION_KEY`. The encryption keys must each encode exactly
32 random bytes as base64url. Provision secrets through Wrangler stdin; never
print or save plaintext values. Do not regenerate encryption keys for an
existing database without a migration: stored credentials and post content
depend on them.

## Verified update sequence

Run from `J:\Jane\Omelette` in PowerShell. Review and back up the deployed version
before any production update. Apply both database migrations before deploying
code that starts the scheduled handler.

```powershell
npm run verify
.\node_modules\.bin\wrangler.cmd d1 migrations apply omelette-meta-production --remote --config worker/wrangler.production.jsonc
.\node_modules\.bin\wrangler.cmd deploy --config worker/wrangler.production.jsonc --keep-vars
.\node_modules\.bin\wrangler.cmd d1 migrations list omelette-meta-production --remote --config worker/wrangler.production.jsonc
Invoke-RestMethod 'https://omelette-auth.rochelle-0c9.workers.dev/omelette/auth/health'
```

Expected: tests pass, no unapplied migrations, and health `ready: true` with
every binding and configuration flag true. Health checks presence only; also
verify schema and connection behavior. Existing secrets survive a normal
deployment; see [Cloudflare's deployment documentation](https://developers.cloudflare.com/workers/wrangler/commands/workers/).

## Desktop connection

After migration from the old authentication-only Worker, close earlier login
tabs and start one fresh **Connect Facebook** browser flow. Complete Page
selection with **Finish Onboarding**, then close and reopen Settings to refresh
the Cloud Publishing checkbox. The old Worker did not issue cloud credentials.

Enabling Cloud Publishing affects newly added posts. Existing queue entries
remain local. Keep Omelette running for those entries. For a new cloud post,
wait for **Cloud armed | Safe to close** before quitting.

## Deployment evidence and remaining checks

- Deployed version: `0b7f6013-e35f-412c-9b81-53b62197c909`.
- `npm run verify`: 250 passed, 0 failed; syntax checks passed.
- Both `0001_initial.sql` and `0002_post_jobs.sql` applied and read back.
- Production health returned HTTP 200 and all readiness flags true.
- Unauthenticated post status GET returned 401; unsigned webhook POST returned 403.
- Production Workflow listed with script `omelette-auth` and class `PostWorkflow`.
- Staging remained healthy. `omx doctor`: 12 passed, 0 warnings, 0 failed.
- A fresh production browser authorization completed at 19:46:13 NZST on
  2026-09-06. The installed profile received cloud credentials and four Pages.
- Real publication with the desktop fully quit remains an acceptance check.
  No diagnostic post was created as part of infrastructure verification.
- Meta app-level webhook registration and Page subscription results require
  separate verification; the success banner does not prove webhook delivery.
  Core post Workflows publish independently of webhooks.

Before-deployment source and binding metadata are stored under
`J:\Jane\Artifacts\Omelette-Production-20260906`, alongside the verified bundle
and test log. The previous version was
`a17f3b6b-3f86-44d6-977c-df6b45665b0d`.

Do not roll back blindly once production cloud jobs exist: the old Worker has
no post scheduler. Account for armed Workflows and database contents first.

## 0.7.1 webhook permission correction, 2026-09-07

The subscription failure was traced to saved OAuth scopes from the old app:
`pages_manage_metadata` was missing. Facebook confirmed this with HTTP 403,
error code 200, on all four Page subscription queries.

Version 0.7.1 merges current required permissions into hosted reconnects while
preserving configured extras. It also refreshes cloud readiness after onboarding
and warns when Page subscriptions fail. The production Worker now retains a
redacted error message and code instead of silently returning false.

New installers are under `dist/windows-0.7.1` and `dist/linux-0.7.1`. Use these
for the permission repair. The earlier 0.7.0 installers remain available.
After updating, run a fresh Facebook connection to obtain the missing permission;
updating the executable cannot grant permission to an existing token.

Verification: 254 tests passed; both packaged applications match the tested
onboarding source. The Linux Debian validator checked all 81 payload files,
checksums, permissions and desktop integration. Actual Linux execution and
closed-app production publication remain acceptance checks.


## D1 quota repair deployed — 2026-09-15

Ro upgraded to Workers Paid and authorized investigation and repair. Production
D1 access recovered after one transient API 7403 error; existing CLI login was
confirmed to have the correct account and D1 permissions.

Cloudflare metrics confirmed the cause: the every-minute retention UPDATE wrote
121,571 of 123,178 total rows over the preceding 24 hours (1,415 executions).
It cleared terminal comment-job text older than seven days even when already
empty. At verification, 94 rows matched the old query and zero matched the fix.
The new predicate requires nonempty comment_text or post_message. No schema,
credential, schedule, or billing changes were made by Codex.

- Previous production version: 94c5c0ba-8d9d-4f5f-b6a7-484c2eb56952.
- Deployed version: e2a68b5e-1cfc-4472-adda-46774935bbe9.
- Downloaded previous Worker and compared candidate: exactly one SQL line differs.
- Downloaded deployed Worker matches the tested bundle byte-for-byte; SHA256
  0abf6c77ecfe0ae0bead576635a7e06818d017519bcf91fd1be3226befee141d.
- Live D1 insights: new predicate executed once, totalRowsWritten 0. Earlier
  one-hour query data still includes pre-deployment writes; 24-hour totals will
  not immediately fall to zero.
- Production health: HTTP 200, ready true, all bindings/configuration true.
- Migration list: No migrations to apply. No migration was executed.
- npm run verify: exit 0, 262 passed, 0 failed, 1 skipped; syntax checks passed.
- omx doctor: 11 passed, 1 existing explore-routing warning, 0 failed.
- Morning jobs at 09:00 and 10:00 NZST on September 15: D1 waiting, zero attempts,
  no last_error; both Workflows successfully reached their scheduled sleep.
  Actual publication at those future times remains to be observed.
- Three older September 11 jobs already have Meta post IDs but remain retrying
  for comment confirmation/media finalization. They are separate follow-up work;
  no restarts or duplicate publication attempts were triggered during this repair.

Full verification exposed a separate desktop backup collision: snapshots made
within one millisecond could overwrite exported backups. Fixed state-store.js
with ordered unique timestamps and exclusive file creation; deterministic
fixed-clock and concurrent/restart regressions pass. This desktop change is
source-only, not installed. The cloud quota fix needs no desktop reinstall.
Backups of those files end in .bak-20260915-065052. Earlier retention source/test
backups end in .bak-20260915-064142.

Evidence and Worker rollback copies:
/home/rochelle/Jane/Artifacts/omelette-d1-20260915/
Includes production-before.multipart, production-before.js,
production-after.multipart, bundle/entry.js, verify.log, and
retention-metrics-after.json.

Linux deployment used the existing compatible Wrangler 4.127.1 cache because
the project's restored node_modules contains Windows workerd:

    node /home/rochelle/.npm/_npx/b34d16bfa8dfb2c4/node_modules/wrangler/bin/wrangler.js deploy --config worker/wrangler.production.jsonc --keep-vars

Run from /home/rochelle/Jane/Omelette. The earlier PowerShell instructions above
are historical. No dependencies were installed or changed for this repair.
