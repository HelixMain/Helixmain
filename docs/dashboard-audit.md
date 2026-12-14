# Dashboard module audit — 15 modules, what is actually behind each one

Method: every module below was traced from the routed page
(`dashboard/src/App.tsx`) to the client function (`dashboard/src/api.ts` or
`authFetch`) to the Fastify route in `dna-foundry/api/src/index.ts`, then judged
on four things: **real API call**, **persistence**, **authorization**,
**error handling**. A module is never marked present because a screen renders.

Verdicts: **PRESENT** (all four), **PARTIAL** (real calls but a gap named),
**ABSENT** (no dashboard surface at all).

Route inventory for the API side: 124 routes; 96 `requireAuth`, 4 owner, 3 admin,
19 public. Authorization detail: [authorization-matrix.md](authorization-matrix.md).

## Summary

| # | Module | Dashboard surface | Real API? | Persistent? | Authz | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Home | `DashboardPage` | yes | n/a (reads) | auth + admin | PRESENT |
| 2 | Company DNA | `CardLayout`, `CardTab`, `OverviewTab`, `OnboardPage` | yes | yes (card.json, proposals, revisions) | auth + owner | PRESENT |
| 3 | SID identity | none | — | — | — | ABSENT |
| 4 | Agent workspace | `PlaygroundPage`, `GreetingPage`, `AiTab` | yes | partial (sessions in memory) | auth | PARTIAL |
| 5 | Communications | none (only PRD channel lists) | — | — | — | ABSENT |
| 6 | Avatar / media | none | — | — | — | ABSENT |
| 7 | AI model center | `SettingsPage`, `AiTab` | yes | yes (settings file, 0600, references only) | auth | PARTIAL |
| 8 | Integration marketplace | none | — | — | — | ABSENT |
| 9 | Memory / knowledge | none | — | — | — | ABSENT |
| 10 | Tools / skills | none | — | — | — | ABSENT |
| 11 | Automation | `SchedulePage` (content scheduling only) | yes | yes (schedule.json) | auth | PARTIAL |
| 12 | Agent network | none | — | — | — | ABSENT |
| 13 | Economy / billing | `BillingPage` | yes | yes (metering, affiliate) | auth + admin | PARTIAL |
| 14 | Administration / security | `ApprovalsPage`, `HistoryTab`, admin health | yes | yes (approvals via GK, changelog) | owner + admin | PARTIAL |
| 15 | Developer console | none | — | — | — | ABSENT |

Eight modules are ABSENT as dashboard surfaces. In several cases the BACKEND
exists and is tested (`/agents`, `/images/generate`, `/images/:companyId`,
`/channels/*`), so this is a UI gap, not a platform gap — but no module is
counted present without a screen that calls it.

## Module detail

### 1. Home — PRESENT

- Calls: `GET /health`, `GET /companies`, `GET /build-status`,
  `GET /admin/health` (admin-only, for the platform card).
- Persistence: none needed; all reads.
- Authz: `requireAuth`; `/admin/health` also `requireAdmin` (owner passkey
  session on an allowlisted admin account, never a company key).
- Errors: `catch` → visible state (`DashboardPage.tsx` error state present).
- Note: `api.status`/`api.uptime` in the page are fields of the admin health
  payload, not separate endpoints.

### 2. Company DNA — PRESENT

- Calls: `POST /extract` (replace flag), `POST /compile`, `GET /cards/:id`,
  `PATCH /cards/:id` → `POST /cards/:id/proposals/:pid/confirm`,
  `GET /changelog/:companyId`, `/verify`, `/markdown`, `GET /health/:companyId`,
  `POST /greeting`.
