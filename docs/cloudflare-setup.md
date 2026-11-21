# Omelette Cloudflare Staging Setup

Status: pre-release staging guide for Omelette v0.7.0

This guide stops before production. Work through one section at a time. Do not
create production resources, enable a live Page schedule, or paste secrets into
chat, screenshots, tracked files, command history, or logs.

## A. Before touching Cloudflare

### What Ro does

1. Sign in to the intended Cloudflare account and confirm it is on the Workers Free plan.
2. Open **Storage & databases > R2 > Overview**. If R2 is not enabled, complete its subscription checkout. R2 has a free allowance but still requires an R2 subscription and may require billing details.
3. Create Cloudflare budget notifications before uploading media.
4. Confirm access to a non-production Facebook Page and the Meta developer app.

### What Codex checks

- The staging names are `omelette-meta-staging`, `omelette-media-staging`, and `omelette-post-workflow-staging`.
- `worker/wrangler.jsonc` contains no real secret and no production resource ID.
- R2 remains Standard storage and private. Never enable `r2.dev` or a public custom domain.

### Expected result

The account, billing boundary, staging Page, and budget alerts are understood before any resource is created.

### If it fails

Stop. Do not substitute a production Page or another Cloudflare account.

## B. Authenticate project-scoped Wrangler

Run from `J:\Jane\Omelette` in PowerShell:

```powershell
npx wrangler --version
npx wrangler login
npx wrangler whoami
```

Expected version: `4.127.1`. The browser login must name the intended account.
`whoami` may show account identifiers; those are not secrets, but do not publish them.

If browser login stalls, cancel it and run `npx wrangler login --device`. To switch
accounts, run `npx wrangler logout`, then log in again. Logout does not delete resources.

## C. Create staging resources

These commands change the selected Cloudflare account. Run each only after confirming its name:

```powershell
npx wrangler d1 create omelette-meta-staging --location oc
npx wrangler kv namespace create OMELETTE_AUTH_HANDOFF_STAGING --config worker/wrangler.jsonc
npx wrangler r2 bucket create omelette-media-staging --location oc
```

An older `OMELETTE_AUTH_HANDOFF` namespace already exists in this account; do not
reuse or modify it. Copy the returned staging D1 database ID and staging KV namespace ID into the matching placeholders
in `worker/wrangler.jsonc`. These IDs are identifiers, not secrets. Do not change the
R2 bucket name or Workflow name. Workflows are provisioned by configuration/deploy;
there is no separate bucket-style Workflow create command.

Verify without writing data:

```powershell
npx wrangler d1 list
npx wrangler kv namespace list
npx wrangler r2 bucket list
npx wrangler types worker/worker-configuration.d.ts --config worker/wrangler.jsonc
```

The lists must contain only the expected staging resources. Do not delete an
unexpected resource; stop and identify the account/config mismatch.

## D. Apply and verify D1 migrations

Both migration files must apply to the remote staging database:

```powershell
npx wrangler d1 migrations apply omelette-meta-staging --remote --config worker/wrangler.jsonc
npx wrangler d1 migrations apply omelette-meta-staging --remote --config worker/wrangler.jsonc
npx wrangler d1 execute omelette-meta-staging --remote --config worker/wrangler.jsonc --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

The second migration run must report no unapplied migration. The query must include
`connections`, `page_connections`, `comment_jobs`, `post_jobs`, `post_media`,
`post_job_events`, `post_comment_jobs`, and `webhook_receipts`.

If migration fails, keep the database. Wrangler rolls back the failed migration and
retains earlier successful migrations. Record the exact error; never delete and recreate
the database as an automatic recovery step.

## E. Configure public values and secrets

After the staging Worker hostname is known, add these public values to the `vars`
object in `worker/wrangler.jsonc`:

- `META_APP_ID`: the Meta app ID
- `META_REDIRECT_URI`: `https://<staging-worker-host>/omelette/auth/callback`

Never put these secret values in `vars` or source control:

- `META_APP_SECRET`
- `META_WEBHOOK_VERIFY_TOKEN`
- `OMELETTE_TOKEN_ENCRYPTION_KEY`
- `OMELETTE_CONTENT_ENCRYPTION_KEY`

Set the Meta app secret interactively. Wrangler does not echo the entered value:

```powershell
npx wrangler secret put META_APP_SECRET --config worker/wrangler.jsonc
```

Create a random webhook verify token in a password manager. Enter the same value
directly in Wrangler and later in Meta's webhook form:

```powershell
npx wrangler secret put META_WEBHOOK_VERIFY_TOKEN --config worker/wrangler.jsonc
```

Generate each encryption key and pipe it directly to Wrangler without displaying or saving it:

```powershell
powershell -ExecutionPolicy Bypass -File worker\scripts\set-generated-secret.ps1 -Name OMELETTE_TOKEN_ENCRYPTION_KEY
powershell -ExecutionPolicy Bypass -File worker\scripts\set-generated-secret.ps1 -Name OMELETTE_CONTENT_ENCRYPTION_KEY
```

