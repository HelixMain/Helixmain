# Security sweep — credential literals and authorization coverage

Date: 2026-12-14. Scope: this repo (OMO). Report only; the two fixes below were
in scope and are done, everything else is named with a recommendation.

Tools: `infra/secret-scan.py` (tested by `infra/test_secret_scan.py`) and
`dna-foundry/api/test/routeInventory.mjs` (route + declared gate).

## 1. Credential literals

```
python3 infra/secret-scan.py
scanned 399 tracked files
allow infra/rotate-llm-key.sh:50 assigned_secret_pattern (a regex, not a value)
0 blocking, 1 allow-listed
```

**No credential literal is committed.** The one hit is a regex inside
`infra/rotate-llm-key.sh` that matches an existing key so it can be replaced; the
scanner classifies pattern-shaped values separately instead of crying wolf.

What the scanner looks for: OpenAI/Anthropic-style keys, GitHub tokens, AWS and
Google keys, Slack/Stripe tokens, `nsec1` Nostr secrets, PEM private-key headers,
and `KEY=…`/`"password": "…"` assignments with a plausible-length value. It
redacts every value in its own output, because a scan report is a tracked file
and copying a secret into it would complete the leak. Placeholders in test files
are allow-listed only when they look fake (`test-`, `fake-`, `xxxx`, …), and
regex-shaped values are reported as patterns, never as findings.

Adjacent findings that are NOT literals but matter just as much:

| Where | What | Risk |
| --- | --- | --- |
| `dna-foundry/api/src/services/settings.ts:62-66` | dashboard-entered provider keys are written **plaintext** to the settings JSON (0600) | a backup or a mis-set permission exposes every provider key |
| `dna-foundry/api/src/index.ts` `PUT /settings` | accepts `keys` in the request body | key travels through logs/proxies if the dashboard is ever exposed |
| `dashboard/src/api.ts:10-26` | company + owner API keys kept in browser **localStorage** | any XSS or shared browser profile reads a tenant credential |
| live host | `/opt/helixmain/repos/helix-agent` has an `env` file with `HELIX_NSEC_HEX`/`NIPAE_NSEC` (0600) | correct today; any copy or `cat` into a log leaks the messaging identity |

Recommendation, in order of value: (a) drop the localStorage keys and rely on the
existing passkey session, (b) move provider keys behind a credential-ref (vault or
root-only file) so the settings file holds `env:NAME`/`file:/path`, never a key,
(c) add the scanner to CI with a failing exit code (it already exits 1).

## 2. Routes without authorization

124 routes: 98 `requireAuth`, 4 `requireAuth`+owner, 3 `requireAuth`+admin, 19
ungated. Every one of the 19 is listed below with a verdict. Full per-route table:
[authorization-matrix.md](authorization-matrix.md).

### Public by design — reviewed and accepted

| Route | Why | Residual risk |
| --- | --- | --- |
| `GET /health` | liveness; returns `{ok, service}` only | none |
| `POST /auth/register/options`, `/auth/register/verify` | passkey ceremony | standard WebAuthn |
| `POST /auth/login/options`, `/auth/login/verify` | passkey ceremony | standard WebAuthn |
| `POST /auth/signup`, `/auth/signup/options`, `/auth/signup/verify` | self-serve signup | IP-rate-limited (`SIGNUPS_PER_IP_PER_HOUR`) |
| `GET /auth/me` | returns only the caller's session | none |
| `POST /auth/logout` | clears the caller's cookie | none |
| `GET /auth/providers` | capability list | none |
| `GET /auth/google/start`, `/auth/google/callback` | OAuth redirect + callback | state/PKCE handled by the flow; recheck when Google sign-in is enabled |
| `POST /billing/webhook` | Stripe cannot present our key; the signature is the auth | **fails closed**: 503 when `STRIPE_WEBHOOK_SECRET` is unset, 400 on missing/invalid signature, and it verifies against the RAW body (the old version always failed then processed anyway — a credits-minting hole that is now closed) |
| `POST /directory/chat` | public concierge | IP-rate-limited; no tenant data returned |

### Public and questionable — needs an owner decision

| Route | Problem | Suggested |
| --- | --- | --- |
| `POST /call-message/:companyId` | anonymous caller drives an LLM turn **on the company's provider account**, and the system prompt is built from the FULL `card.json` (`buildCallSystemPrompt`: identity, voice, offerings, policies, handoff). Private-layer content can reach a stranger, and the company pays. | project a public card bundle before prompting (the public-bundle compiler item), and give each call session a spend cap |
| `POST /call-session/:companyId` | mints a session for any company id, no credential, unbounded per IP | same cap; bind the session to a signed page token |
| `GET /call/:companyId` | public call page; reads card branding | keep public, but read only the public projection (same fix as above) |
| `POST /contact/:companyId` | writes into the company directory, **no rate limit** (unlike `/call-message` and `/directory/chat`) | add the same per-IP limiter |

These four are the customer-facing page, so they must stay reachable. The fix was
never "add auth" but "act only on the public layer and cap the spend" — done in
the public-bundle slice, see [public-bundle.md](public-bundle.md):

| Route | Now |
| --- | --- |
| `POST /call-message/:companyId` | prompt built only from the promoted, signature-verified public bundle; `503` when none is promoted; durable per-caller spend cap | 
| `POST /call-session/:companyId` | refuses at mint time when the durable caller allowance is spent (`HELIX_CALL_SPEND_CAP_USD`, default `0.10`) | 
| `GET /call/:companyId` | public and stays public; now renders ONLY the promoted public bundle, and answers `503` with a plain "line not available" page when nothing is promoted or verification fails |
| `POST /contact/:companyId` | 5 submissions per IP per hour | 

The inline prompt builder that read `card.json` was deleted, not deprecated.

### Fixed during this sweep

- **Cross-tenant read for companies without a card yet.** `requireAuth`'s
  cross-tenant check keyed off `isOnboardedCompany` (card.json), so a company that
  had signed up but not extracted was readable from any valid key: settings
  (provider config), metering, analytics, contact list. Now
  `isProvisionedCompany || isOnboardedCompany` (keys or card on disk), with a
  regression test. Commit `ee3e8ac`.
- **Testability/port:** `app.listen` port is now `HELIX_PORT` (default unchanged),
  so the isolation suite can run without fighting the live 3101.

## 3. Authorization shape, stated plainly

- The presented key **is** the tenant; a `companyId` in the path or body is checked
  against it (params, query and body are all scanned). Another company is `403`,
  never a silent cross-read, and `403` rather than `404` so the caller cannot use
  error codes to probe which companies exist.
- A browser session is bound to its ACCOUNT portfolio, a per-company key is bound
  to exactly one company, and the operator key is the single deliberate
  cross-company grant.
- Card mutation and provider/platform admin need more than `requireAuth`: owner
  credential or an owner passkey session on an admin-allowlisted account. Admin
  is never satisfiable by an API key, by construction (`requireAdmin`).
- Object-level checks exist where the path carries no company: CRM proposal
  update refuses a contact that belongs to another company; card reads resolve
  the tenant from the card itself (`mayReadCard`).

Evidence for all of the above: `dna-foundry/api/test/tenantIsolation.test.mjs`
(15 tests, 0 fail) and `test/revert.test.mjs` (7 tests, 0 fail).
