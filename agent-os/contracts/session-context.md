# SessionContext — load first, every channel

One agent, same verified identity/memory/permissions across messaging,
phone, video, then transaction. Before a channel thinks or acts it loads a
SessionContext built by `dna-foundry/swarm/session_context.py`
(`build_session_context`) and validated against `session-context.json`.
Schema: [session-context.json](session-context.json).
Policy verdicts reuse [policy-decision.json](policy-decision.json) enums.

## Interface

Inputs to `build_session_context(card, ...)`:

| Input | Meaning |
|---|---|
| `card` | compiler card dict (CARD.md parsed, or dna-card JSON) |
| `sid_id`, `sid_version` (`sid/0.1`), `sid_verified` | SID reference. Cryptographic SID verification lives in the sid repo; the caller attests `sid_verified`. Claiming verified without an id fails closed.

`sid_id` is the certificate `id` verbatim: `^sid_[a-z0-9][a-z0-9-]*$`,
max 96 chars (same for sid/0.1 and sid/0.2). Set `sid_verified=true`
ONLY on a verifier ok — TS `verifySid(cert, previous?)`
(`implementations/typescript/src/sid.ts`, import `dist/sid.js`) or
Python `verify_sid(cert, previous=None)` (`implementations/python/sid.py`):
conformant = schema validates AND verifier ok; pass `previous` for v>1
chain checks. Verifier ok proves integrity, not liveness — gate on
cert `status=="live"` separately if verified must imply a live agent. |
| `channels` | subset of `messaging, phone, video, transaction` (default all) |
| `requested_tools`, `tool_allowlist`, `policy_seed` | optional scoped-grant request + compiler artifacts |
| `ttl_seconds`, `now`, `session_id`, `birth_receipt_id` | issuance controls |

Output (dict, schema-validated): `id` (`sess_...`), `organization_id`,
`card_id`, `card_version`, `card_hash`, `acting_hash` (bare hex),
`sid {id, version, verified}`, `memory_namespace`, `channels`,
`grant {decision, matched_rule, reason, scope{tools, topics, channels}}`,
`verification {card_hash_verified, acting_hash_verified, hash_chain_verified, checker}`,
`birth_receipt_id`, `issued_at`, `expires_at`.

Rules:

- **Verify first, fail closed.** `verify_card` recomputes canonical
  `hash` + `acting_hash` (Python `canonical.py`, byte-parity with the TS
  compiler and the Rust Mentalism gate) and the structural hash chain.
  Any mismatch raises `SessionContextError`; there is no context.
- **One memory namespace.** `memory_namespace = mem/card/<card_id>`
  (REPOS.md convention; minipae stores `mem/card/<id>/*`). Same namespace
  on every channel — conversations differ, memory does not.
- **Deny by default grant.** No scope requested, draft card, or tools
  outside the compiler allowlist => `grant.decision = deny`, empty scope.
  A scoped `allow` covers only allowlisted tools; policy-seed topics carry
  their verdicts (`escalate` collapses to `deny` at session scope).
- **No parallel gate.** The grant never authorizes mutations. Every
  act/deploy/publish/send/mutate still POSTs `/invoke` (SparkGatekeeper,
  7 gates, hold queue). `to_gatekeeper_session(ctx)` returns the Rust
  `Session` fields unchanged (`id, card_id, card_version, acting_hash,
  birth_receipt_id, created_at, expires_at`) for `ActionRequest.session`.
- **Currency.** `assert_session_current(ctx, card)` re-verifies hashes,
  card/version binding, and expiry (Mentalism-gate parity); drift raises.

Consumers: helix-agent (messaging), agent-voice (phone/video), minipae
(namespace resolution), transaction path (later round). Interface needs
route through Bino.
