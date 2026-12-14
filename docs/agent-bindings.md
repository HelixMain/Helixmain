# Company → agent bindings

Status: **working** (`dna-foundry/api/src/services/agentBindings.ts`), behind the
contract in [openbot-api.md](contracts/openbot-api.md) §2 and
`agent-os/contracts/openbot-agent-binding.json`.

## Why a binding names a card hash

A binding says "this agent, on this runtime, may answer for this company". The
contract adds one field that changes what that sentence means:

```
card_version + card_hash
```

An agent grounded on card v3 that keeps answering after the owner changed the
opening hours is not a small bug: it tells a customer something the business no
longer says. So the binding stores the exact card hash it was compiled from, and
**the store refuses to bind a company that has no card at all** (`409`) rather
than recording a binding nobody can ground.

## `stale` is computed, never stored

```
status(binding) = revoked | paused        ← a human decision, kept
                | stale   if card.hash != binding.card_hash, or no card
                | active  otherwise
```

- Derived on every read, so a card edit shows up on the next request without a
  background job and without rewriting every file.
- A decision outranks a moved card: `revoked` and `paused` stay what they are.
  Telling an owner "this agent is paused" is more useful than "its card moved".
- The old pin is kept, not overwritten. A `stale` binding still lists the version
  and hash it was grounded on, which is the whole audit value of the field.
- `refresh` re-captures version + hash and returns the binding to `active`;
  `revoke` keeps the record (an agent that was once allowed is history).

## Routes (contract paths)

| Method | Path | Credential |
| --- | --- | --- |
| GET | `/companies/:id/agents` | company or owner |
| GET | `/companies/:id/agents/:bindingId` | company or owner |
| POST | `/companies/:id/agents` | **owner** (binding changes what may speak for the company) |
| POST | `/companies/:id/agents/:bindingId/refresh` | owner |
| POST | `/companies/:id/agents/:bindingId/revoke` | owner |

`refresh` and `revoke` are additive: the contract does not name them yet.

Binding one agent + one runtime is idempotent: posting again with the same
`agent_id` and `runtime` updates that binding (role, channels, and the card it
points at) instead of stacking duplicates that each claim a different version.

Storage is one file per binding at `<company>/agent-bindings/<binding_id>.json`
(0600, atomic rename), so a restart cannot lose the pinning.

## Tenant isolation

Three layers, because one is not enough:

1. the route gate (`requireAuth`) refuses a foreign company on every
   `/companies/:id/...` path, which the isolation suite probes route by route;
2. every store call takes the company id from the path, and every path is built
   from `<companies-root>/<company>/agent-bindings/`, so there is no shared file
   to collide on;
3. a binding file whose `company_id` does not match the company that read it is
   treated as absent, so a copied or mis-filed record cannot be served.

A binding id from company B addressed through company A's path returns `404`
(not `403`, and certainly not the binding).

## Evidence

`cd dna-foundry/api && npm test` — **46 pass, 0 fail**, 8 of them in
`test/agentBindings.test.mjs`:

- a binding stores the card version and hash, and the file on disk carries them;
- a company with no card cannot be bound (`409`, "no card");
- editing the card makes the binding `stale` on the next read (list and get), the
  old pin is retained, `refresh` returns it to `active` with the new version and
  hash, and a reload stays `active`;
- re-binding the same agent updates one binding (200, same id) instead of creating
  a second;
- a revoked binding stays `revoked` after the card moves, and cannot be refreshed;
- tenant isolation in both directions: B's key is refused for A's list, A's
  binding, A's refresh and A's create, A's binding survives untouched, and B's
  binding id through A's path is `404`;
- invalid input (empty agent, unknown runtime, unknown role, no channels, unknown
  channel) is refused with a reason and stores nothing;
- a company key cannot bind (owner act only).

`docs/authorization-matrix.md` regenerated: 129 routes, 48 company-scoped.
