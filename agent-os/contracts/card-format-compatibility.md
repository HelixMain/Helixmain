# Card Format Compatibility

A card is labelled by its `format` key. In `CARD.md` that key lives in the YAML
frontmatter; the compiled machine view (`card.json`) does **not** carry it. The
canonical spec is the [`card-protocol`](https://github.com/cryptonomicsed-byte/card-protocol)
repo, vendored here as a git submodule at `vendor/card-protocol`.

## The table

| `format` | Emits | Reads | Status |
|---|---|---|---|
| `business-card/0.1` | legacy helixmain builds only | helixmain compiler, upstream `card-protocol`, OMO API | legacy — still parsed, **never emitted** |
| `business-card/0.2` | helixmain `dna-foundry/compiler` (since 2026-12-14) and upstream `card-protocol` | helixmain compiler, upstream `card-protocol`, OMO API, dashboard | **current — accepted standard, production** |
| anything else | — | — | **rejected** |

## Who enforces what

- **helixmain compiler** — `dna-foundry/compiler/src/card-md.ts` emits
  `format: business-card/0.2`; `card-md-parse.ts` accepts `0.1` and `0.2` and
  rejects any other format at parse time.
- **agent-voice** — `src/agent_voice/__main__.py::validate_card_format`
  - format **present and unsupported** → `ValueError`, refuses to load (fail closed)
  - format **absent** (the `card.json` case) → loud `WARNING`, loads anyway
- **upstream `card-protocol`** accepts both `0.1` and `0.2`; `0.2` is its current
  spec. That is no longer a divergence: OMO emits `0.2` as well.

## Why 0.1 (decision A) — superseded 2026-12-14

**Status: historical.** Kept because it explains why the emitter once wrote `0.1`,
and because the decision was right for the state of the code when it was made.

What it said: helixmain emits `0.1` until `0.2` is implemented end-to-end.
Onboarding previously wrote `0.2`, which the (then) helixmain compiler hard-rejected
— two "compilers" that could not read each other's output. Owner decision: onboard
emits `0.1`; the `0.2` Tier Annex stays an upstream draft.

Why it was superseded (owner decision, 2026-12-14):

1. The compiler now **emits** `0.2` and the parser **accepts both**, so `0.2` is the
   shape that actually exists; `0.1` is a shape that only history writes.
2. **No company card has been minted**, so nothing external has to migrate. This was
   the last cheap moment to move.
3. The acting layer, plural channels and plain anchors had already landed, which is
   what `0.2` describes.

The `0.2` Tier Annex stays an upstream draft: OMO emits `0.2`'s card shape, not the
annex.

## The `format`-absent gap

Because the compiler never writes `format` into `card.json`, the production
voice path (which loads `card.json`) cannot be validated by the format string
alone — the check degrades to a logged warning there. To close the gap fully,
the compiler would need to write `format` into `card.json` *without* including
it in `cardHash` (so no existing card's hash changes). Until then, format
validation is authoritative on the `CARD.md` path and advisory on the `json` path.

## Pinned upstream

- repo: `https://github.com/cryptonomicsed-byte/card-protocol`
- commit: `c9f2b0349657514381139cbcbbac65387d3181a6` — *spec: Operations carries response_sla + pipeline_stages*

To move the pin:

```
git -C vendor/card-protocol fetch origin
git -C vendor/card-protocol checkout <sha>
git add vendor/card-protocol
git commit -m "vendor: bump card-protocol to <sha>"
```

Then re-check that this table and agent-voice's `CARD_FORMAT_*` constants still
agree with the new `spec/business-card-spec.md`.

## 0.2 adopted (2026-12-14)

Decision C from the Card-Protocol cross-check (their commit `2f1ca2f`) is
implemented in OMO. `dna-foundry/compiler/src/card-md.ts` now emits
`format: business-card/0.2`, one `**Channels:** a, b` bullet per Operations
section instead of repeated `**Channel:**` lines, and plain machine anchors
(`<!-- machine:channel {...} -->`) with no `@1` suffix. The parser
(`card-md-parse.ts`) accepts both 0.2 and the legacy 0.1, keeps reading both
anchor forms, and still reads singular `Channel` bullets, so old compiled
cards stay readable.

Evidence: `npm test` in `dna-foundry/compiler` — 53 tests, 53 pass, 0 fail,
after regenerating `src/tests/__snapshots__/compile.json`. The anchor-version
tests still prove the parser rejects an unknown `@99` version, and the
`anchor_missing` test now strips plain anchors.

`cardHash` is computed from the machine JSON, not the markdown, so no existing
card hash or acting hash moves. What changes is the emitted text only.

One cross-repo consequence to route through Bino, not fixed here:
`agent-voice`'s `validate_card_format` refuses a CARD.md whose `format` is
neither its own supported value nor absent. If it still knows only 0.1, it
will refuse a freshly compiled 0.2 CARD.md on the CARD.md path (the
`card.json` path only warns). That repo needs the same "accept 0.1 and 0.2"
line before the next provisioning run.
