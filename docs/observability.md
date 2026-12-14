# Observability: logging, metrics, monitoring (MASTER §14)

OMO-side slice, built and tested 2026-12-14. Central collection on the
host is out of scope here (see gaps). Code: `services/logScrub.ts`,
`services/metrics.ts`, `services/auditLog.ts`, hooks + `GET /admin/metrics`
in `src/index.ts`. Tests: `api/test/observability.test.mjs`.

## Structured request/error logging

- One JSON line per request (pino via Fastify), each carrying `reqId`
  (correlation id), the route pattern, status and response time.
- Per-request logger is bound with `{requestId, environment}` — the
  `HELIX_ENVIRONMENT` name from `docs/operations-environments.md` is on
  every request-scoped line an operator greps.
- **Correlation id:** an inbound `x-request-id` matching
  `^[A-Za-z0-9-]{8,128}$` is honoured; anything else is replaced with a
  fresh UUID. The id is always echoed back as the `x-request-id`
  response header so a user report ("request corr-… failed") maps to
  exactly one log line and one audit receipt trail.
- Startup logs `helix api starting (environment=<name>)` before listen.

## Scrubbing — secrets never hit logs

Three layers, each proven by test:

1. **Pino redact config** strips `authorization`, `cookie`, `x-api-key`,
   `x-approval-token` request headers and `set-cookie` response headers
   (previously `logger: true` logged headers verbatim).
2. **`scrubValue`/`scrubString`** (`services/logScrub.ts`) for free-form
   values entering log/error paths: credential shapes (`hk_…` keys,
   `hk_econ_…`/`hk_scp_…` values, `sk_live/test_…`, `sk-…`, Bearer/Basic)
   and any value under a sensitive key (`api_key`, `token`, `password`,
   `authorization`, `cookie`, …) become `[redacted]`. Depth-capped.
3. **Audit writer** only serialises its named fields (actor fingerprint
   is a hash, never a value) — unchanged, still hash-chained.

Marker proof: the observability suite presents
`hk_markerSECRETvalue…` as a credential and asserts the marker is
absent from scrubbed values, from `/admin/metrics`, and from captured
server stdout. Card content stays out of logs by callers never logging
it; the scrubber is the safety net, not a PII system.

## Retention bounds

- **App log (stdout):** capture/rotation is the host's job (systemd
  journal or file) — gap O1 below. In-process there is no second copy.
- **Audit ledger:** size-bounded rotation — at `HELIX_AUDIT_MAX_BYTES`
  (default 10MB) the active file rotates to `.1`, `.2`, … keeping
  `HELIX_AUDIT_SEGMENTS` rotated segments (default 4; `0` = unbounded
  legacy). The hash chain **continues across segments** (seq/prevHash
  carry over); `readAudit` verifies the kept window end-to-end. Entries
  rotated beyond the kept window are gone by design — the bound is the
  policy, and the chain head is never forged to pretend otherwise.
- **Metrics:** in-memory counters with hard caps (512 routes, 512
  refusal codes); reset on restart by design.

## Metrics surface — `GET /admin/metrics`

Same gate as `/admin/health`: owner **passkey session** of an
admin-allowlisted company (`requireAdmin`). Company API keys and
operator keys are refused (403) — platform-wide reads are never
available to a bearer key alone.

Response (aggregates only — no tenant ids, no values, no secrets):

```
{ environment, uptime_s, started_at,
  requests_total, errors_4xx, errors_5xx,
  refusals_by_code: { <named code>: n },
  routes: { "<route pattern>": { count, errors_4xx, errors_5xx,
              latency_ms: { count, sum, max, buckets: {"<=5ms":…,…,">5000ms":…} } } } }
```

Latency buckets are a cumulative histogram (≤5/10/25/50/100/250/500/
1000/2500/5000ms, plus `>5000ms`). Durable history lives in the audit
ledger and per-company usage files, not here.

## What pages a human vs what is only a refusal

| Signal | Meaning | Response |
| --- | --- | --- |
| `errors_5xx` rising, or `/admin/health` non-200, or boot refusal (`unknown_environment`, `insecure_cookies_in_prod`) | Service down or misconfigured | **Page.** The API is not serving; check startup log by `environment=` |
| Audit chain verification failure (`audit_tampered`, 500 on audit reads) | Log integrity broken | **Page.** Treat as security incident until proven otherwise |
| `security.alert` / `AUTH_REPEAT_REFUSAL` in audit log | One actor fingerprint refused ≥5× in 60s | Investigate same day; page if it recurs across fingerprints |
| Disk: audit segments at cap + host disk high | Retention bound reached | Ticket; raise host disk or lower caps deliberately |
| `tenant_mismatch`, `approval_*`, `usage_limit_exceeded`, `rate_limited`, other named `refusals_by_code` | Correct refusals working as designed | **Never page.** These are the system saying no, by name, on purpose |
| Single 4xx spikes on one route | Client bug or probing | Watch `refusals_by_code`; escalate only if coded `AUTH_REPEAT_REFUSAL` |

## Gaps (honest)

| # | Gap | Owner |
| --- | --- | --- |
| O1 | Log shipping off-box, central collector, dashboards/alertmanager routing | **BLOCKED-USER** (Contabo host account; collector choice is theirs) |
| O2 | Metrics persistence/alert rules evaluated host-side (counters reset on restart today) | BLOCKED-USER with O1 |
| O3 | Gatekeeper/sidecar logs unified into the same correlation scheme (its ledger cross-references by receipt id today) | OMO future; no host access needed, not in this slice |
| O4 | Per-tenant metrics breakdown (deliberately absent: operator surface is platform-aggregate; per-tenant truth is `/usage/:companyId`) | By design unless SID asks |
