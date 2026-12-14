# Authorization for economic actions (MASTER §12)

Consequential economic actions execute ONLY against a scoped, single-use,
expiring approval that is bound to the company, the action, the amount (or
the limit), the period, the role, and the approving actor. The gate runs
BEFORE any ledger write or provider call, and every outcome — granted or
refused, by named code — is receipted.

Gated doors (API):

| Door | Action | Amount bound |
| --- | --- | --- |
| `POST /metering/topup/:companyId` (admin) | `credit.topup` | positive integer credits |
| `POST /metering/refund/:companyId` (admin) | `credit.refund` | the refunded entry's credits |
| `PUT /usage-limits/:companyId` (owner) | `limit.change` | `monthly_limit_usd`: number >= 0, or explicit `null` to remove the cap |

`POST /economic-approvals/:companyId` (owner) mints an approval and returns
its value ONCE as `hk_econ_<id>_<secret>`; only a sha256 hash is stored at
rest. `GET /economic-receipts/:companyId` reads the tenant's receipt log.
Callers present the value in `x-approval-token`.

## Refusal codes (all receipted, none silent)

`approval_missing`, `approval_malformed`, `approval_unknown`,
`approval_wrong_tenant`, `approval_action_mismatch`,
`approval_amount_mismatch`, `approval_period_mismatch`,
`approval_role_mismatch`, `approval_expired`, `approval_replayed`,
`approval_self_approval`. Mint-side validation: `approval_action_invalid`,
`approval_amount_invalid`, `approval_period_invalid`, `approval_role_invalid`,
`approval_ttl_invalid`, `approval_tenant_invalid`. Refund entry resolution:
`refund_entry_unknown`.

A refusal never moves credits, never writes a usage row, and never reaches a
provider. The refusal is written as a `refused` receipt row with the same
identity fields as the matching grant.

## Self-approval

The credential that approves money movement is never the credential that
executes it. The actor is derived from the presented credential (key or
session cookie fingerprint); approver == executor is refused by name, so an
owner must approve from one session and execute from a distinct one (or an
admin executes what an owner approved).

## Amount discipline

An unknown amount is never approvable as zero:

- `credit.topup` / `credit.refund`: credits must be a positive integer
  (1..100000); zero, absent or non-integer is refused at mint.
- `limit.change`: `amount_usd` must be PRESENT — a number >= 0 (an explicit
  `$0` cap is a freeze) or explicit `null` (remove the cap). Absent is
  refused, distinct from both. A role (lowercase word) is required.

## Storage

| File | Contents |
| --- | --- |
| `<companies-root>/<slug>/economic-approvals.json` | approval records (hashed token, binding fields, used_at/used_by), mode 0600 |
| `<companies-root>/<slug>/economic-receipts.jsonl` | append-only granted/refused receipts; never carries the token value |
| `<companies-root>/<slug>/usage-limit.json` | approval-gated runtime limit override; read by `UsageLedger.resolveLimit` as source `company_file`, cached by mtime, malformed file overrides nothing |

Approvals expire (default 900s, max 86400s) and are single-use: the first
execution consumes the record persistently (a restart does not resurrect it);
a replay is refused by name.

## Out of scope (user decisions; untouched)

Payment provider / merchant endpoints, tier prices and quotas, subscription
integration, and any real charge. Tier changes still arrive only via the
Stripe webhook; there is no tier-change approval action.

## Tests

`dna-foundry/api/test/economicApprovals.test.mjs`: grant executes once and
receipts; every refusal class named, counted, and touching no ledger;
`limit.change` override lands in `usage-limit.json` and resolves as
`company_file`; replay after restart stays consumed.
