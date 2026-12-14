# Agent identity binding — one record, three doors

Status: **contract drafted** (`agent-os/contracts/agent-identity-binding.json`),
schema and signatures tested. No door code was edited; the diffs at the end are
for Bino to route.

## Why this exists

Three doors carry the same fact today, in three shapes:

| Door | Carrier | What it holds |
| --- | --- | --- |
| browser | Nostr kind:0 metadata, `content.agent_voice_binding` | `acting_hash` + a card id |
| mesh | card genesis, signed extra fields | `sid_id`, `card_id`, `acting_hash` |
| telephone | SID/CARD registry file, root-owned | `sid`, `agent_pubkey_hex`, `card_md` (card id and hash parsed out of the CARD text) |

Same semantics, three carriers, three validators. That is a drift generator: the
first door to normalise a field slightly differently (a `sha256:` prefix, a colon
in a SID id, a hex string upper-cased) produces a binding that is valid in one
place and invalid in another, with no error anywhere, because nothing compares
them.

The record below is the transfer form. A door may keep its own storage; what it
publishes or reads must be reducible to these bytes.

## The record

`helix.agent-identity-binding/1`, canonical JSON, extra fields refused.

| Field | Type | Rule |
| --- | --- | --- |
| `schema` | const | `helix.agent-identity-binding/1`. Unknown value → refuse, do not guess. |
| `sid_id` | string | `^sid_[a-z0-9][a-z0-9-]*$`, at most 96. Underscore form, hyphens inside. |
| `card_id` | string | `^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}$`. The card id, not the company slug: a slug can be renamed, a card id is what hashes and memory namespaces reference. |
| `card_hash` | string, optional | `^[0-9a-f]{64}$`. The full canonical card hash. `card_id` names the card, `card_hash` pins its exact bytes, so a reader that identifies a card by digest never has to overload the id. |
| `acting_hash` | string | `^[0-9a-f]{64}$`. Bare lowercase hex, **no `sha256:` prefix**. The ACTING hash, not the full card hash: a bookkeeping edit must not invalidate a live binding. |
| `pubkey` | object | `{alg, encoding, value}`. The runtime key that will act under the binding. `ed25519`+`hex` for mesh and telephone; `secp256k1-xonly`+`bech32` for a Nostr npub. |
| `door` | enum | `browser` \| `mesh` \| `telephone`. Door-scoped on purpose: a telephone registry entry must not authorise a browser session just because both name the same card. |
| `issued_at` | integer | Unix seconds, UTC. An integer on purpose: `2026-12-15T09:00:00Z`, `+00:00` and fractional seconds are three spellings of one instant, and a signed body must have exactly one. |
| `expires_at` | integer, optional | Absent = valid until the acting hash changes or a newer binding replaces it. Present = refuse at or after it, no grace. |
| `signer_pubkey` | object | `{alg: ed25519, encoding: hex, value}`: the **company identity key** that signed this record. The same key shape as `pubkey`, so no reader special-cases the signer. Pinned by the verifier, not discovered from the record. |
| `signature` | string | Ed25519, 128 hex, over the canonical body below. |
| `carrier` | object, optional | `{kind, ref}`: where the door publishes it (`nostr-kind0`, `card-genesis`, `registry-file`). Informational, **outside the signature** so a carrier move does not require re-signing an identity. |

## The signed body (canonicalisation)

The signature covers exactly these bytes, and nothing else:

1. take the record;
2. remove `signature` (it is the output) and `carrier` (transport detail);
3. serialise as JSON with **object keys sorted lexicographically at every level**,
   **no insignificant whitespace** (`","` and `":"` separators), UTF-8, and no
   ASCII escaping of non-ASCII text;
4. sign those bytes with Ed25519; put the 128-hex result in `signature`.

This is the same family of rule the compiler already uses for `cardHash` and the
receipt chain, so one canonicaliser per language covers cards, receipts and
bindings instead of three.

Two consequences worth stating, because both are cheap to get wrong:

- **Key order never leaks into the hash.** A door that re-serialises with its own
  field order still verifies, because step 3 sorts.
- **Numbers and booleans have one spelling.** There is no float in this record by
  design; timestamps are integer unix seconds (not RFC 3339 strings) for the same
  reason, and if a float is ever added it must be shortest round-trip form.

### Verification order (fail closed at the first failure)

1. `schema` is a value the reader knows.
2. Schema validation, extra fields refused.
3. Signature over the canonical body, using the pinned `signer_pubkey`.
4. `acting_hash` equals the acting hash the reader computed from the card itself
   (never trusted from the record; a record can be old, a card cannot lie about
   its own bytes).
5. `door` matches the door doing the reading.
6. `expires_at`, if present, is in the future; `issued_at` is not far in the future.
7. No newer binding exists for the same `(sid_id, card_id, door)`; the newest
   `issued_at` wins and the older ones are refused rather than merged.

## Which key signs a binding record

**The company identity key: one Ed25519 key per company, purpose-built for
assertions about that company. It is NOT `HELIX_BUNDLE_KEY`.**

