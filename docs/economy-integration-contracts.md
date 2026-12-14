# Economy integration contracts (MASTER §12 audit)

Audit of the existing Vantage/economy APIs in OMO, written 2026-12-14.
There is no "Vantage" code by that name in this repo: the economy surface
is four groups in `dna-foundry/api` — the USD cost ledger
(`services/usageLedger.ts`), the credit meter (`services/metering.ts`),
economic-action approvals (`services/economicApprovals.ts`), and the
Stripe billing doors (handlers in `src/index.ts`). This page is the
contract SID/Helixmain consumers read against; the code wins on any
disagreement, and the drift is a bug to file, not a second truth.

## Auth and tenant scope (all groups)

- Credentials: per-company key (`x-api-key`, levels `owner` / `company` /
  `operator`), passkey session cookie, or scoped token (`hk_scp_…`).
  Scoped tokens need scope `read` for GET economy doors and `write` for
  mutations (default mapping in `requiredScope`); legacy keys and
  sessions are tenant+level pre-scoped and bypass the scope check.
- Tenant binding: a caller may act only on its own company, a company in
  its account portfolio, or (operator level) any company —
  `mayActOnCompany`. A foreign tenant is refused uniformly:
  `403 {ok:false, error:"key does not belong to that company", code:"tenant_mismatch"}`.
- Unauthenticated: `401`.
- Rate limiting (§13) applies at the gateway doors, not on these read
  routes; refusals there are `429` with `Retry-After`.

## 1. USD usage ledger — `GET /usage/:companyId`

Joined agent+customer view (`classes:["agent","customer"]`), one period
(`?period=YYYY-MM`, default current month). Response:

```
{ company_id, period,
  roles: { <role>: { cost_usd_known, cost_complete, unknown_price_calls,
                     calls, tokens_in, tokens_out,
                     limit_usd (number|null), limit_source,
                     remaining_usd (number|null) } },
  refusals: { count, by_code: { <code>: n } },
  ledger_overflow_rows, customer: {...}, generated_at }
```

Rules consumers must honour: an unpriced provider/model is
`unknown_price` with cost `null` — never zero, and `cost_complete:false`
says the known total is a floor, not a total. `limit_usd:null` means no
cap configured (undecided, not unlimited-by-decision). Refunds are never
netted out of spend. Source of truth: `usageLedger.ts` + `docs/usage-ledger.md`;
reconciliation job: `infra/reconcile-usage.mjs` (exit 0/2/1).

Per-company limit override (the write door):
`PUT /usage-limits/:companyId` — owner credential, approval-gated
(§3 below), tenant-bound. Body `{role, monthly_limit_usd}` where the
amount is a number ≥ 0 or explicit `null` to remove the cap; absent
field is `amount_required`, wrong shape `amount_invalid`, bad role
`role_invalid` (all 400 with `code`). Writes
`companies/<slug>/usage-limit.json`, which the ledger resolves ahead of
static config (`limit_source:"company_file"`).

## 2. Credit meter — `GET /metering/:companyId[/history]`, `POST /metering/init/:companyId`

Account shape (`CreditAccount`): `{companyId, balance, tier:"free"|"pro"|"agency", usageLog:[UsageEntry], stripeCustomerId?}`.
`UsageEntry`: `{id, timestamp, operationType, creditsDeducted, costUsd, refunded, refundReason?}`.

- `GET /metering/:companyId` — summary; unknown company reads as a
  zero free account (`balance:0, tier:"free", usageLog:[]`), not an error.
- `GET /metering/:companyId/history?from&to` — `{ok, companyId, total, entries}`.
  **Gap G-history:** the full log is returned unbounded (no pagination);
  consumers must not assume a newest-first window.
- `POST /metering/init/:companyId` — creates the free-tier account for a
  *provisioned* company only (one-time signup grant; it never refills).
  Unknown company: `404 {ok:false, error:"unknown company"}` (no `code` —
  legacy shape, kept for compatibility).
- Money doors (admin passkey session only, `requireAdmin`, plus the §3
  approval gate): `POST /metering/topup/:companyId {credits, reason?}`
  (single grant capped at 100000, else 400) and
  `POST /metering/refund/:companyId {usageEntryId}` (unknown entry:
  receipted `404 code:message "refund_entry_unknown"`).
  Credits enter accounts in exactly two ways: the signature-verified
  Stripe webhook (§4) and the approval-gated admin topup. There is no
  third path; automatic failure-path refunds inside operation handlers
  are compensations of already-gated charges, not a door.

Tenant isolation on these three reads/init was missing until this audit
(any authenticated tenant could read or initialise any company); fixed
to the uniform 403 `tenant_mismatch` above, proven in
`api/test/economyContract.test.mjs`.

## 3. Economic-action approvals — `POST /economic-approvals/:companyId`, `GET /economic-receipts/:companyId`

`credit.topup`, `credit.refund` and `limit.change` execute only against
a scoped, single-use, expiring approval bound to
company+action+amount(or credits)+period+role+approver. Full semantics:
`docs/economic-approvals.md`; code: `services/economicApprovals.ts`.

- Mint (owner credential of that tenant, or operator):
  `201 {ok,id,value,action,credits,amount_present,amount_usd,role,period,expires_at,approver}`.
  `value` (`hk_econ_<id>_<secret>`) is shown **once**; sha256 at rest.
  Mint refusals are `400` with named codes (`approval_action_invalid`,
  `approval_amount_invalid`, `approval_role_invalid`,
  `approval_period_invalid`, `approval_ttl_invalid`,
  `approval_tenant_invalid`).
