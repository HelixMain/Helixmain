# Contract: authenticated API for OpenBot

Status: **contract only, no code in another repo.** What OpenBot may call on OMO,
what it gets back, and what it is never allowed to see. Everything here is
read-mostly: OpenBot binds agents to companies and reads provider settings; it
does not edit a company's DNA and never holds a provider secret.

Machine schemas (this repo, `agent-os/contracts/`):

- [openbot-company.json](../agent-os/contracts/openbot-company.json) — one company, public facts only
- The index of every published contract, with version and consumers: [agent-os/contracts/CONTRACTS.md](../../agent-os/contracts/CONTRACTS.md)
- [openbot-agent-binding.json](../agent-os/contracts/openbot-agent-binding.json) — one agent bound to one card
- [openbot-provider-config.json](../agent-os/contracts/openbot-provider-config.json) — provider slots, secret references only

## Auth

Two credential kinds, both presented as `x-api-key`:

| Caller | Credential | Sees |
| --- | --- | --- |
| OpenBot platform (server to server) | operator key (`/etc/helix/operator-keys.json`, 0600) | every provisioned company, as listed |
| OpenBot acting for one tenant | that company's key (`<company>/api-keys.json`) | only that company |

Rules that make this safe rather than polite:

- The presented key **is** the tenant. A `company_id` in the path or body is
  checked against the authenticated tenant and refused with `403` when it names
  another company (proven by `test/tenantIsolation.test.mjs`).
- A company edit needs the **owner** credential (`x-owner-key` or an owner
  passkey session). OpenBot never needs it: no route below requires owner.
- No route accepts a provider secret as input or returns one. `credential_ref`
  is a pointer (`env:NAME`, `file:/abs/path`, `vault:path#field`), resolved by the
  process that actually calls the provider.

## Routes

### 1. Company read

`GET /companies/{company_id}` → [openbot-company.json](../agent-os/contracts/openbot-company.json)

```json
{
  "version": 1,
  "company_id": "acme-robotics",
  "name": "Acme Robotics",
  "tagline": "We ship",
  "card_version": 3,
  "card_hash": "7b23e8dbb4346772c813f8181d8e1028e933d61515b53efd8575760361c83565",
  "acting_hash": "5ba76261455d045a3e2306a2616165a0b9fc7cc69d86f601d59a6d426473c80c",
  "status": "onboarded",
  "channels": ["messaging"],
  "updated_at": "2026-12-14T05:21:39.748Z",
  "dna_source": "extracted"
}
```

- The two hashes above are sample values with the right shape (64 lowercase hex), so the
  block validates as written; the real ones are computed from the card on disk.
- `card_version: 0` with null hashes is a REAL state (signed up, no card yet).
  OpenBot must treat it as "not ready to bind", never as a compile failure.
- Hashes are recomputed by the reader from the card on disk; a mismatch is a hard
  error (`409`), not a stale-but-usable card.

### 2. Agent binding

`GET /companies/{company_id}/agents` → `{ bindings: [OpenBotAgentBinding] }`

`POST /companies/{company_id}/agents` (owner credential today; **OpenBot path
proposed**: operator key + `X-OpenBot-Binding: 1`) with a binding body minus the
fields the store owns: `version`, `binding_id`, `created_at` → `201` with the stored
binding.

```json
{
  "version": 1,
  "binding_id": "bind_9f2a1c0b7d4e5f60",
  "company_id": "acme-robotics",
  "agent_id": "vtcode",
  "runtime": "openbot",
  "role": "front-desk",
  "card_version": 3,
  "card_hash": "7b23e8dbb4346772c813f8181d8e1028e933d61515b53efd8575760361c83565",
  "channels": ["messaging"],
  "status": "active",
  "created_at": "2026-12-14T05:21:39.748Z"
}
```

Both records carry `"version": 1`, required and readable from the record. A consumer
that meets a version it does not know must refuse the record rather than read it as
v1, because silently reading an unknown shape is how a shape changes underneath a
consumer.

Implemented in `dna-foundry/api/src/services/agentBindings.ts` and documented in
[../agent-bindings.md](../agent-bindings.md); `refresh` and `revoke` are additive
sub-routes of the binding.

Binding semantics that the contract fixes:

- A binding names `card_version` + `card_hash`. It answers only on the card it
  was compiled from.
- When the company head moves on, the binding becomes `status: "stale"`. It is
  still listed (an agent that quietly answers from an old card is worse than a
  visible stale binding), and OpenBot must recompile or pause it.
- `runtime` is one of `openbot`, `acp-custom`, `helix-agent`, `agent-voice`,
  `agent-phone`; that is the only place the transport is named, so the same
  company can have a messaging agent and a phone agent bound to the same card.

### 3. Provider config

`GET /companies/{company_id}/providers` → [openbot-provider-config.json](../agent-os/contracts/openbot-provider-config.json)

`PUT /companies/{company_id}/providers` (owner) — OpenBot does not call this.

- Every slot carries `credential_ref`. A document containing a literal secret is
  **refused**, not sanitised: the reader must not "helpfully" strip a key, because
  a stripped key is a silent misconfiguration.
- Missing slot means "this company has not configured it"; defaults come from the
  registry defaults file, and the response says which source answered (`source:
  "defaults" | "company"`), so nobody has to guess why a model was chosen.
- `caps` are ceilings, not promises. Absent caps mean no limit has been set, which
  OpenBot must report as "unset" rather than as unlimited.

## Error model

| Status | Meaning for OpenBot |
| --- | --- |
| `401` | no/invalid credential — do not retry with the same key |
| `403` | credential is valid but belongs to another tenant, or owner-only |
| `404` | company/agent does not exist (never used to hide another tenant: that is `403`) |
| `409` | hash mismatch or tampered revision — stop, do not ground on this card |
| `429` | rate limited; back off |
| `503` | dependency (compiler, provider) unavailable |

Every error body is `{ ok: false, error: string }`. No error message echoes a
card field, a path or a credential reference.

## Not in this contract, on purpose

- No card write, no extraction trigger, no revert. Those are owner actions.
- No raw provider call. OpenBot asks OMO for a capability; OMO talks to the
  provider, so a provider key never leaves the host that owns it.
- No list of all companies for a company key, ever. The operator key can list,
  and that is the only enumeration.
