# Provider registry contract

**Schema:** [`provider-registry.schema.json`](provider-registry.schema.json) ·
**id:** `helix.provider-registry/1` · **status:** canonical, cross-repo.

Anyone who selects a provider, a model, a limit, a credential reference or a
memory scope for a company reads this document. OMO implements it twice
(`infra/provider_registry.py`, `dna-foundry/api/src/services/providerRegistry.ts`)
because the dashboard and the provisioning scripts must not disagree; a second
implementation is a conformance claim, not a second contract.

## The rules that make it a contract

0. **The document names its own shape.** `schema` is REQUIRED and is exactly
   `helix.provider-registry/1`. A document without it is not a registry document,
   and a reader that accepts one is guessing which contract it is reading.
1. **Fail closed on unknown fields, at every level.** `additionalProperties` is
   false at the top, in a slot, in a fallback entry, in `health`, in `memory` and
   in a subscription. An unknown field is **refused, never merged and never
   ignored**: silently dropping `enabled: false` spends a disabled provider's
   money, and silently dropping `scope: "private"` puts private memory in front of
   a customer. "Merged" is not a third option; it is the same bug with better
   manners.
2. **References, never values.** A registry file carries `credential_ref` only.
   A raw key, token or password anywhere in a registry file is a refusal, not a
   warning. `env:NAME`, `secret://path#id`, `derived:id`, or the object form
   `{kind, name|path}` (see below).
3. **The registry is the only place a vendor or model name lives.** No route, no
   component, no provisioning script hardcodes a provider, a relay or a path.
4. **Absent is not false.** `enabled` absent means enabled; `capabilities` absent
   means unrestricted; `memory.scope` absent means `private`. Defaults that give
   away money or privacy are never the default.

## Where the file lives, and what it is called

Answering helix-agent's open question directly:

| Question | Answer |
| --- | --- |
| One shared file or per-runtime embedded? | **One shape, layered.** Never embedded in a runtime, never per-runtime: a copy inside a binary is a second source of truth that nobody re-reads. |
| Where? | Shipped defaults (`agent-os/contracts/provider-registry.defaults.json`, read-only) < account file (`HELIX_PROVIDER_REGISTRY`, default `/etc/helix/provider-registry.json`) < tenant file (`HELIX_COMPANIES/<slug>/providers.json`) < tenant aspect (`scopes.<aspect>.<role>`). Highest layer that names a field wins; slots merge per field, not wholesale. |
| What is it called? | A registry document is `registry.json` on disk and `provider-registry.json` for the account file; the environment variable that points at the account file is `HELIX_PROVIDER_REGISTRY`. |
| `HELIX_CONFIG` / `<state dir>/registry.json`? | **Adopt it as an alias.** A runtime may read `HELIX_CONFIG` and, when it points at a state directory, `<that dir>/registry.json`. Both resolve to the same document; `HELIX_PROVIDER_REGISTRY` still wins if both are set, because the account-level path is the more specific intent. |
| Is `tenant` required? | No. Absent means "ask A; the answer may be `null`". |
| Who writes the tenant layer? | The owner through the dashboard (`PUT /companies/:id/providers`), or provisioning. A runtime only reads. |
| What is `tenant`? | A **string id** (the company slug) or `null`. Not a layer name: a layer is "defaults", "account" or "tenant" as a fact about where a file sits, and a file that called itself a layer would be describing the reader, not the company. |
| How is `scopes` nested? | `scopes` is `{aspect: {role: slot}}`, **two levels deep**. The outer key is an aspect (a job, e.g. `sales_outreach`), the inner key is a role, and the value is a slot. A `{role: slot}` map at the outer level is a different shape and is refused, because it would silently never apply. |

## Roles

A role is a job, not a vendor. A company may run different vendors for different
roles and swap any of them without touching code.

| Role | What it is for |
| --- | --- |
| `llm` | Text reasoning and structured extraction: card fields, content, sales replies. |
| `image` | Images: brand assets, landing visuals. |
| `video` | Short-form video generation. |
| `jingle` | Audio branding: jingles, stingers. |
| `speech_tts` | Text to speech, for voice agents and call greetings. |
| `speech_stt` | Speech to text, for call transcripts and voice intake. |
| `embeddings` | Vectors for memory retrieval and dedup. |
| `memory` | The memory store adapter (see the memory section). |
| `telephony` | SIP/voice transport for calls, if the company sells phone contact. |
| `web` | Fetching a URL the caller names (scrape/fetch); capability `web.fetch` (Card-Protocol provider-ports-0.2 amendment 1, 2026-12-14). No search ranking, no crawling beyond the requested URL. |

