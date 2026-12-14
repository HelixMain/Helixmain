# Company change history and revert

Status: **working** (`dna-foundry/api/src/services/revisions.ts`, routes under
`/companies/:id/revisions`). The changelog said *which* fields moved; this says
*what the card was*, so an owner can go back to a state that provably existed.

## Model

| Thing | Where | Holds |
| --- | --- | --- |
| Revision | `<company>/revisions/<seq>-<hash12>.json` | `{meta, card}` — a full card snapshot plus its canonical `hash` and `acting_hash` |
| Changelog | `<company>/changelog.json` | hash-chained field-path entries, now including `restored` |
| Revert receipt | `<company>/receipts/revert-<id>.json` | sealed record of one revert, chained to the previous receipt |

Hashes are computed by the **compiler's own** `cardHash`/`actingHash`
(`dna-foundry/compiler/dist/index.js`), not re-implemented in the API: one
definition, so a revision can be checked against the card it claims to be.

## Rules

- **A revision is trusted only if its stored hash matches a recomputed hash of
  its own stored card.** A hand-edited snapshot is refused with `409` and the
  card is not touched. Fail closed, never "revert to something that never
  existed".
- **Revert appends, never rewrites.** Before writing, the current state is
  captured as its own revision, and the restored state is captured again as the
  new head. So a revert is itself undoable and history only grows.
- **Refusal changes nothing.** The order is: verify revision → capture the
  pre-revert state → write → changelog → receipt.
- **Owner credential required** for snapshot and revert, not just a company key.
- **Receipts are hash-sealed** (`receipt_hash` over the body) and chain-linked
  (`previous_receipt_hash`, `genesis` for the first), so a deleted or edited
  receipt is detectable on read (`verified` field).

## Receipt shape

```json
{
  "id": "revrcpt_<16 hex>",
  "kind": "card.revert",
  "company_id": "acme",
  "revision_id": "rev_001_ab12cd34ef56",
  "from_hash": "<card hash before>",
  "to_hash": "<card hash restored>",
  "acting_hash": "<acting hash of the restored card>",
  "author": "owner",
  "at": "2026-12-14T...Z",
  "changelog_entry": "<entryHash>",
  "previous_receipt_hash": "genesis",
  "receipt_hash": "<sha256 of the body above>"
}
```

This is deliberately narrower than `agent-os/contracts/receipt.json` (which
describes an agent action end to end). A card revert is a governance event, not
an agent turn; it carries the hashes an auditor needs and nothing it would have
to invent.

## Routes

| Route | Gate | What it does |
| --- | --- | --- |
| `GET /companies/:id/revisions` | auth | revision list + current head |
| `POST /companies/:id/revisions` | auth + owner | snapshot the card as it stands, so "before I try this" is one call |
| `POST /companies/:id/revert/:revisionId` | auth + owner | restore that revision, return the new revision + receipt |
| `GET /companies/:id/receipts` | auth | revert receipts with `verified` recomputed |

Revisions are also captured automatically after a successful extraction
(`POST /extract`) and after an owner-confirmed card edit, so history exists
without anyone remembering to snapshot.

## Evidence

`node --test test/revert.test.mjs` — 7 tests, 7 pass, against the built server:

- an edit is captured as a revision whose hash equals `cardHash` of the card on
  disk, and the head follows the file;
- revert restores the exact stored card: recomputed hash equals the stored
  revision hash, `from_hash` equals the pre-revert hash, the newer field is gone;
- the revert is itself a revision (`reverted_from` set) and the pre-revert state
  stays in history, so the revert is undoable;
- the receipt verifies (`verified: true`), chains from `genesis`, and the
  changelog gained exactly one `restored` entry at the head;
- an unknown revision is `404` and the card hash is unchanged;
- a tampered snapshot is `409` ("fails its own hash check") and the card hash is
  unchanged;
- revert without the owner key is `403`;
- another company's key cannot read the history (`403`).

## Known limit

Revision files hold the whole card, so storage grows with edit count, times card
size. There is no rotation or pruning yet: deleting history is the one thing a
change-history feature must not do silently, so retention is a decision for the
owner (Bino), not a default invented here.
