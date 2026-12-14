# Contract index

**This is the durable record of what OMO publishes as a contract.** If a contract
changes, it changes here in the same commit; a contract that is not in this table
is not a contract, it is a file.

The rule: **the file wins over this table.** This index tells a reader which
contracts exist, at what version, who consumes them and what the last amendment
was. It never restates a shape, because two copies of a shape is the thing this
whole exercise is fixing.

Consumers are named as repos or runtimes, not as people: "OpenBot" means the
platform server-to-server, "helix-agent" and "agent-phone" are separate repos, "SID"
is the identity steward.

## Cross-repo contracts

A contract is cross-repo when a reader outside OMO must agree with it. Those are
the only rows that may appear here.

| Contract | File(s) | Version | Consumed by | Last amendment |
| --- | --- | --- | --- | --- |
| Business card | `agent-os/contracts/dna-card.json`, `agent-os/contracts/business-card-spec.md`, `agent-os/contracts/card-format-compatibility.md` | `business-card/0.2` emitted, `0.1` and `0.2` parsed; **the spec page still says `0.1`** (drift below) | OMO compiler/api/dashboard, upstream `card-protocol`, agent-voice, OpenBot card agents | 2026-12-14 · `card-md.ts` emits `0.2` and `card-md-parse.ts` accepts both; `api/src/index.ts` stamps `format` on compiled cards |
| Agent binding record | `agent-os/contracts/openbot-agent-binding.json` | `1` (unversioned in file) | OpenBot platform, helix-agent, OMO (`services/agentBindings.ts`) | 2026-12-14 · `da6bc50` first published; store implemented later without changing the shape |
| Provider registry | `agent-os/contracts/provider-registry.schema.json`, `agent-os/contracts/provider-registry.md` | `helix.provider-registry/1` | helix-agent, OpenBot dashboard, OMO dashboard + provisioning | 2026-12-14 · `9d1a68e` eleven ambiguities closed, shared-file role rule adopted |
| Provider config | `agent-os/contracts/openbot-provider-config.json` | `helix.provider-registry/1` (embedded `schema` const) | OpenBot platform | 2026-12-14 · `da6bc50` first published |
| Company record | `agent-os/contracts/openbot-company.json` | `1` (unversioned in file) | OpenBot platform | 2026-12-14 · `da6bc50` first published |
| Session context | `agent-os/contracts/session-context.json`, `agent-os/contracts/session-context.md` | `1` (unversioned in file) | OMO swarm (every channel loads it first), SID (identity reference), SparkGatekeeper (the embedded grant), OpenBot runtimes | 2026-12-13 · `f7e344b` `sid_id` aligned with the SID steward interface |
| Agent identity binding | `agent-os/contracts/agent-identity-binding.json`, `agent-os/contracts/agent-identity-binding.md` | `helix.agent-identity-binding/1` | SID, agent-phone (SID/CARD registry file), the browser door (Nostr `kind:0`) and the mesh door (Card Genesis) | 2026-12-14 · `e5ad04c` ported to agent-phone `fc5b5c7` binding registry |
| Telephony port | `docs/telephony-port-omo.md` | `1` (prose contract, no marker) | agent-phone (`InboundRouter`) | 2026-12-14 · `6a28440` binding records handed over unchanged (agent-phone `c05de82`) |

## How a version is written

Three cases, and the index must say which one applies:

| Marker | Where | Example |
| --- | --- | --- |
| A `helix.<name>/<n>` string | a `const` in the record, or the schema `$id` | `helix.provider-registry/1`, `helix.agent-identity-binding/1` |
| A `format` string | the card frontmatter, because a card is a document before it is data | `business-card/0.2` |
| Nothing | the file has no marker; the index records `1` and says so | the three `openbot-*.json` schemas, `session-context.json` |

An unversioned file is a debt, not a style choice. Adding a `schema` const to those
records now would change shapes that OpenBot already reads, so the debt is recorded
rather than paid silently: when one of them next changes for a real reason, it gains
its `helix.<name>/2` marker in that commit.

**Bumping:** additive and optional is a minor amendment, recorded in the row and the
file; anything that removes a field, adds a required one, or changes the meaning of
an existing value is a new version number, and the old version stays readable until
its consumers have moved. A reader that meets a version it does not know must refuse
the document (the same fail-closed rule as the fields themselves).