`wrangler secret put` creates/deploys a Worker version. Do not run these commands
until the staging Worker exists and Ro has approved the staging deployment gate.
Verify only secret names/presence in **Workers & Pages > omelette-meta-worker-staging >
Settings > Variables and Secrets**. Cloudflare does not reveal stored secret values.

Rotating either encryption key makes data encrypted with the old key unreadable.
Do not rotate without a compatibility migration for existing connections/jobs.

## F. Configure the Meta developer app

Use only the staging hostname and test Page.

1. Add the OAuth redirect URL ending `/omelette/auth/callback`.
2. Add the Page webhook callback ending `/omelette/meta/webhook`.
3. Enter the same webhook verify token used in Cloudflare.
4. Request `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`,
   `pages_manage_engagement`, `pages_manage_metadata`, and `business_management`.
5. Subscribe the test Page to the `feed` webhook field.

The Meta app secret and webhook verify token remain secret. Callback URLs, app ID,
Page ID, D1 ID, and KV namespace ID are identifiers and may be stored in configuration.

If webhook verification fails, compare the callback URL and verify token directly in
the two dashboards. Do not paste either secret into chat or a diagnostic command.

## G. Deploy and prove staging health

Before deployment:

```powershell
npm run verify
npx wrangler deploy --dry-run --config worker/wrangler.jsonc
```

Known local issue: Wrangler 4.127.1 currently prints a valid dry-run bundle and all
bindings on this Windows machine, then may remain open after `--dry-run: exiting now.`
Do not confuse that exit-hook hang with a bundle error. It is recorded under
`.omx/distill/failures/20260901-082957-wrangler-dry-run-exit-hang.md`.

Deployment is an explicit user gate:

```powershell
npx wrangler deploy --config worker/wrangler.jsonc
```

Then verify without creating a post:

```powershell
Invoke-RestMethod "https://<staging-worker-host>/omelette/auth/health"
```

Expected JSON includes `ok: true`, `ready: true`, `contractVersion:
0.7.0-pre-release`, Graph version `v26.0`, and `true` readiness booleans for D1,
KV, R2, Workflow, and required configuration. It never returns secret values.

In Cloudflare, inspect **Workers & Pages**, **D1**, **R2**, and **Workflows** metrics.
Do not enable cloud publishing in Omelette yet.

## H. Connect Omelette and run one canary

1. Complete Meta onboarding in the staging build and select only the test Page.
2. Confirm Settings shows Cloud Publishing Staging as ready but disabled.
3. Enable cloud handoffs for newly created posts. Existing queue items remain local.
4. Create one future single-image post with at least 30 minutes lead time.
5. Wait for `Cloud armed | Safe to close`, then close Omelette.
6. Inspect the deterministic Workflow instance:

```powershell
npx wrangler workflows instances describe omelette-post-workflow-staging <workflow-instance-id> --config worker/wrangler.jsonc
```

Confirm exactly one visible Page post, exactly one matching first comment when supplied,
a completed D1 job, and R2 media deletion. Reopen Omelette and refresh cloud status.

If any ID or write is ambiguous, do not retry manually. Leave the job in reconciliation
or needs-attention and inspect Worker/Workflow logs without printing content or tokens.

## I. Stop, rollback, and later promotion

To stop new handoffs, turn off **Enable cloud handoffs for newly created posts** in
Omelette Settings. Existing armed jobs remain observable and cancellable.

Use `Cancel cloud` only before the job begins publishing. If cancellation reports a
publishing/live conflict, do not publish locally. Use `Refresh cloud` until the canonical
result is known.

For a bad Worker deployment, use Cloudflare's Worker version rollback while preserving
D1 and R2. Never delete D1/R2 as rollback. Reinstall v0.6.1 only after backing up local
Omelette state, and do not let v0.6.1 publish an item still owned by Cloudflare.

Production promotion is not part of this guide. It requires distinct production D1,
KV, R2, Workflow, secrets, Meta callbacks, and a separate approved canary after the
staging acceptance window.

## Current free-tier reference

As of 2026-09-01, official Cloudflare documentation lists Workers Free at 100,000
requests/day; D1 Free at 5 million rows read/day, 100,000 rows written/day, and 5 GB;
and R2 Standard free usage at 10 GB-month storage, 1 million Class A operations/month,
10 million Class B operations/month, with free egress. Check the linked official pricing
pages again before production because limits and billing rules can change.

## Official references

- https://developers.cloudflare.com/workers/wrangler/
- https://developers.cloudflare.com/workers/wrangler/commands/general/
- https://developers.cloudflare.com/workers/wrangler/commands/workflows/
- https://developers.cloudflare.com/workers/configuration/secrets/
- https://developers.cloudflare.com/d1/wrangler-commands/
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/kv/get-started/
- https://developers.cloudflare.com/r2/get-started/
- https://developers.cloudflare.com/r2/pricing/
- https://developers.cloudflare.com/r2/buckets/public-buckets/
