# Omelette Meta Worker

This Worker keeps first-comment delivery alive after the Omelette desktop app closes.
It combines the existing OAuth handoff with Page `feed` webhooks, D1-backed comment
jobs, and a one-minute Cron reconciliation fallback.

## Bindings

- `OMELETTE_DB`: D1 database. Apply `migrations/0001_initial.sql`.
- `OMELETTE_AUTH_HANDOFF`: KV namespace for one-use, ten-minute OAuth handoffs.
- `META_APP_ID`, `META_APP_SECRET`, `META_REDIRECT_URI`: Meta app configuration.
- `META_WEBHOOK_VERIFY_TOKEN`: random secret used for Meta's webhook challenge.
- `OMELETTE_TOKEN_ENCRYPTION_KEY`: base64url-encoded 32-byte AES-GCM key.

All values except the public app ID and redirect URI must be configured as Worker
secrets. Never put real identifiers, tokens, or secrets in `wrangler.jsonc`.

## Routes

- `GET /omelette/auth/health`
- `GET /omelette/auth/config`
- `GET /omelette/auth/callback`
- `POST /omelette/auth/handoff`
- `GET|POST /omelette/meta/webhook`
- `PUT|GET /omelette/comment-jobs/{commentJobId}`

## Staging Deployment Gate

Wrangler is intentionally not installed in the desktop project. Before deployment,
approve a project-scoped Wrangler dev dependency, replace only the staging binding
IDs, configure secrets interactively, apply the migration, and validate with a
non-production Meta app and Page. Production resources must remain separate.
