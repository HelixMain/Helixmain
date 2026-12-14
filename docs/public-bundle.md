# Public bundle — what a customer-facing agent is allowed to know

Status: **working**. Compiler projection + API promotion, signing, demotion and
the grounding gate. This closes the worst finding of the security sweep: the
public call page used to build its prompt from `card.json`, so an anonymous
visitor could be told the private layer (margins, owner contact, strategy).

## The two layers, stated once

| Layer | Who may read it | Where it lives |
| --- | --- | --- |
| Private card | owner, staff, internal agents | `<company>/card.json`, `CARD.md` |
| Public bundle | any customer-facing agent, and anyone who calls the number or opens the page | `<company>/public/bundle.json` |

The bundle is a **new object**, not a filtered view: `compilePublicBundle` copies
the whitelisted fields and nothing else. A field added to the card tomorrow is
private by default, which is the only direction that fails safely.

## Whitelist (what is public)

- `identity`: name, tagline, elevator_pitch, type, location, phone, timezone, website, review_url, socials
- `voice`: tone, personality, sample_phrases, donts
- `offerings`: name, kind, description, price, orderable, dietary, duration_min
- `specials`: name, description, price, valid_from, valid_to
- `operations`: hours, channels, response_sla
- `policies`: topic + rule, and only when the rule is one of `allow`, `deny`,
  `ask-human`, `escalate` (free text is dropped, not sanitised)
- `policy_donts`, `handoff` (channel, open_hours, after_hours), `knowledge` (title, ref, kind)

Never public, wherever they appear: `strategy`, `customers`, `competitors`,
`insights`, `visual`, `field_provenance`, `margins`, `costs`, `financials`,
`internal_policy`, `staff`, `owner`, `suppliers`, `negotiation`, `notes`,
`appendix`, `changelog`, and per-field `cost`/`margin`/`supplier`/
`internal_note`/`owner_*`/`staff_names`/`payroll`.

## The leak guard

`findLeaks(bundle, card)` fails on two things:

1. a private **key** appearing in `sections`, and
2. a private **value** appearing anywhere in `sections` — including inside an
   otherwise public string, because "summarise the strategy in `about`" is the
   realistic mistake.

It ignores values shorter than 8 characters, so `"2-3"` in public text is not a
false positive. Promotion refuses with `409` and lists the leaks, and the
**previous bundle stays in place** — the site keeps serving the last approved
projection rather than an unverified new one.

## Signing and versioning

- Every bundle carries `hash` (canonical JSON of the projection, before signing)
  and an Ed25519 `signature` with the public key inline, so any reader verifies
  without trusting the API process.
- Key: `HELIX_BUNDLE_KEY` (default `/etc/helix/bundle-signing-key.pem`, created
  once, mode 0600, never printed). Losing it makes old bundles stop verifying,
  which is the honest outcome: re-promote rather than silently re-sign.
- `bundle_version` increments per promotion; `card_hash` and `acting_hash` pin it
  to the exact card. A stale bundle (card moved on) verifies as a signature but
  can be detected against the card and re-promoted.
- `omitted` lists the withheld **paths** (never values) so an owner can see what
  the projection hid.

## Promotion, demotion, receipts

| Act | Route | Rule |
| --- | --- | --- |
| promote | `POST /companies/:id/bundle/promote` | owner credential **and** `approve: true` in the body |
| demote | `POST /companies/:id/bundle/demote` | owner credential; unlinks first, paperwork after |
| read | `GET /companies/:id/bundle` | auth; returns the bundle with `verified` recomputed |
| status | `GET /companies/:id/bundle/status` | auth; promoted / version / hash / verified |

- Promotion writes the bundle, appends a `promoted` changelog entry, then writes a
  `bundle.promote` receipt carrying the **bundle hash**.
- Demotion is a single `unlink`: the next request sees no bundle, not the old one.
- One receipt chain per company: revert and bundle receipts link to each other
  (`previous_receipt_hash`), each sealed with `receipt_hash`. Verified on read.