## One file, several runtimes: known roles versus served roles

This is the rule a shared account file needs, and the first independent reader hit
it head-on: one account or tenant file legitimately names roles that a runtime
does not serve (`image`, `telephony`, `speech_stt`). If every runtime refused the
file, no runtime could read the file the owner wrote.

So a role has two statuses, and conflating them breaks one of the two cases:

| Status | Rule |
| --- | --- |
| **Known** (in the table below) | Loaded and carried by every runtime, whether or not it serves that role. |
| **Unknown** (not in the table) | **Refused at load.** A typo like `speach_tts` must fail loudly; otherwise it is a slot nobody serves while the caller quietly uses a default the owner did not choose. |
| Known but **not served by this runtime** | **Carried at load, refused at selection** (`PORT_UNSUPPORTED_CAPABILITY`, naming the role), and reported as **`skip` in health**, never as a pass and never as a failure. |

A runtime declares what it serves (`HELIX_SERVED_ROLES` in OMO). The document does
not, because "what this binary can do" is a property of the binary, not of the
company's configuration.

## Provider entry (a slot)

**Slots live at `providers.<role>`.** The key is the role from the table above, and
the value is one slot object. There is no `providers.<id>` with a nested `model`
section, no `model.provider` block, and no second place a provider may be declared.
One role, one slot per layer.

`tiers` is an **object** mapping a tier name to a model id (`{"flash":
"deepseek-chat"}`), and its **declaration order is significant**: when selection
walks tiers it walks them in the order the document lists them, because that order
is the promotion order the owner wrote. A JSON object preserves insertion order, so
an implementation must not sort or re-bucket it.

`fallback` is **singular**. There is no `fallbacks`: a plural key is an unknown
field and is refused, which is the whole point of the rule above.

```json
{
  "adapter": "openai-compat",
  "base_url": "https://api.deepseek.com/v1",
  "model": "deepseek-chat",
  "tiers": { "flash": "deepseek-chat", "pro": "deepseek-reasoner" },
  "credential_ref": "env:LLM_API_KEY",
  "enabled": true,
  "capabilities": ["llm.chat", "llm.json"],
  "max_output_tokens": 8192,
  "timeout_sec": 60,
  "fallback": [
    "deepseek-reasoner",
    { "model": "deepseek-chat", "tier": "pro", "capabilities": ["llm.chat"] }
  ],
  "health": { "path": "/models", "expect_status": 200 }
}
```

