# Publishing the provider registry: what changed, and what helix-agent needs

Status: **done**. Canonical contract at
[`agent-os/contracts/provider-registry.md`](../agent-os/contracts/provider-registry.md),
schema at [`provider-registry.schema.json`](../agent-os/contracts/provider-registry.schema.json).

## The gap, closed

There were two shapes for one thing: OMO's registry and the one helix-agent had
to invent. The shape is now published, with the parts a second implementation
needs to be able to disagree about explicitly rather than silently.

Read in this order:

1. the rules (fail closed, references only, one shape layered, absent is not false);
2. where the file lives and what it is called;
3. roles, provider entries, models and limits, credential references, memory,
   health;
4. the divergence table.

## Answers to helix-agent's open questions

| Question | Answer |
| --- | --- |
| Where does the file live, and what is it called? | Layered: shipped defaults < account file (`HELIX_PROVIDER_REGISTRY`, default `/etc/helix/provider-registry.json`) < tenant file (`HELIX_COMPANIES/<slug>/providers.json`) < tenant aspect (`scopes.<aspect>.<role>`). On disk a registry document is `registry.json`; the account file is `provider-registry.json`. |
| `HELIX_CONFIG` / `<state dir>/registry.json`? | **Adopted as an alias.** `HELIX_PROVIDER_REGISTRY` wins when both are set, because an account-level path is the more specific intent. |
| One shared registry, or per-runtime embedded? | One shape, layered, never embedded: a copy inside a binary is a second source of truth nobody re-reads. |
| The role list | `llm`, `image`, `video`, `jingle`, `speech_tts`, `speech_stt`, `embeddings`, `memory`, `telephony`. Closed: an unknown role is a refusal, because a typo would otherwise be a slot nobody serves while the caller quietly uses a default the owner did not choose. |

## Field diffs (so they can be routed)

Adopted as-is, no rewrite needed: `kind`, `base_url`, `enabled`, `capabilities`,
model ids, `max_output_tokens`, `timeout_sec`, the object `credential_ref`,
fallbacks, the `memory` block.

| OMO | helix-agent | What it needs to do |
| --- | --- | --- |
| `adapter` canonical, `kind` accepted | `kind` | Nothing. Both parse. A slot naming both with different values is refused; a higher layer naming `kind` over an inherited `adapter` is an override. |
| `credential_ref` string canonical, object accepted | object | Accept **both**; normalise to one internally. Both are in the schema. |
| `fallback` entries may be strings | objects | Accept a string entry as `{model}`. Two of OMO's shipped defaults use the string form. |
| `tiers` / `tier` | absent | Accept both fields and resolve `tier` through `tiers`, or refuse documents that use them. Silently ignoring them is the one thing the contract forbids, and OMO's defaults already use `tiers`. |
| `relays` / `bridge` | absent | Accept as opaque strings. |
| `health` block | absent | Optional. Absent means old behaviour (generic `GET {base_url}/models`), so nothing changes until it wants an honest probe for a provider without that endpoint. |
| `memory` block | absent | Optional, but a runtime that cannot enforce `scope: private` must refuse a document that asks for it rather than start. |
| Role list includes `speech_stt`, `memory`, `telephony` | its own list | **Needs a decision**: either learn the full table, or split "roles I serve" from "roles that exist". A closed list cannot be closed in two different ways. |

## What OMO now does with it

**Fail closed, at every level.** Top-level keys, slot keys, fallback keys,
subscription keys, `health` keys and `memory` keys are all checked, and an
unknown one is a refusal. Both readers do this:

```bash
python3 -c "import sys;sys.path.insert(0,'infra');import provider_registry as r;print(r.resolve_role('llm'))"
cd dna-foundry/api && node --test test/providerRegistry.test.mjs
```

**Limits and health.** `max_output_tokens` and `timeout_sec` are read per slot
and honoured by the call path; `health` lets a provider that does not serve
`/models` be probed at its own path with its own expected status.

**Memory.** `memory_section(tenant)` / `memorySection(tenant)` resolve the block
per layer; absent is `null`, never a default scope, because the default would
decide who sees a customer's data.

## The first independent reader, and what it caught

Helix-agent (`6b270ad`) implemented the doc and schema and guessed wrong eleven
times, each guess reasonable from the document as it stood. Every one is now a
sentence in the doc, a description in the schema, and a test in this repo.

