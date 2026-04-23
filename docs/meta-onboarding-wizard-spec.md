# Meta Onboarding Wizard Spec

## Purpose

Define the Omelette onboarding wizard that gives a non-technical user a SocialBee-style connection flow for Facebook Pages without asking the user to manually generate or paste tokens.

The wizard should let a user:

1. connect Meta/Facebook through Meta's own login and consent flow
2. approve the permissions Omelette needs
3. select one or more Pages they manage
4. store the resulting Page tokens locally for Omelette
5. verify that Omelette can publish before the user reaches the scheduler

This document covers product behavior, technical design, security boundaries, and phased implementation.

## Product Goal

The user experience should feel like:

1. open Omelette for the first time
2. click `Connect Facebook`
3. finish Meta login in the browser
4. return to Omelette
5. pick Pages
6. see `Connected`

The user should never have to:

- create tokens manually
- paste access tokens into Omelette
- understand Graph API terminology
- enter Facebook credentials directly into Omelette

## Non-Goals

This wizard is not meant to:

- bypass Meta App Review, Advanced Access, or Business Verification
- collect or store the user's Facebook password
- make token expiry or revocation disappear
- support arbitrary third-party business assets before Omelette's own app review posture is ready

## Platform Reality

Omelette can automate the user-facing token flow, but it still depends on Meta's platform rules.

Current Meta constraints that should be assumed:

- Page posting requires reviewed Page permissions, including `pages_manage_posts`
- Page discovery/selection requires Page-read/list permissions such as `pages_show_list` and `pages_read_engagement`
- production use may require `App Review`, `Advanced Access`, and `Business Verification`

Private user installs do not remove those requirements if all users connect through the same Omelette Meta app.

## Recommended User Experience

### First-launch flow

1. Welcome screen
   - Explain that Omelette connects through Meta's secure login page.
   - Explain that Omelette never asks for the user's Facebook password directly.

2. Connection prep
   - Show a short checklist:
     - you must be an admin or have the required role on the Page
     - have Facebook open in your browser if desired
     - Omelette will open a browser window to Meta

3. Connect Meta
   - Button: `Connect Facebook`
   - Omelette launches the system browser to the Meta OAuth URL.

4. Browser authorization
   - User logs in with Meta directly.
   - User grants the requested permissions.

5. Return to Omelette
   - Omelette receives the callback locally and exchanges the returned code for tokens.
   - Omelette fetches the Pages available to the user.

6. Page selection
   - Show all Pages Omelette can access.
   - Let the user select one or more Pages.
   - Let the user mark a default publishing Page.

7. Verification
   - Run a token and permissions validation pass for each selected Page.
   - Show:
     - Connected
     - Needs reconnect
     - Missing permissions
     - No posting access

8. Finish
   - Save the chosen Pages and tokens.
   - Route the user into the main app.

### Reconnect flow

The wizard must also support a reconnect path from settings:

- `Reconnect Meta`
- `Add another Page`
- `Switch default Page`
- `Remove Page`
- `Retest connection`

## UX Requirements

- Use the system browser, not an embedded credential form.
- Show progress through explicit steps.
- Surface plain-language error states.
- Never show raw token strings in the normal UI.
- Show exactly which Pages are connected and which are not.
- Keep the happy path under three minutes.

## Technical Terms

- User access token: token returned after Facebook Login / OAuth approval
- Long-lived user token: extended-lifetime token obtained by exchange
- Page access token: token used to publish to a specific Page
- Default Page: Page Omelette uses when the user has not selected another destination

## Recommended Technical Architecture

### Flow shape

Recommended architecture:

1. Electron renderer starts onboarding through preload/backend
2. backend creates OAuth URL with state + PKCE or state-only flow, depending on Meta support in the chosen path
3. Omelette opens the system browser
4. Meta redirects to a local callback receiver on the machine
5. backend validates state and exchanges code for tokens
6. backend fetches Pages and stores local connection records
7. renderer presents Page selection and verification results

### Callback strategy

Preferred initial callback strategy:

- local loopback callback on a fixed or discoverable localhost port

Rationale:

- works well for desktop software
- avoids forcing a hosted backend on day one
- matches Omelette's current local-first architecture

Fallback strategy if loopback proves fragile:

- small Omelette companion backend that handles callback exchange and returns a short-lived handoff result to the desktop app

### Omelette layer ownership

- Renderer: wizard UI, page selection UI, status messages
- Preload: exposed safe onboarding bridge
- Backend service: OAuth orchestration, token exchange, Page listing, token validation, persistence
- Main process: open external browser, local callback server lifecycle if needed
- Onboarding module: Meta-specific API logic, scope handling, token exchange, Page resolution

## Data Model

Recommended persisted shape:

```json
{
  "metaOnboarding": {
    "status": "connected",
    "lastConnectedAt": "",
    "lastValidatedAt": "",
    "appId": "",
    "redirectUri": "http://127.0.0.1:45120/callback",
    "grantedScopes": [
      "pages_manage_posts",
      "pages_read_engagement",
      "pages_show_list"
    ],
    "userToken": {
      "accessToken": "",
      "tokenType": "user",
      "expiresAt": "",
      "isLongLived": true
    },
    "pages": [
      {
        "pageId": "",
        "pageName": "",
        "pageAccessToken": "",
        "expiresAt": "",
        "status": "connected",
        "canPublish": true,
        "lastValidatedAt": ""
      }
    ],
    "defaultPageId": ""
  }
}
```

Notes:

- `appSecret` should not live in renderer state.
- If Omelette remains fully local, any stored secret/token material should be moved out of plain renderer-facing config and into a more protected storage path or OS secret store where practical.

## Security Requirements

