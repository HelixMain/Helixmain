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
| Business card | `agent-os/contracts/dna-card.json`, `agent-os/contracts/business-card-spec.md`, `agent-os/contracts/card-format-compatibility.md` | `business-card/0.2` (accepted standard); `0.1` parsed only | OMO compiler/api/dashboard, upstream `card-protocol`, agent-voice, OpenBot card agents | 2026-12-14 · owner decision: adopt `0.2`; spec retitled, decision A marked superseded |
| Agent binding record | `agent-os/contracts/openbot-agent-binding.json` | `1` const, required | OpenBot platform, helix-agent, OMO (`services/agentBindings.ts`) | 2026-12-14 · `version: 1` added as a required const; the store writes and checks it |
| Provider registry | `agent-os/contracts/provider-registry.schema.json`, `agent-os/contracts/provider-registry.md` | `helix.provider-registry/1` | helix-agent, OpenBot dashboard, OMO dashboard + provisioning | 2026-12-14 · `9d1a68e` eleven ambiguities closed, shared-file role rule adopted |
| Provider config | `agent-os/contracts/openbot-provider-config.json` | `helix.provider-registry/1` (embedded `schema` const) | OpenBot platform | 2026-12-14 · `da6bc50` first published |
| Economy APIs (usage ledger, credit metering, economic approvals, Stripe billing) | `docs/economy-integration-contracts.md` | unversioned (MASTER §12 audit, 2026-12-14) | SID quota hooks, Helixmain consumers | 2026-12-14 · first published; metering/checkout tenant-isolation gaps closed in the same change |
| Provider ports / manifest (Card-Protocol) | `agent-os/contracts/provider-registry.md` | `provider-ports-0.2` / `provider-manifest/0.2`, version 0.2 (amendment 1) | OMO provider registry readers (python + dashboard API) and the Eco seed | 2026-12-14 · amendment 1 (Card-Protocol `d892549`): added port web and capabilities web.fetch, model.vision, model.ocr, avatar_render.upscale, avatar_render.lip_sync · additive · consumers with a closed port list must take the amendment before accepting a web adapter |
| Company record | `agent-os/contracts/openbot-company.json` | `1` const, required | OpenBot platform | 2026-12-14 · `version: 1` added as a required const |
| Session context | `agent-os/contracts/session-context.json`, `agent-os/contracts/session-context.md` | `1` (unversioned in file) | OMO swarm (every channel loads it first), SID (identity reference), SparkGatekeeper (the embedded grant), OpenBot runtimes | 2026-12-13 · `f7e344b` `sid_id` aligned with the SID steward interface |
| Agent identity binding | `agent-os/contracts/agent-identity-binding.json`, `agent-os/contracts/agent-identity-binding.md` | `helix.agent-identity-binding/1` | SID, agent-phone (SID/CARD registry file), the browser door (Nostr `kind:0`) and the mesh door (Card Genesis) | 2026-12-14 · `e5ad04c` ported to agent-phone `fc5b5c7` binding registry |
| Telephony port | `docs/telephony-port-omo.md` | `1` (prose contract, no marker) | agent-phone (`InboundRouter`) | 2026-12-14 · `6a28440` binding records handed over unchanged (agent-phone `c05de82`) |

## How a version is written

Three cases, and the index must say which one applies:

| Marker | Where | Example |
| --- | --- | --- |
| A `helix.<name>/<n>` string | a `const` in the record, or the schema `$id` | `helix.provider-registry/1`, `helix.agent-identity-binding/1` |
| A `format` string | the card frontmatter, because a card is a document before it is data | `business-card/0.2` |
| Nothing | the file has no marker; the index records `1` and says so | `session-context.json` |

An unversioned file is a debt, not a style choice. The binding record and the company
record paid theirs on 2026-12-14 with a required `"version": 1`; the store writes it
and refuses a record that carries a version it does not know. `session-context.json`
still has no marker: it is read by the swarm and by SID, so it gets one the next time
its shape changes for a real reason, in that commit, rather than as a cosmetic edit
now. `openbot-provider-config.json` needs none: it already names its shape with
`schema: helix.provider-registry/1`.

**Bumping:** additive and optional is a minor amendment, recorded in the row and the
file; anything that removes a field, adds a required one, or changes the meaning of
an existing value is a new version number, and the old version stays readable until
its consumers have moved. A reader that meets a version it does not know must refuse
the document (the same fail-closed rule as the fields themselves).

## Amendments, newest first

| Date | Commit | Contract | What changed |
| --- | --- | --- | --- |
| 2026-12-14 | `d892549` | Provider ports / manifest (Card-Protocol) | Amendment 1 consumed by OMO: closed port list in both registry readers accepts the new `web` port; Eco seed gains free defaults plus disabled premium overrides for web.fetch, model.vision, model.ocr, avatar_render.upscale, avatar_render.lip_sync. Additive; no card/manifest hash change. |
| 2026-12-14 | `9095130` | Binding record, company record | Required `"version": 1` added to both; the store writes it and refuses a record with an unknown or absent version; the schemas enforce it and a JSON Schema validator proves it in the test. |
| 2026-12-14 | `eb2e8ea` | Business card | Owner decision: adopt `business-card/0.2`. Spec retitled with "changes from 0.1" (seven acting keys, canonical JSON field names, plural channels, plain anchors, `previous_version`); decision A marked superseded; `0.1` remains parsed, never emitted. |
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

- **Card format (found 2026-12-14, resolved the same day).** The pages then said
  `business-card/0.1` while the code emitted `0.2` (`compiler/src/card-md.ts:143`,
  and `api/src/index.ts:953` stamped it) and the parser accepted both
  (`card-md-parse.ts:422`). This index recorded the emitting reality and declined to
  rewrite an owner decision. The owner decided on 2026-12-14: **adopt `0.2`**, because
  the emitter and parser are already there, no company card has been minted, and the
  acting layer, plural channels and plain anchors had landed. Actioned as an
  amendment: `business-card-spec.md` retitled to `0.2` with a "changes from 0.1"
  section, and decision A kept visible in `card-format-compatibility.md` marked
  superseded rather than deleted. The history is the point, so it stays.

- **No open disagreement.** Every version marker in a file matches its row, and the
  test refuses to let that drift silently.

## How to add or amend a contract

1. Change the file (schema, doc, or both).
2. Add or update its row: version, consumers, last amendment.
3. Add an entry to "Amendments, newest first" naming the commit.
4. If it is a new contract, say whether it is cross-repo; if it is not, add it to the
   internal table instead.
5. Run `python3 -m unittest infra.test_contracts_index` so the index cannot drift
   from the files.
