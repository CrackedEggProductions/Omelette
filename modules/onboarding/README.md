# Module: Onboarding & Token Manager

Responsibilities:
- present a first-launch wizard that guides users through connecting their Meta app/Page without embedding tokens.
- handle Facebook Login for Business, the standard permission grants, and exchange flows that return user and Page access tokens.
- persist `appId`, encrypted app credentials, redirect URI, granted scopes, user token, and selected Page tokens inside `config/omelette-config.json`.
- expose helpers for listing connected Pages, switching the primary Page, and testing the stored token.

`token-manager.js` orchestrates the OAuth run (port 45120 callback) and uses `oauth-client.js` helpers so the rest of the app can treat onboarding as a service. `configStore.js` encrypts secrets with Electron safe storage and refuses plaintext fallback. Update `config/omelette-config.json` when the wizard finishes, and call `testConnection()` to verify the Page token before scheduling.
