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

## Provisioned env names (canonical, 2026-12-14)

Runtimes read these names; provisioning writes exactly these spellings. No
aliases are emitted, so a runtime must not guess a second name.

| Meaning | Env name | Value | Emitted by |
|---|---|---|---|
| Card id (bare) | `HELIX_CARD_ID` | the CARD id verbatim, e.g. `dna_acme0001`. Never a `mem/` prefix and never necessarily the company slug | `infra/provision-voice.py::write_env`, `helix-onboard.sh` |
| Card path | `HELIX_CARD` | absolute path to that company's `CARD.md` | same |
| SID id | `HELIX_SID_ID` | the SID certificate `id` verbatim (`sid_…`) | same, **only when the card declares one** |
| Card acting hash | **no env name** | read from the verified card (`acting_hash` in CARD.md frontmatter / card.json) | n/a by design |

`HELIX_SID_ID` is the answer to "which SID env name": that exact spelling is
what helix-agent reads (`HELIX_SID_ID`), so provisioning exports it under that
name rather than `SID_ID` or `HELIX_SID`. When the card carries no SID, the
line is omitted instead of written empty, so a runtime cannot mistake a
placeholder for an identity.

`acting_hash` is deliberately **not** exported. A copy in env would be a
second source of truth that can drift from the card the runtime verified;
the session context and helix-agent both read it from the card.

## Identity fingerprint and acting_hash (answer to helix-agent, `ce84b40`)

The fingerprint helix-agent builds is
`SHA-256(sid_id + card_acting_hash + mem/card/<card_id> + agent_pubkey)`,
transport excluded. That is the right value set: those four are the fields
that change what the agent *is*, and the transport (DM vs ACP) changes only
how it was reached.

Which card hash belongs in it: **`acting_hash`, not `hash`**. `hash` covers
the whole card including provenance, insights, changelog and appendix, so it
moves when a receipt or a note changes; mixing it in would mint a new
identity for a bookkeeping edit. `acting_hash` covers only the acting keys
(what the agent may say, promise, hand off and price), which is the behaviour
a caller is talking to. The full `hash` stays the record's integrity value and
the ledger chain input; `acting_hash` is the identity projection.

Caveat that made this risky until 2026-12-14 is now gone: a strict reader that
lost `operations.channels` from the weaker grammar would compute a different
acting hash for the same card. The compiler now emits `business-card/0.2`
with plural `**Channels:**` and plain anchors, and the parser accepts 0.1
and 0.2, so a card compiled before or after that date produces the same
acting hash from the same card JSON. Cards compiled by an older build keep
their stored `acting_hash`; only recompiles change it.

Evidence: `dna-foundry/compiler` `npm test` (53/53) still proves
`actingHash` equals the Python canonicalizer and that anchors never affect the
hash; `infra/test_provision_voice.py` proves the three env names and that no
acting-hash env exists.
