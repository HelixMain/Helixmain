# Per-company provider cost tracking and usage limits (MASTER §12)

Every AI-gateway provider call (the calls already recorded in the legacy
in-memory cost log) now also lands in a durable, per-company ledger and is
gated BEFORE spending when the company is already over its configured
monthly limit for the role.

## What is recorded

`<companies-root>/<slug>/usage/<YYYY-MM>.jsonl`, append-only, one row per
completed provider call: timestamp, company_id, role (`llm` from the
gateway), provider, model, operation type, tokens in/out, `cost_usd` and
`cost_status`, period. No prompts, no secrets, no card content.

Cost comes ONLY from the operator's config price table:

```json
{ "prices": { "deepseek/deepseek-chat": { "input_per_1m_usd": 0.2, "output_per_1m_usd": 0.4 } } }
```

A provider/model with no configured price is recorded with
`cost_usd: null` and `cost_status: "unknown_price"` — never guessed, never
zero. No prices are built into the code for this ledger (the legacy
in-memory ring buffer in `costLog.ts` keeps its own built-in table; it is
not the §12 surface). Operators fill the table from their provider
invoices; until they do, rows are honestly unknown.

Bounds: `max_rows_per_period` (default 50,000) per company period file.
At the bound, further rows are dropped with a named stderr line and
counted as `ledger_overflow_rows` in the read model — tracking degrades
loudly instead of growing without bound. Refusal rows are likewise capped
(10,000 per company).

## Limits

Config (`HELIX_USAGE_FILE`, default `/etc/helix/usage-limits.json`), same
strict shape as the rate-limit config:

```json
{
  "version": 1,
  "prices": { },
  "limits": {
    "default_monthly_usd": null,
    "roles":     { "llm": 25 },
    "companies": { "<slug>": { "llm": 50 } }
  },
  "max_rows_per_period": 50000
}
```

Resolution per (company, role): `companies[slug][role]` → `roles[role]` →
`default_monthly_usd` → `null` (no cap). **A missing config file means the
stated defaults — empty price table and no limits — flagged in code as
`default_none_undecided`:** no owner decision was available, so nothing is
capped until an operator writes a limit; that is a visible default, not a
silent cap. A present-but-invalid file refuses to load by name (wrong
version, unknown field, negative limit) and the API fails boot.

When a company's known (priced) spend for the role in the current UTC
month has reached its limit, the gateway refuses BEFORE any provider call
with `UsageLimitError` / code `usage_limit_exceeded` (HTTP 429 at the API
surface, with limit/spent/period named). The refusal is recorded in
`<slug>/usage/refusals.jsonl` and writes NO cost row. A second company is
unaffected. Unknown-priced spend does not count toward the limit (it is
unmeasured; pretending otherwise would be a guessed cap) and is surfaced
via `cost_complete: false` instead. Cached gateway responses spend
nothing and are not charged. Calls with no `orgId` are unattributed and
not ledgered, exactly as before this slice. Aggregates are seeded from
the period file on first use, so a restart does not refund a limit.

## Read surface

`GET /usage/:companyId?period=YYYY-MM` (default: current UTC month),
tenant-isolated with the same `mayActOnCompany` rule as other tenant
reads (own company, portfolio company, or operator). Returns per company:
period, per-role `{cost_usd_known, cost_complete, unknown_price_calls,
calls, tokens_in, tokens_out, limit_usd, limit_source, remaining_usd}`,
`refusals {count, by_code}`, and `ledger_overflow_rows`. No secret
values, no other tenant's rows.

## Honest limits / out of scope

- Gateway `llm` role only: it is the only path that logs provider cost
  today. Image/voice/TTS provider spend would need the same hook at their
  call sites (interface need to Bino if wanted).
- Pre-spend checks use known spend so far this month; a single call can
  carry a company past its limit by that call's cost (token counts are
  only known after the call). The NEXT call is refused.
- NO subscription integration, NO payment provider work, NO built-in
  price list: all user/owner decisions, untouched here.
- The ledger is per-host files under the companies root; no cross-host
  aggregation exists (provisioning/host layer's job, like the §13 limits).

## Proving it

`dna-foundry/api/test/usageLedger.test.mjs`: priced gateway call ledgered
with exact config-price math; over-limit call refused by name with fetch
count frozen and no new cost row (refusal row instead); second tenant
unaffected; unpriced model recorded `unknown_price`/`null`; config
refusals named; missing-file defaults; period bound overflow; and the
read surface (aggregates, remaining, refusals; other tenant 403
`tenant_mismatch`; operator 200; past period empty; no key material).
