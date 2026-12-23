# Extraction pipeline — discover → fetch → parse → schema → classify

Status: **working locally, tested**. Implementation:
`dna-foundry/swarm/pipeline.py`; tests: `dna-foundry/swarm/tests/test_pipeline.py`
(13 tests); fixtures: `dna-foundry/swarm/fixtures/pipeline/{restaurant,service,retail}/`.

## Stages

1. **Discover** — fetch the seed page and follow same-origin links (bounded to
   `max_pages`, skipping assets/fragments/mailto/tel).
2. **Fetch** — `Crawl4AIFetcher` is the default (uses Crawl4AI when installed,
   otherwise a zero-dependency local HTTP fetch). `FirecrawlFetcher` is an
   optional adapter selected by the company's provider registry `web` slot.
   Its endpoint and `credential_ref` come from config; a missing endpoint or
   unresolved credential refuses the fetch. No vendor host or key is hardcoded.
3. **Parse** — HTML/text are extracted directly. PDFs/documents try **Docling**
   first, then **PaddleOCR** (scans) and fail closed with `ParserUnavailable`
   if neither can produce text. No page content is synthesized.
4. **Schema extraction** — `RegistryLLMRouter` resolves the per-company `llm`
   slot (aspect `extraction`) through `infra/provider_registry.py`, preferring
   the slot's `flash` tier when declared. Endpoint, model, and credential come
   from the registry; the key is resolved by reference and never printed.
   If the router is unavailable or returns invalid JSON, no fields are
   emitted — there is no "Unknown Business" or heuristic fallback.
   The legacy per-agent `llm_extract.py` uses the same registry route (no
   hardcoded DeepSeek URL, credential name, vault path, or model).
5. **Classify + provenance** — each field carries `classification`
   (`public`/`private`), `sources` + singular `source`, `confidence`,
   `extracted_at`, `last_verified`, `extractor_agent`, `grounded`, `conflict`.
   The public allowlist lives in `PUBLIC_FIELD_PATHS`; anything else, including
   unknown paths, is private by default. Every scalar leaf must literally
   appear in the source text (`value_grounded`), otherwise it is dropped as
   ungrounded and recorded in `ungrounded`. Null stays null; missing stays
   missing.

## Owner confirm queue

`build_confirm_queue` queues **only** fields that are:

- **conflict** — two sources produced different values (all candidates kept,
  never auto-resolved);
- **low_confidence** — non-null confidence below the threshold;
- **high_impact** — explicit list (phone, website, hours, offerings, policies,
  private financials/owner/staff/internal policy).

Routine confident non-conflicting fields are not queued.

## Public projection

`project_public(fields, confirmed_paths=...)` re-checks classification by path,
excludes private paths, conflicts, below-threshold confidence, and high-impact
fields not yet confirmed. Low confidence cannot be overridden by confirmation.
`find_public_leaks` verifies no private path/value appears in the projection.

The TypeScript public bundle compiler (`dna-foundry/compiler/src/public-bundle.ts`,
`directory.ts`) remains the signing/versioning/promotion/demotion path; this
Python pipeline produces the draft card + provenance + classification that
feeds it.