## Amendments, newest first

| Date | Commit | Contract | What changed |
| --- | --- | --- | --- |
| 2026-12-14 | `9d1a68e` | Provider registry | Required `schema`; unknown fields refused at every level; slots at `providers.<role>`; `tiers` an ordered object; `fallback` singular; `scopes` two levels; `tenant` a company id; derived refs use `id`; memory scope/namespace required; `secret://` never translated to an env name; roles carried at load and refused at selection. |
| 2026-12-14 | `da6bc50` | Binding record, provider config, company record | Three schemas published for the authenticated OpenBot API. |
| 2026-12-14 | `6a28440` | Telephony port | Binding records handed to agent-phone unchanged. |
| 2026-12-14 | `e5ad04c` | Agent identity binding | Ported to the agent-phone `fc5b5c7` binding registry. |
| 2026-12-13 | `f7e344b` | Session context | `sid_id` aligned with the SID steward interface. |

## Not cross-repo

Internal records, listed so nobody mistakes them for a published contract. They may
change with the code that reads them, and no outside reader is promised anything.

| File | What it is |
| --- | --- |
| `agent-os/contracts/worker.json`, `worker-invocation.json`, `task.json`, `goal.json` | agent-os worker and job records |
| `agent-os/contracts/action-proposal.json`, `policy-decision.json`, `verification.json`, `receipt.json`, `ledger-event.json` | the action, policy, verification and receipt chain |
| `agent-os/contracts/agent-identity.json`, `organization.json`, `canonical-memory.json`, `tool-result.json` | identity, org, memory and tool-result shapes inside OMO |
| `agent-os/contracts/provider-registry.defaults.json`, `provider-registry.eco-seed.json` | shipped data that *conforms to* the registry contract, not contracts themselves |
| `agent-os/contracts/seven-powers.md`, `openshell-policy-template.yaml` | guidance and a template |

## Deliberate decisions, so they are not mistaken for oversights

- **No per-aspect memory scope.** `memory` sits at the document root; a `memory`
  block inside `scopes.<aspect>` is refused rather than half-applied. Scope decides
  who can see a customer's data, and a per-aspect override would turn a tenant-wide
  guarantee into a per-call judgement. That is a decision, not a gap: a future
  implementer should not "fix" it.
- **Unknown roles are carried, roles outside the table are refused.** One shared
  account file may name `image` or `telephony` for a runtime that only does `llm`;
  refusing the file at load would make it unreadable by everyone. The typo case
  (`telephonyy`) is still a load error.
- **`family`-style provider aliases are not in the registry.** A vendor name lives in
  exactly one place per company, and adding a second spelling would be the same bug
  the registry exists to prevent.

## Drift this index already found

- **Card format: the pages and the code disagree.** The code emits
  `business-card/0.2` (`dna-foundry/compiler/src/card-md.ts:143`) and parses both
  `0.1` and `0.2` (`card-md-parse.ts:422`); the API stamps
  `format = business-card/0.2` on compiled cards (`dna-foundry/api/src/index.ts:953`).
  Meanwhile `business-card-spec.md` is titled `business-card/0.1`, and
  `card-format-compatibility.md` still records decision A ("helixmain emits `0.1`
  until `0.2` is implemented end-to-end") and states the compiler "rejects any other
  format at parse time", which is no longer true.

  This index records the emitting reality and says the pages are stale. It does not
  rewrite them, because `card-format-compatibility.md` records an **owner decision**
  and `business-card-spec.md` is the **spec of record**: a steward reconciling an
  owner decision with the code would be choosing business behaviour on someone else's
  behalf. The emitter is what production does today, so that is what the row says
  until an owner decides whether the pages move to `0.2` or the emitter returns to
  `0.1`. Flagged for Bino.

- **No other disagreement found.** Every other version marker in a file matches its
  row, and the test refuses to let that drift silently.

## How to add or amend a contract

1. Change the file (schema, doc, or both).
2. Add or update its row: version, consumers, last amendment.
3. Add an entry to "Amendments, newest first" naming the commit.
4. If it is a new contract, say whether it is cross-repo; if it is not, add it to the
   internal table instead.
5. Run `python3 -m unittest infra.test_contracts_index` so the index cannot drift
   from the files.