- Do not ask the user to type Facebook credentials into Omelette.
- Do not embed a fake login form.
- Validate OAuth `state` on callback.
- Encrypt or otherwise protect stored tokens at rest if feasible.
- Keep tokens out of renderer logs and normal debug UI.
- Store the minimum fields needed for reconnect, validation, and publish.
- Redact token values from exported diagnostics by default.

## Permission Strategy

Initial required scope set should be limited to what Omelette actually uses:

- `pages_manage_posts`
- `pages_read_engagement`
- `pages_show_list`

Avoid requesting broader permissions during the first shipping version.

The wizard should also store the granted scopes and compare them during health checks so Omelette can say:

- `Connected`
- `Reconnect required`
- `Permission missing: pages_manage_posts`

## Token Lifecycle Requirements

Omelette must treat tokens as renewable credentials, not permanent credentials.

Required behaviors:

- exchange for a longer-lived token after initial login
- fetch/store Page tokens after login
- retest tokens on demand
- retest automatically at startup or on a reasonable interval
- detect revoked or downgraded access
- provide a reconnect path without deleting the whole configuration

## Error States

The wizard must present clear, product-language errors for:

- browser login cancelled
- callback not received
- OAuth state mismatch
- token exchange failed
- no Pages found
- user lacks Page role
- required permission not granted
- app not approved for requested permission in production
- token stored but publish validation failed

## Diagnostics Surface

Settings should include a compact diagnostics panel:

- Meta app connected: yes/no
- last validation date
- granted scopes
- connected Pages
- default Page
- per-Page status
- reconnect button
- retest button
- copy-safe diagnostics summary with tokens redacted

## Shipping Constraints

Before broad rollout, Omelette needs:

- one stable Meta app configuration
- reviewed permissions for production use
- business verification if Meta requires it for the chosen scopes
- published privacy policy / support materials matching the app review story

## Acceptance Criteria

The onboarding wizard is acceptable when:

1. A new user can connect Meta without manual token copying.
2. Omelette stores a working Page token for each selected Page.
3. Omelette can identify the default Page and publish eligibility.
4. Omelette can detect and message revoked/invalid tokens.
5. A reconnect flow works without destructive reset.
6. Token values are not exposed in normal UI or logs.

## Build Plan

### Phase 1: Audit and harden existing onboarding code

Goals:

- inventory current onboarding and token-manager code paths
- confirm current callback strategy
- identify what is already reusable versus what is prototype-only

Tasks:

- audit `modules/onboarding/token-manager.js`
- audit `modules/onboarding/oauth-client.js`
- audit config persistence around Meta credentials/tokens
- map renderer hooks that already exist
- document current callback assumptions

Exit criteria:

- clear reuse map
- clear delete/replace list

### Phase 2: Define stable onboarding state and bridges

Goals:

- create a clean renderer/preload/backend contract for onboarding

Tasks:

- add onboarding state shape to backend/store
- add preload bridge methods:
  - `startMetaOnboarding()`
  - `completeMetaOnboarding()`
  - `listConnectedPages()`
  - `setDefaultPage()`
  - `removePageConnection()`
  - `retestMetaConnection()`
  - `reconnectMeta()`
- add redacted diagnostics shape

Exit criteria:

- no renderer-side direct token logic
- explicit API contract for onboarding

### Phase 3: Implement OAuth launch and callback handling

Goals:

- make the browser-based Meta login flow actually work end to end

Tasks:

- build OAuth URL generator
- generate and persist transient `state`
- launch system browser
- start local callback listener
- validate callback state
- exchange code for user token
- exchange for longer-lived token if applicable

Exit criteria:

- Omelette receives a valid token after Meta login

### Phase 4: Page discovery and selection

Goals:

- let users choose which Pages Omelette will manage

Tasks:

- fetch available Pages for the authenticated user
- fetch/store Page access token per Page
- build Page-selection screen
- support default Page designation

Exit criteria:

- selected Pages persist across app restarts

### Phase 5: Verification and health model

Goals:

- make token state understandable and supportable

Tasks:

- implement token validation call(s)
- implement per-Page health status
- implement reconnect and retest flows
- add plain-language settings diagnostics

Exit criteria:

- user can see whether Omelette is ready to publish

### Phase 6: Security hardening

Goals:

- reduce accidental credential exposure

Tasks:

- move token persistence to a safer storage path
- redact logs
- redact diagnostics
- review backup/export behavior so tokens are not leaked casually

Exit criteria:

- no obvious token leakage path in normal product use

### Phase 7: App review readiness

Goals:

- align implementation with Meta production requirements

Tasks:

- document exact permissions requested and why
- capture review/demo narrative
- document required privacy-policy/support URLs
- verify Omelette behavior matches what the review submission claims

Exit criteria:

- app review package can be assembled without reverse-engineering the product

## Suggested Implementation Order In Repo

1. `modules/onboarding/*`
2. `src/backend/service.js`
3. `src/backend/state-store.js`
4. `preload.js`
5. renderer onboarding/settings UI in `src/app.js`
6. tests for onboarding/token persistence and health states

## Initial Engineering Estimate

Assuming current prototype code is partially reusable:

- Phase 1 to 2: low-medium
- Phase 3 to 5: medium
- Phase 6 to 7: medium-high

Overall:

- internal prototype-quality wizard: moderate effort
- production-grade user-safe wizard: substantial but very achievable

## Open Questions

- Should Omelette stay fully local for OAuth callback exchange, or use a small companion backend?
- Where should secrets/tokens live on Windows in the production build?
- Should backup/export exclude Meta credentials entirely by default?
- Should the first release support multiple connected Pages immediately, or ship with one default Page and optional add-page flow afterward?

## Recommendation

Build the wizard.

It is the right product move, it matches the user experience target, and Omelette already has enough onboarding scaffolding to justify finishing it properly instead of leaving users with manual token setup.
