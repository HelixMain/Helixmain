# OMO

**Company DNA, turned into a consistent brand and a team of agents.** OMO helps a company turn its website and source materials into a living, reviewable profile that can power on-brand content and company-specific AI agents.

## The product loop

1. **Extract** a company's identity, voice, offers, operations, policies, knowledge, and visual brand from its website and supplied materials.
2. **Review** every extracted or inferred fact, keep its provenance, and have the owner confirm changes.
3. **Maintain** the versioned Business DNA card as the shared source of truth.
4. **Create** on-brand content and company agents from the confirmed card.
5. **Give each company a SID**: its AI avatar, influencer, or mascot, grounded in the company's approved DNA and connected to the capabilities it is allowed to use.

## The card is the contract

`CARD.md` is the human-readable card. The `card-protocol` repository owns its portable format, canonicalization, hashing, and verification. OMO's DNA Foundry owns extraction, review, updates, and the product flows that use the card.

The card covers identity, voice, sound, offer, operations, policy, handoff, knowledge, and provenance, with a hash-chained mutation history. Inferred data stays distinguishable from owner-confirmed facts.

## Layout

- `dna-foundry/swarm/` — Python extraction, orchestration, sensing, and proposed card changes
- `dna-foundry/compiler/` — TypeScript CARD.md emitter, parser, and verifier
- `dna-foundry/api/` — API for cards, jobs, and versions
- `dna-foundry/mcp/` — tools for extraction, compilation, sensing, proposals, and agent identity
- `agent-os/` — platform contracts and governance; the published cross-repo
  contracts, with versions, consumers and amendments, are indexed in
  [`agent-os/contracts/CONTRACTS.md`](agent-os/contracts/CONTRACTS.md)
- `spark-gatekeeper/` — approval and execution gates
- `site/` — public website and generated company pages

## Related core repositories

`card-protocol` defines cards; `minipae` provides portable encrypted memory; `agent-phone` provides identity and call signaling; `agent-voice` provides the voice endpoint and media; `SID` defines agent identity. `Agent-Mesh` and `mesh-voice` are a separate direct-IP Meshenger-compatible call path. `helix-agent` is a Nostr DM agent that uses minipae and can hand voice offers toward agent-voice.

The GitHub source repository is still named `cryptonomicsed-byte/helixmain`; the connected GitHub account cannot rename it. The local Gitea backup and this workspace checkout are named `OMO`.

## License

Proprietary — all rights reserved. See [`LICENSE`](LICENSE) and
[`LICENSE-DECISION.md`](LICENSE-DECISION.md). Vendored and third-party
components keep their own licenses.