- Name: `HELIX_IDENTITY_KEY`, default path `/etc/helix/identity/<company>.ed25519.key`,
  mode 0600 (directory 0750), PKCS8 PEM, created once, never printed, and
  referenced (not copied) from the per-company settings file.
- Minted by provisioning (`infra/provision-voice.py::ensure_identity_key`), which
  also writes the public sidecar `<company>.ed25519.pub` (raw 64 hex, 0644) so a
  verifier can pin the signer without ever holding the key. A second run reuses
  the key; a key that is group- or world-readable, or a symlink, stops
  provisioning rather than being used.
- `signer_pubkey.value` in the record is that key's public half. A verifier pins it from
  the company's provisioning record; it is never read out of the record it is
  validating.
- When the card declares its own agent key, `signer_pubkey` must be that key, so a
  binding cannot be signed by a party the card never named. Today the card has no
  such field, so the pin comes from provisioning (`<company>/identity`).
- Nostr key is not the signer. The per-company secp256k1 key remains the company's
  **channel** identity and appears as `pubkey` for the browser door; signing the
  record with it would drag BIP340 verification, and Nostr event time/relay
  scoping, into three runtimes that already verify Ed25519 for bundles and
  receipts. A binding must outlive an event.

Why not reuse `HELIX_BUNDLE_KEY`:

| | Bundle key | Identity key |
| --- | --- | --- |
| Signs | what a customer may be told (public projection) | who the agent is, at a door |
| Rotation | on a projection or storage compromise | on an identity compromise only |
| Compromise cost | a false public page, replaceable by re-promotion | an impostor answering the phone as the company |
| Verifier | the API process that serves the page | browser door, mesh door, PBX, offline auditors |
| Lifetime | per promotion | across promotions, providers and card edits |

They fail differently and are rotated by different people, so they must not be
the same key: with one key, a bundle rotation would silently invalidate every
live binding, and a binding leak would hand over the publishing key.

**Invite-token allow-list (agent-voice): reuse the identity key, not the bundle
key, and separate by purpose inside the signed body.** An invite is a short-lived
assertion by the same company about the same identity, so it belongs to the same
key. The token is its own `schema` (`helix.invite-token/1`) with a `purpose`
field inside the signed bytes, so a binding signature can never be replayed as an
invite, or an invite as a binding; that separation is what stops one signed
document from being reused in the other's place, and it costs a string.

## Mapping: record → what each door has today

### Browser door (agent-voice, `9ea6aba`)

| Record field | Today | Verdict |
| --- | --- | --- |
| `acting_hash` | `content.agent_voice_binding.acting_hash` | present, same semantics |
| `card_id` | a card id alongside it | present |
| `sid_id` | absent | **add** |
| `pubkey` | the Nostr npub that signs the kind:0 event | present as identity, needs the `{alg, encoding, value}` wrapper |
| `door` | absent (implied by being kind:0) | **add** |
| `issued_at` | event `created_at` exists | map it, **do not** reuse relay timestamps |
| `expires_at` | absent | optional, add when invites are introduced |
| `signer_pubkey` / `signature` | the kind:0 event signature | **not equivalent**: an event signature covers the whole event, so publish the canonical body verbatim in a `record` field and sign it with the identity key |

### Mesh door (mesh-voice, `435770a`)

| Record field | Today | Verdict |
| --- | --- | --- |
| `sid_id` | genesis extra field | present |
| `card_id` | genesis extra field | present |
| `acting_hash` | genesis extra field | present (confirm bare hex) |
| `pubkey` | the genesis signer / agent key | present, needs the wrapper |
| `door` | absent | **add** (`mesh`) |
| `issued_at` | genesis creation time | map it, keep it distinct from the genesis timestamp |
| `expires_at` | absent | optional |
| `signer_pubkey` / `signature` | genesis signature only | **add** a signature over the canonical body; a genesis signature attests the genesis, not this triple |

### Telephone door (agent-phone + OMO's registry writer)

Registry file `<tenant>.json`, one array entry per callable agent. Until
agent-phone `fc5b5c7` it was `{agent_pubkey_hex, sid, card_md}` with the card id
and hash parsed out of the CARD text. It is now an array of these records, and
OMO's loader (`infra/voice_pipeline.py`) reads and verifies them.

| Record field | Before `fc5b5c7` | Now |
| --- | --- | --- |
| `sid_id` | `sid` as `sid:eco-voice-reception` (colon form) | underscore form, per D5 |
| `card_id` | only inside `card_md` frontmatter | explicit field (`dna_...`), plus `card_hash` for the digest |
| `acting_hash` | only inside `card_md` frontmatter (`sha256:` prefix) | explicit bare hex |
| `pubkey` | `agent_pubkey_hex` | `{alg, encoding, value}` |
| `door` | absent | `telephone` |
| `issued_at` / `expires_at` | absent | integer unix seconds |
| `signer_pubkey` / `signature` | absent | present; verified in OMO's loader, because agent-phone validates structure only |