- Persistence: real. `card.json` written by extract; proposals as files;
  changelog hash-chained; revisions + receipts (this session's work) captured on
  extract and on owner-confirmed edits.
- Authz: reads `requireAuth`, all mutations `requireOwner`.
- Errors: every card save now goes through
  `dashboard/src/lib/saveFailure.ts` → `SaveErrorNotice`. A refused save renders
  `role="alert"` on the row, keeps the editor open with the typed value, and says
  what did not happen with the server's own reason; a 401/403 says nothing was
  changed, a 409 says the card moved and to reload, and a request that never arrived
  says exactly that instead of guessing "not saved". The server side is pinned by
  `dna-foundry/api/test/cardSaveRefusal.test.mjs` (400/403/404/409, and a second
  confirm of an applied proposal is 409 rather than a silent 200).
- Verdict reason (updated 2026-12-15): the silent failure path is gone, and it is
  gone with tests rather than a promise, so module 2 meets all four criteria.

### 3. SID identity — ABSENT

- No route, page, component or client function references SID identity.
- The backend has no SID route either; SID verification lives in the sid repo
  (`POST /sid/verify` on its own service). Wiring it here is a UI task with a
  cross-repo dependency, not a hidden feature.

### 4. Agent workspace — PARTIAL

- Calls: `POST /playground/session`, `/playground/message`, `/playground/test`,
  `GET /playground/sessions/:companyId`, `DELETE /playground/session/:id`,
  `GET /settings/:orgId` (per-business AI), `POST /greeting`.
- Persistence: **sessions are in memory** (`services/playground.ts:86`,
  `const sessions = new Map()`), so a restart loses them. The per-business AI
  settings ARE persisted in the settings file.
- Authz: `requireAuth` on every route.
- Errors: playground page surfaces errors (10 error-state references).
- Verdict reason: the workspace is real, the conversation history is not durable.

### 5. Communications — ABSENT

- Backend: `GET /channels/:companyId`, `POST /channels/email`,
  `POST /channels/social` all exist and are auth-gated; persistence via the
  channel stores.
- Dashboard: no page calls them. `CampaignPage` shows `prd.channels` (content
  plan metadata), which is not the communications module.

### 6. Avatar / media — ABSENT

- Backend: `POST /images/generate`, `GET /images/:companyId` (auth, persisted to
  the images store).
- Dashboard: no page, no client function. Nothing renders an avatar or a
  generated image.

### 7. AI model center — PARTIAL

- Calls: `GET /settings`, `PUT /settings`, `GET /settings/:orgId`,
  `PUT /settings/:orgId`, `GET /voices` (catalog).
- Persistence: `services/settings.ts:62` writes the settings file at mode 0600.
- Authz: `requireAuth` on all four; note `/settings/:orgId` takes an `orgId`, so
  the cross-tenant check in `requireAuth` is what stops a foreign id (proven in
  `test/tenantIsolation.test.mjs`).
- Errors: `SettingsPage` and `AiTab` show `Could not load / Save failed` messages.
- Verdict reason + finding: **provider keys typed in this module are stored in
  plaintext** in the settings JSON (`settings.ts:65`) and travel in the request
  body. `GET /settings` never returns them (presence + hint only), which is
  correct, but the store is a plaintext key file — the item the remit says to
  remove. Fixing it needs a secret backend (vault/file-0600 pointer), so it is
  reported, not silently changed.

### 8. Integration marketplace — ABSENT
No page, no client function, no backend route. Nothing to audit beyond absence.

### 9. Memory / knowledge — ABSENT
No page or endpoint. Memory is served by minipae (separate service); the
dashboard does not read or write it.

### 10. Tools / skills — ABSENT
No page or endpoint for installing/enabling a skill. `helix-mcp` tools are not
surfaced in the UI.

### 11. Automation — PARTIAL

- Calls: `POST /content/schedule/:assetId`, `GET /content/schedule/:companyId`,
  `DELETE /content/schedule/:assetId`, `GET /content/assets/:assetId`.
- Persistence: `schedule.json` / `assets.json` under the data dir
  (`contentPipeline.ts:87`), with a 60s scheduler loop that submits due assets to
  SparkGatekeeper.
- Authz: `requireAuth`; scheduled submission goes through the gatekeeper, so the
  automation cannot bypass approvals.
- Errors: schedule page surfaces errors (5 catch blocks, 4 visible states).
- Verdict reason: only CONTENT scheduling exists. General automation (cron jobs,
  webhooks, retries, execution history) is absent — and the checklist item for
  execution history/retries is still open.

### 12. Agent network — ABSENT

- Backend: `GET /agents` exists (auth; operators see all, a company sees shared
  plus its own).
- Dashboard: no page lists agents or bindings. The single-agent card view does
  not show its sibling agents.

### 13. Economy / billing — PARTIAL

- Calls: `GET /metering/:companyId`, `GET /metering/:companyId/history`,
  `GET /billing/config`, `POST /billing/checkout`, `GET /billing/portal/:companyId`,
  `GET /affiliate/:companyId`, `POST /affiliate/init/:companyId`,
  `GET /portfolio/:companyId`.
- Persistence: metering accounts file (metering.ts:119), affiliate file,
  portfolio assets.
- Authz: `requireAuth`; `POST /metering/topup` is admin-only and the dashboard
  does not call it.
- Errors: 8 visible error states.
- Verdict reason: metering and affiliate are real and persisted; payments are
  test-mode only and the payment provider/merchant endpoint/prices are
  BLOCKED-USER, so billing cannot be called done.

### 14. Administration / security — PARTIAL

- Calls: `ApprovalsPage` → `/gk/*` on the SparkGatekeeper sidecar (`127.0.0.1:9100`,
  proxied): `GET /held`, `POST /held/:id/challenge|approve|deny`,
  `/setup/challenge|finish`. `HistoryTab` → changelog + chain verify. Home →
  `GET /admin/health`.
- Persistence: held operations live in the gatekeeper; the changelog is on disk;
  admin health is computed.
- Authz: approvals are WebAuthn-gated on the gatekeeper (fail closed); admin
  routes need an owner passkey session; `requireOwner` guards card mutation.
- Errors: approvals page reports failures; `SettingsLayout` and `SettingsTab`
  catch without a visible state.
- Verdict reason + findings:
  - **Browser keeps API keys in localStorage** (`dashboard/src/api.ts:10-26`,
    keys `helix_api_key` + owner key). A passkey session exists, so the stored
    bearer keys are redundant for a signed-in owner and are the item the remit
    says to remove. Not changed here: removing them changes the sign-in flow and
    needs a decision on key-only access for scripts.
  - `GET /admin/sessions` exists but is not surfaced, so there is no way to see
    or revoke a live session from the UI.

### 15. Developer console — ABSENT
No page. `GET /build-status` is shown as a badge on home, and the playground
"lab" tab is customer-facing testing, not a console (no tool inventory, no
provider diagnostics, no raw API access).

## What this audit changes

Nothing in code. It corrects the record: eight of the fifteen modules have no
dashboard surface, and six "present" modules fail at least one of the four tests
(durable history, plaintext key storage, silent save failure, content-only
automation). The checklist should read 1 present, 6 partial, 8 absent — not 15 modules
assumed working because the routes exist.

## Post-audit update (2026-12-14, MASTER section 11 first slices)

Built as real settings screens on existing endpoints (dashboard tests in
`test/modulesScreens.test.mjs`, 19 pass; build green):

| Module | Screen | Endpoint(s) |
| --- | --- | --- |
| SID identity | `/settings/identity` | `GET /companies/:id/agents` |
| Communications | `/settings/communications` | `GET /channels/:companyId` |
| Avatar/media | `/settings/media` | `GET /images/:companyId`, `POST /images/generate` |
| Developer console | `/settings/console` | `GET /admin/health`, `GET /admin/sessions` (operator-only, refusal named), `GET /health/:companyId` |
| Agent network | `/settings/network` | `GET /agents` |

Second slice (same day) added the two endpoints first, then the screens:

| Module | Screen | Endpoint(s) |
| --- | --- | --- |
| Memory/knowledge | `/settings/memory` | `GET /companies/:id/memory` — registry memory block (scope/namespace/retention/adapter; null when unconfigured, scope never defaulted) + card knowledge-ref metadata; tenant-isolated (foreign owner 403 `tenant_mismatch`); invalid block refuses as named 500 `memory_config_invalid` |
| Tools/skills | `/settings/tools` | `GET /tools/catalogue` — parsed live from the generated inventory page (`docs/mcp-tool-inventory.md`, the declaration the drift test keeps equal to the servers; no second list); effect deny-by-default (unclassified = consequential); missing page = named 503 `tool_inventory_unavailable` |

Still absent — **marketplace only**, a named gap with deliberately no
screen: no marketplace endpoint exists, and prices/payment provider are
user-owned decisions. 7 of the 8 §11 modules now have real screens;
marketplace remains blocked on the user decision, not on engineering.

## Reproduce

```bash
cd dashboard && grep -n "api\." src/pages/*.tsx src/pages/card/*.tsx | head -50
cd ../dna-foundry/api && node test/routeInventory.mjs   # route + gate inventory
node test/genAuthorizationMatrix.mjs                    # regenerates the matrix doc
```