| Field | Required | Default | Notes |
| --- | --- | --- | --- |
| `adapter` | **yes** | — | Transport family: `openai-compat`, `anthropic`, `gemini`, `openrouter`, `elevenlabs`, `local-weights`, … `kind` is an accepted alias (helix-agent's spelling); a slot naming both with different values is refused. |
| `base_url` | yes for network adapters | — | No trailing slash required; readers strip one. Local adapters may omit it. |
| `model` | yes | — | Model id, except when `tier` selects one from `tiers`. |
| `tier` / `tiers` | no | — | `tier` names a key in `tiers`; a tier not present is a refusal, not a silent default. |
| `credential_ref` | yes (null only for keyless endpoints) | — | Reference, never a value. |
| `enabled` | no | `true` | `false` skips the slot in selection. A role with no enabled candidate refuses by name. |
| `capabilities` | no | unrestricted | Port-scoped names `<port>.<verb>[.<noun>]` (card-protocol grammar). Absent = unrestricted; `[]` = serves nothing, which disables a capability without disabling the provider. |
| `max_output_tokens` | no | caller's default | A cap the caller must not exceed on this role. |
| `timeout_sec` | no | caller's default | Per-attempt timeout. Retries use it per attempt, not as a total. |
| `fallback` | no | `[]` | Ordered alternatives; a string is a model on the same adapter, an object may also be disabled or capability-restricted (see below). |
| `health` | no | `GET {base_url}/models`, bearer, expect 2xx | `{path, method?, expect_status?, auth?}`. This is the honest-probe override: a provider that does not serve `/models` gets its own path instead of a guessed one. |
| `relays` / `bridge` | no | — | Transport hints for voice/Nostr. Opaque to selection. |

**Fallback entries.** A string (`"deepseek-reasoner"`) is the common case: the
next model on the same adapter. An object adds what the string cannot say:

```json
{ "model": "deepseek-chat", "enabled": false, "capabilities": ["llm.chat"], "tier": "pro" }
```

Order is priority. A fallback entry inherits the slot's `base_url`, adapter and
credential, because a fallback is an alternative *within* a configured provider,
not a second provider. Cross-vendor fallback is a selection decision made by the
caller, not a hidden edit inside a slot.

**Selection algorithm** (all readers must agree):

```
for candidate in [primary] + fallback:
    skip if enabled is False                    -> reason "disabled"
    skip if requested capability is set
         and candidate declares capabilities
         and the capability is not in them      -> reason "capability_missing"
    take it
otherwise: refuse with PORT_UNSUPPORTED_CAPABILITY when a capability was asked
           for, else PORT_PROVIDER_ERROR, naming the role and listing why each
           candidate was skipped
```

## Models and limits

- A model id is the provider's own string. The registry never renames a model,
  because a rename that only exists in our layer is a rename the provider does
  not know about.
- `tiers` exists so the owner can say "flash" and mean today's model: swapping
  `tiers.flash` changes every caller at once.
- `max_output_tokens` is an upper bound on what a caller may request, enforced by
  the caller; it is not a provider-side maximum. A caller wanting more than the
  cap gets the cap, not an error, because truncating a long answer is friendlier
  than failing a short one.
- `timeout_sec` applies per attempt. A retry gets a fresh budget.

## Credential references

Two spellings, one meaning:

| Form | Example | Use |
| --- | --- | --- |
| string | `env:LLM_API_KEY` | Canonical. Shipped defaults and OMO use this. |
| string | `secret://llm/deepseek#api_key` | A secret store lookup. |
| string | `derived:acp-session` | A credential the runtime derives, e.g. a per-call token. |
| object | `{"kind": "env", "name": "LLM_API_KEY"}` | helix-agent's shape. |
| object | `{"kind": "file", "path": "/run/secrets/deepseek"}` | A mounted secret file. |
| object | `{"kind": "derived", "id": "acp-session"}` | A derived credential. The key is `id`; `name` belongs to `env` only, and `{"kind": "derived", "name": …}` is refused. |

`secret://…` is a reference into a secret store, and it stays one: it is **never
translated into an environment variable name by guessing**. If no store is
configured, resolution fails with a named error (the OMO readers return "did not
resolve" and the call path refuses before contacting anything). A missing store is
a configuration fact to report, not a hint to reinterpret.

A reader MUST accept both and normalise to the string form before use. A writer
SHOULD emit the string form. Neither form may carry the secret itself: a document
containing a value that looks like a key (`sk-…`, `nsec1…`, a PEM header) or a
field named `api_key`/`token`/`password` is refused everywhere in the document,
including inside `fallback`, `health` and `memory`.

## Memory

```json
"memory": {
  "scope": "private",
  "namespace": "acme-dental",
  "retention": "keep",
  "adapter": "sqlite"
}
```

| Field | Required | Default | Notes |
| --- | --- | --- | --- |
| `scope` | **yes, no default** | — | `private` (never enters a public bundle) or `public` (may be summarised into customer-facing grounding). A document omitting it is refused: the default would decide who sees a customer's data. |
| `namespace` | **yes, no default** | — | Partition key, unique per scope. Two companies sharing a namespace is a leak, so readers refuse a namespace that already belongs to another company when they can see both. |
| `retention` | no | `keep` | A **string**, not a turn count: `keep`, `session`, or `ttl:N[s\|m\|h\|d]`. |
| `adapter` | no | runtime default | Memory store: `sqlite`, `postgres`, `nostr`. |

`scope` is a boundary, not advice: a runtime that cannot enforce `private` must
refuse the document rather than start. The `memory` role slot configures the
store's transport; the `memory` block configures the boundary.

**`memory` is document-level by decision.** A `memory` block inside
`scopes.<aspect>` is refused rather than half-applied, and per-aspect memory scope
will not be added: scope decides who can see a customer's data, so a per-aspect
override would turn a tenant-wide guarantee into a per-call judgement. That is worth
a support ticket to explain, and the cheapest way to avoid one is to never offer the
switch.

## Health

The probe contract, so a dashboard and a runtime report the same thing:

- `status` is one of `ok`, `fail`, `skip`. `skip` means "not contacted" (no
  credential, or a local adapter) and is never counted as a pass.
- Failures carry one of six codes: `PORT_AUTH_FAILED`, `PORT_RATE_LIMITED`,
  `PORT_TIMEOUT`, `PORT_UNSUPPORTED_CAPABILITY`, `PORT_INVALID_INPUT`,
  `PORT_PROVIDER_ERROR`.
- Only `PORT_RATE_LIMITED`, `PORT_TIMEOUT` and `PORT_PROVIDER_ERROR` are
  retryable. Retry follows the code, never the message.
- A report separates `ok` (nothing failed) from `complete` (everything was
  actually checked), so a wall of skips cannot read as a verified deployment.

## Divergence from helix-agent's shape

Adopted rather than asked for a rewrite: `kind` (as an alias of `adapter`),
`base_url`, `enabled`, `capabilities`, model ids, `max_output_tokens`,
`timeout_sec`, the object `credential_ref`, fallbacks and the `memory` block.

Differences, all additive and all readable by an existing helix-agent reader
except where noted:

| OMO | helix-agent | Effect |
| --- | --- | --- |
| `adapter` canonical, `kind` accepted | `kind` | Both parse; writers emit `adapter`. |
| `credential_ref` string canonical, object accepted | object | Both parse. |
| `fallback` entries may be strings | objects only | Strings accepted as `{model}`, so a reader must handle a string entry. |
| `tiers` / `tier` | not in its shape | Ignored by a reader that does not use tiers… **except it must not ignore an unknown field**, so helix-agent needs to accept `tiers`/`tier` (treat as its model id when `tier` is set) or refuse documents that use them. Recommendation: accept and resolve `tier` through `tiers`, one line. |
| `relays` / `bridge` | not in its shape | Same note: accept and ignore is forbidden, so it must accept and treat as opaque. |
| `health`, `memory` blocks | absent | New optional blocks; absent means old behaviour for helix-agent, so no change is required to read a registry that does not use them. |
| Role list is closed at LOAD for unknown names, open at load for known-but-unserved roles | its own list | **Resolved, and adopted**: a runtime refuses names outside the table at load (typo protection) and carries table roles it does not serve, refusing them only at selection and skipping them in health. Without that split, one shared account file naming `image` or `telephony` would be unreadable by every runtime. |

## Misreadings, and what the document actually says

Written down because the first independent reader guessed wrong eleven times, and
each guess was reasonable from the document as it stood. A new implementation should
be able to check itself against this table in a minute.

| # | Easy misreading | What the contract says |
| --- | --- | --- |
| 1 | `schema` is optional metadata | **Required**, exactly `helix.provider-registry/1`. A document without it is refused. |
| 2 | Unknown fields are merged or ignored | **Refused** at every level (top, slot, fallback entry, `health`, `memory`, subscription). There is no merge of an unknown key. |
| 3 | Slots live at `providers.<id>`, with a `model.provider` section | Slots live at **`providers.<role>`**, one per role. No nested model/provider section exists. |
| 4 | `tiers` is a list, or a set | **Object** `{tier: model}`, and **declaration order is significant** (it is the promotion order). Do not sort it. |
| 5 | `fallbacks` (plural) | **`fallback`**, singular. A plural key is unknown and refused. |
| 6 | `retention` is a turn count | **String**: `keep`, `session`, `ttl:N[s\|m\|h\|d]`. |
| 7 | `scopes` is `{role: slot}` | **`{aspect: {role: slot}}`**, two levels. The one-level form is refused rather than silently inert. |
| 8 | `tenant` is the layer name | A **company id string or null**. Layers are a fact about files, not a field value. |
| 9 | `{"kind": "derived", "name": …}` | **`id`**, not `name`. `name` belongs to `env`. |
| 10 | `memory` may default to `private` | `scope` and `namespace` are **required, with no default**, because the default would decide who sees a customer's data. |
| 11 | `secret://llm/deepseek#api_key` may be reinterpreted as an env var | It stays a **secret reference**. With no store configured, resolution fails and says so; it is never mapped to an env name by guessing. |

## Implementation map

| Piece | Where |
| --- | --- |
| Python reader, selection, health, retry call path | `infra/provider_registry.py`, `infra/provider_health.py`, `infra/provider_client.py` |
| Node reader and selection | `dna-foundry/api/src/services/providerRegistry.ts` |
| Node call path (selection + retry by code) | `dna-foundry/api/src/services/providerCall.ts` |
| Shipped defaults | `agent-os/contracts/provider-registry.defaults.json` |
| Evidence | `docs/provider-health.md`, `docs/provider-registry-contract.md` |
