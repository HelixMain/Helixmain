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
| `infra` (unittest discover) | 104 OK, skipped=16 | 144 OK, skipped=16 |
| API (`npm test`, node:test) | 46 pass | 63 pass |
| compiler | 62 pass | 62 pass |
| MCP | 40 pass | 40 pass |

New: `infra/test_provider_contract.py` (20 tests, fail-closed cases among them),
`infra/test_provider_client.py` (20 tests), `test/providerRegistry.test.mjs` (9
added), `test/providerCall.test.mjs` (8, including "a 429 is retried on the same
call" and "a 401 is NOT retried: one attempt, then the code").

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
python3 -m unittest discover -s infra -p "test_*.py"      # 144 OK
cd dna-foundry/api && npm test                            # 63 pass
```

## Known limits

- The Python retry path has no per-adapter request builder yet: it is the loop, the
  probe transport and the CLI. Wiring a specific vendor's body shape into
  `provider_client.run` is a per-role function, and the API's gateway owns the
  shapes it needs today.
- `scopes` (tenant aspect) overrides apply to `providers` only; a per-aspect
  `memory` or `health` override is not in the schema, so a document that tries it
  is refused rather than half-applied.
- Helix-agent has to accept `tiers`/`tier` (or refuse documents that use them) and
  decide how it handles the three OMO-only roles. That is its one change; the rest
  of its shape is adopted.