## Grounding gate

`groundedPrompt(root, companyId)` is the only way a customer-facing prompt is
built:

1. no bundle → `503`, the assistant says nothing;
2. bundle fails hash/signature → `503`;
3. otherwise the prompt comes from `bundleSystemPrompt(bundle)`.

The private card is **not in scope** of that function: there is no parameter to
pass it in. `POST /call-message/:companyId` now uses this gate; the old inline
card-based prompt builder was deleted rather than deprecated.

## The call page renders the bundle, not the card

`GET /call/:companyId` used to read `card.json`, then fall back to scanning
`data/cards/` by organization id. Both are gone: the page loads the promoted
bundle, verifies it, and renders only the whitelisted sections (name, tagline,
hours, phone, offering names).

- No bundle, or a bundle that fails its hash/signature → **503** with a plain
  "this line is not available" page. No branding, no assistant box, no card
  fallback: an unverified projection has nothing to show.
- The page script handles `503` and `429` from `/call-message` by closing the
  conversation (`window.endTextAssistant`) with a sentence a customer can read,
  instead of printing a raw error into the transcript.
- `visual` is private, so the accent colour has no public source yet and the page
  uses its own palette.

## Cost and abuse limits on the public door

- **Per-caller spend cap** (`HELIX_CALL_SPEND_CAP_USD`, default `0.10`), checked
  against the durable budget **before** the provider call and charged afterwards
  from the gateway's real cost, with a `0.002` fallback when a call cannot report
  one. Over the cap → `429 call_session_cap_reached`, at session mint time and at
  message time.
- **Durability** (`services/callSessions.ts`): the allowance is a file per caller
  per company, `<company>/call-budget/<hash>.json`, written atomically, mode 0600,
  expiring after `HELIX_CALL_BUDGET_TTL_HOURS` (default 24). Sessions are files too
  (`<company>/call-sessions/<id>.json`), pruned after 2 hours.
- **No reconnect reset**: the key is a hash of the caller's address, not a cookie
  or session id, because minting a session is free. A caller who reconnects, closes
  the tab or restarts the browser is still the same budget. The trade is that
  callers behind one NAT share an allowance.
- **Contact form**: 5 submissions per IP per hour, same limiter shape as the concierge.

## Evidence

`cd dna-foundry/compiler && npm test` — **62 pass, 0 fail** (9 new: projection,
three leak cases including a deliberately broken bundle so the guard cannot be a
no-op, determinism/hash, projection diff, prompt contains no private fact, empty
card).

`cd dna-foundry/api && npm test` — **36 pass, 0 fail** (12 new in
`test/publicBundle.test.mjs`):

- nothing promoted until an owner says so (404 / 403 / 400 all leave the disk untouched);
- promotion produces a signed versioned bundle with a `bundle.promote` receipt whose `bundle_hash` is the bundle's;
- leak test: no private key or value in the promoted file, `omitted` lists the withheld paths, the free-text policy containing a cost figure is dropped;
- re-promotion bumps the version, chains the receipt, and the projection diff names the tagline and price that moved;
- a tampered bundle stops the customer prompt (`503`), and the reader reports `verified: false`;
- demotion is instant (file gone, `GET` 404, call page `503`), leaves a sealed receipt, and repeating it is `409`;
- promotion, revert and demotion receipts form one chain per company;
- another company's key cannot read, promote or demote (`403`), and does not change the state;
- the spend cap stops the session, and a **new session is refused too** — reconnecting cannot mint a fresh budget;
- the contact form allows 5 and then `429`s.

## Known limits

- A restart can lose at most one in-flight turn's cost, because the charge is
  written after the provider answers. The alternative (charge first, refund on
  failure) under-serves a paying caller to protect a few tenths of a cent.
- `visual` (avatar/media refs) is treated as private for now; when the avatar
  module lands, its public subset needs its own whitelist entry and a leak test.
- The dashboard still has no screen for promotion: an owner promotes by calling
  the route. That is the dashboard audit's "absent modules" list, not this slice.