- Execute: present the value as `x-approval-token` at the money door.
  The executor must differ from the approver (self-approval refused).
  Refusals are `403 {ok:false, error:<code>, code:<code>, reason, action}`
  and **every grant and refusal writes a receipt row**, readable at
  `GET /economic-receipts/:companyId[?period]` (`{company_id, receipts:[…]}`,
  tenant-isolated). Refusal codes: `approval_missing`,
  `approval_malformed`, `approval_unknown`, `approval_wrong_tenant`,
  `approval_action_mismatch`, `approval_amount_mismatch`,
  `approval_period_mismatch`, `approval_role_mismatch`,
  `approval_expired`, `approval_replayed`, `approval_self_approval`.
- Idempotency: an approval token consumes exactly once, durably (the
  store survives restart; replay after restart is still
  `approval_replayed`). The money operation itself is applied after
  consumption; a door that fails after consuming returns 500 and the
  approval stays spent — retry requires a fresh approval. Consumers
  must treat the receipt row, not the HTTP status alone, as the record.

## 4. Billing (Stripe) — `GET /billing/config`, `POST /billing/checkout`, `POST /billing/webhook`, `GET /billing/portal/:companyId`

- `GET /billing/config` — `{tiers:{free,pro,agency}, packs:[…]}` from
  `TIER_PRICES`/`CREDIT_PACKS` in `services/metering.ts`. **The price
  values currently published ($49/$199 tiers, $4.99–$89.99 packs) are
  placeholders pending the user-owned pricing decision (BLOCKED-USER in
  MASTER §12); consumers must read this endpoint live and must not
  hard-code its values.** What a payment grants is derived from the same
  tables (`PRICE_TO_CREDITS`), so a price can never grant more than its
  tier can spend.
- `POST /billing/checkout {companyId, priceId}` — tenant-bound since
  this audit (foreign companyId: 403 `tenant_mismatch`, before any
  Stripe call). Creates a Checkout session (`mode:"subscription"` when
  priceId is a tier, else `"payment"`); success shape
  `{ok:true, checkoutUrl}`; Stripe/network failure `502 {ok:false,error}`.
  **Quirk (contract, not endorsement):** with no `STRIPE_SECRET_KEY`
  configured the door returns HTTP 200 `{ok:false, error:"Stripe not configured", mockUrl:"https://buy.stripe.com/test"}`.
  Consumers must check `ok`, not the status code, and must never send a
  user to `mockUrl`.
- `POST /billing/webhook` — no API-key auth; Stripe-signature verified
  (`stripe-signature` header, 300s tolerance; missing/malformed/stale/
  bad signature: `400 {ok:false,error:<named>}`). Acts on
  `checkout.session.completed` and `invoice.payment_succeeded` only;
  grants via `topUpCredits` with the tier/pack derived server-side from
  the price id (the event's company comes from checkout metadata).
  **Idempotency:** processed event ids are deduplicated with
  `{received:true, duplicate:true}` (HTTP 200) for 24h — **in memory
  only (gap G-webhook): a process restart inside Stripe's retry window
  can re-apply a grant.** Named here so SID does not build on stronger
  guarantees than exist; making it durable is future work, not a
  payment-provider decision.
- `GET /billing/portal/:companyId` — tenant-bound to the caller's own
  company (operator excepted); `{ok:true, portalUrl}`, or the same
  HTTP-200 `{ok:false,…}` shapes as checkout when Stripe is
  unconfigured / no Stripe customer exists.
- **Gap G-host:** checkout/portal return URLs hard-code
  `helixmain.duckdns.org`. Correct for the current single-host deploy;
  a second host needs env-configured return URLs first.
- **Gap G-subscription-read:** there is no subscription-state endpoint.
  Tier is observable only as `CreditAccount.tier` via §2 (set by
  webhook grants); there is no door to read subscription status,
  current period, or cancel state. SID quota hooks must read tier from
  the metering summary, not invent a subscription object.

## Named gaps summary

| # | Gap | Owner |
| --- | --- | --- |
| G-history | Metering history unbounded, no pagination | OMO (future) |
| G-webhook | Webhook dedup in-memory only; restart can re-grant | OMO (future) |
| G-host | Hard-coded duckdns return URLs | OMO host config |
| G-subscription-read | No subscription-state read endpoint | OMO/SID contract |
| G-prices | Tier/pack prices are placeholders | **User (BLOCKED-USER)** |
| G-provider | Payment provider beyond Stripe, merchant credentials | **User (BLOCKED-USER)** |

Fixed by this audit slice (not gaps): tenant isolation on
`/metering/:companyId`, `/metering/:companyId/history`,
`/metering/init/:companyId`, and tenant binding on
`POST /billing/checkout` — all proven in
`api/test/economyContract.test.mjs` (foreign 403 `tenant_mismatch`,
owner/operator pass, unauthenticated 401).

## Consumers

SID quota hooks (§12 owner "Helixmain + SID") consume §1 (spend/limits)
and §2 (tier/balance); Helixmain consumers consume §3 receipts for
money movement and §4 webhook grants as the only paid-credit source.
Any consumer needing subscription state, durable webhook dedup, or
paginated history must treat §4 above as the ask, not smooth over it.