| # | What was ambiguous | Now stated, and tested |
| --- | --- | --- |
| 1 | `schema` looked optional | Required, exactly `helix.provider-registry/1`; a document without it is refused. |
| 2 | "fail closed" read as "merge or ignore unknowns" | Refused at every level; there is no merge of an unknown key. |
| 3 | Slots looked like `providers.<id>` plus a `model.provider` section | Slots are `providers.<role>`, one per role, and a nested model section is refused because `model` stops being a string. |
| 4 | `tiers` read as a list | An object `{tier: model}` whose **declaration order is the promotion order**; a list is refused. |
| 5 | `fallbacks` (plural) got implemented | `fallback`, singular; the plural key is an unknown field. |
| 6 | `retention` read as a turn count | A string: `keep`, `session`, `ttl:N[s|m|h|d]`. |
| 7 | `scopes` read as `{role: slot}` | `{aspect: {role: slot}}`; the one-level form is refused rather than left silently inert. |
| 8 | `tenant` read as the layer name | A company id string or `null`. |
| 9 | `{"kind": "derived", "name": …}` | `id`; `name` belongs to `env` and is refused for derived. |
| 10 | `memory` looked defaultable | `scope` and `namespace` are required with no default. |
| 11 | `secret://…#api_key` nearly got translated to an env var name | Carried as a secret reference; with no store it fails to resolve and says so. (The `#` was also missing from the ref pattern, so the documented example was rejected: fixed in both readers and the schema.) |

### The shared-file rule, adopted

The reader hit this head-on: one account or tenant file legitimately names roles
another runtime serves (`image`, `telephony`). Refusing those at load makes one
file unreadable by every runtime. The rule, now in the doc, the schema description
and both readers:

| Role status | Behaviour |
| --- | --- |
| In the contract table, served here | loaded, selectable |
| In the contract table, **not** served here | **carried at load**, refused at selection (`PORT_UNSUPPORTED_CAPABILITY` naming the role), **`skip`** in health |
| **Not** in the table (a typo) | refused at **load**, because typo protection is the reason the list is closed |

OMO declares what it serves through `HELIX_SERVED_ROLES` (default: all nine).

## The follow-up: every call goes through selection + retry

| Before | After |
| --- | --- |
| Retry logic hand-rolled per call site, or absent | `infra/provider_client.py::run` and `dna-foundry/api/src/services/providerCall.ts` |
| Health probe had its own loop | The probe calls the same retry path (`probe` → `client.run`) |
| Probe always guessed `GET /models` | Slot `health` block: path, method, expected status, whether to send a bearer |
| A disabled provider could still be reached by a fallback branch | Selection refuses before any attempt (`attempts: 0`, no network call) |
| A 401 could be retried | Retry follows the code: rate limit, timeout and provider error only |

In the API, every LLM call already went through `AiGateway.call`, so wrapping its
three transports (`callOpenAICompat`, `callAnthropic`, `callGemini`) in
`fetchWithTimeout` + `retryByCode`, and taking model/limits/timeout from
`selectSlot("llm", orgId)` when the tenant has its own registry entry, routes all
of them. `keyForProvider` and the legacy settings resolver still apply for
accounts that never wrote a registry file.

## Evidence

| Suite | Before | After |
| --- | --- | --- |
| `infra` (unittest discover) | 104 OK, skipped=16 | 162 OK, skipped=16 |
| API (`npm test`, node:test) | 46 pass | 76 pass |
| compiler | 62 pass | 62 pass |
| MCP | 40 pass | 40 pass |

New: `infra/test_provider_contract.py` (38 tests: fail-closed cases plus one per
independent-reader finding), `infra/test_provider_client.py` (20 tests),
`test/providerRegistry.test.mjs` (22 added, including one per finding),
`test/providerCall.test.mjs` (8, including "a 429 is retried on the same call" and
"a 401 is NOT retried: one attempt, then the code").

The two tests the request asked for by name:

- **an unknown field is refused**: `test_unknown_top_level_field_is_refused_not_ignored`,
  `test_unknown_slot_field_is_refused`, `test_unknown_role_is_refused_because_the_role_list_is_closed`
  (Python) and `FAIL CLOSED: an unknown top-level field is refused, not ignored`
  (Node);
- **a call site actually retries by code**: `test/providerCall.test.mjs` drives
  `AiGateway.call` with a stubbed `fetch` returning 429 → 200 and asserts two
  attempts and a returned answer, then 401 and asserts one attempt and
  `PORT_AUTH_FAILED`.

Commands:

```bash
python3 -m unittest discover -s infra -p "test_*.py"      # 162 OK
cd dna-foundry/api && npm test                            # 76 pass
```

## Known limits

- The Python retry path has no per-adapter request builder yet: it is the loop, the
  probe transport and the CLI. Wiring a specific vendor's body shape into
  `provider_client.run` is a per-role function, and the API's gateway owns the
  shapes it needs today.
- `scopes` (tenant aspect) overrides apply to `providers` only; a per-aspect
  `memory` or `health` override is not in the schema, so a document that tries it
  is refused rather than half-applied.
- Helix-agent still has to accept string entries in `fallback` and resolve
  `tiers`/`tier`; its own reader stays as it is otherwise. The role question is
  answered by the shared-file rule above, so no decision is outstanding.
- `memory` and `scopes` overrides do not combine: an aspect may override `providers`
  only. A document that puts `memory` inside an aspect is refused, not half-applied.
