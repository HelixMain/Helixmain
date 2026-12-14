# Provider registry contract

**Schema:** [`provider-registry.schema.json`](provider-registry.schema.json) ·
**id:** `helix.provider-registry/1` · **status:** canonical, cross-repo.

Anyone who selects a provider, a model, a limit, a credential reference or a
memory scope for a company reads this document. OMO implements it twice
(`infra/provider_registry.py`, `dna-foundry/api/src/services/providerRegistry.ts`)
because the dashboard and the provisioning scripts must not disagree; a second
implementation is a conformance claim, not a second contract.

## The rules that make it a contract

1. **Fail closed on unknown fields.** A reader that meets a field it does not
   know MUST refuse the document. Silently ignoring `enabled: false` spends a
   disabled provider's money; ignoring `scope: "private"` puts private memory in
   front of a customer. Both are worse than refusing to start.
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

A reader MUST refuse a document whose `providers` names a role it does not know,
unless the role is in this table. The list is closed on purpose: a typo like
`speach_tts` would otherwise become a silently unused slot, and the caller would
fall back to defaults the owner did not choose.

## Provider entry (a slot)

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
| `scope` | **yes** | — | `private` (never enters a public bundle) or `public` (may be summarised into customer-facing grounding). |
| `namespace` | **yes** | — | Partition key, unique per scope. Two companies sharing a namespace is a leak, so readers refuse a namespace that already belongs to another company when they can see both. |
| `retention` | no | `keep` | `keep`, `session`, or `ttl:N[s\|m\|h\|d]`. |
| `adapter` | no | runtime default | Memory store: `sqlite`, `postgres`, `nostr`. |

`scope` is a boundary, not advice: a runtime that cannot enforce `private` must
refuse the document rather than start. The `memory` role slot configures the
store's transport; the `memory` block configures the boundary.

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
| Role list is closed | its own list | **Needs alignment**: `speech_stt`, `memory`, `telephony` are OMO roles helix-agent may not know. A closed list means a document naming one is refused, so either helix-agent learns the full table or the table becomes "known roles" plus "roles you serve". |

## Implementation map

| Piece | Where |
| --- | --- |
| Python reader, selection, health, retry call path | `infra/provider_registry.py`, `infra/provider_health.py`, `infra/provider_client.py` |
| Node reader and selection | `dna-foundry/api/src/services/providerRegistry.ts` |
| Node call path (selection + retry by code) | `dna-foundry/api/src/services/providerCall.ts` |
| Shipped defaults | `agent-os/contracts/provider-registry.defaults.json` |
| Evidence | `docs/provider-health.md`, `docs/provider-registry-contract.md` |