The production path is unchanged: `/etc/helix/telephony/sid_cards/<tenant>.json`
(`HELIX_SID_CARDS_DIR` overrides), written by OMO provisioning, one file per
tenant. The name is kept for existing deployments; `bindings_path()` is the
alias new code should call.

The record goes to `AgentBindingRegistry.from_records` **unchanged**: OMO
verifies the signature on those bytes and passes the same object on. Since
agent-phone `c05de82` there is no field renaming and no digest in the `card_id`
slot, so the bytes a door verifies are the bytes that were signed.

## Contract diffs (for Bino to route)

| # | Repo | Diff | Why it matters |
| --- | --- | --- | --- |
| D1 | agent-voice | publish a canonical `record` (the signed body plus `signature`) in `content.agent_voice_binding`, adding `sid_id`, `door`, `issued_at`, and the identity-key signature | a kind:0 event signature cannot be re-verified as a record signature; without the record bytes, the browser door is the only door whose binding cannot be checked by the others |
| D2 | mesh-voice | add `door`, `issued_at`, `pubkey.alg/encoding`, and a signature over the canonical body | a genesis signature attests the genesis, not the (sid, card, acting_hash) triple |
| D3 | ~~agent-phone + OMO registry writer~~ **settled** | registry holds full records; OMO writes and verifies them, path unchanged | done on the OMO side in the port rewrite for `fc5b5c7` |
| D4 | agent-voice, mesh-voice, agent-phone, OMO | one convention for `acting_hash`: bare hex in records and JSON, `sha256:` only in CARD.md frontmatter, stripped on read | today both spellings exist; a prefix mismatch makes two valid bindings compare unequal |
| D5 | ~~agent-phone + OMO registry writer~~ **settled for OMO** | SID ids in underscore form (`sid_eco-voice-reception`); the colon form stays only at a boundary that normalises it | the schema, the fixtures and OMO's loader all use the underscore form now |
| D6 | all three doors | declare the key algorithm, not just the key string | an npub and a 32-byte hex both look like "a pubkey"; a verifier that guesses the curve reports a valid identity as broken |
| D7 | agent-voice | invite-token allow-list signs with the company identity key under `helix.invite-token/1` with `purpose` in the body | keeps an invite from being replayable as a binding, and stops a fourth key from appearing |
| D8 | ~~agent-phone~~ **settled at `c05de82`** | `schema` is a required signed field, `type` is refused, `signer_pubkey` is a key object | OMO's schema-to-type shim is deleted: the record is verified on, and handed over as, the same bytes. An adapter that renames a field cannot preserve a signature, which is why "the door maps it" was never a fix |
| D9 | ~~agent-phone~~ **settled at `c05de82`** | `card_id` is the card id, `card_hash` the digest | agent-phone reads the id from `card_id` again and the digest from `card_hash`, so call records report an id where the contract promises an id |
| D10 | ~~agent-phone~~ **settled** | timestamps are integer unix seconds | matches the canonical-body rule: one spelling of an instant. Contract updated from RFC 3339 strings, which allowed three |

Not verified here, because OMO does not read the other repositories: the exact
JSON paths inside `content.agent_voice_binding`, whether the mesh genesis carries
a pubkey separate from the binding key, and the current `acting_hash` spelling in
each carrier. These are marked as questions rather than facts, and the mapping
tables above follow the shapes Bino described.

## Fixtures and tests

- `agent-os/contracts/agent-identity-binding.json`: the schema (draft 2020-12,
  `additionalProperties: false`).
- `infra/fixtures/identity-bindings/{browser,mesh,telephone}.json`: one **signed**
  example per door. All three carry the same `(sid_id, card_id, acting_hash)`
  triple, which is the point.
- `infra/test_agent_identity_binding.py`, 17 tests: schema validity, one valid
  example per door, the three doors agreeing on the triple, missing field, extra
  field, prefixed `acting_hash`, colon-form SID, unknown door, npub labelled
  ed25519, canonical body key-order independence, canonical body excluding
  `signature` and `carrier`, every fixture signature verifying, tampering any
  signed field breaking it, a carrier move not breaking it, a foreign
  `signer_pubkey` failing, `signer_pubkey` refusing a bare hex, and `card_hash`
  optional but bare hex.

The fixture key is derived from a published seed phrase (in this file's history
and in the fixtures' test), so the examples are reproducible and carry no secret:

```
seed = sha256("helixmain identity-binding fixture v1 (not a secret, see docs/agent-identity-binding.md)")
signer_pubkey = a33d3f5cefa3c3db1cdad04ad19d26780a151b85e4db7fbfca6c635a458772a7
```

Run them where JSON Schema and Ed25519 are available:

```bash
.venv-contracts/bin/python -m pytest infra/test_agent_identity_binding.py -q
# 17 passed
python3 -m unittest infra.test_agent_identity_binding
# OK (skipped=8) — shape and bytes skip without jsonschema/cryptography
```
