"""Fail-closed extraction pipeline tests: fixtures per niche, leaks, confirm queue."""
from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

SWARM = Path(__file__).parent.parent
sys.path.insert(0, str(SWARM))

from pipeline import (  # noqa: E402
    DocumentParsers,
    ExtractionPipeline,
    FetchedDocument,
    FetcherUnavailable,
    FirecrawlFetcher,
    Crawl4AIFetcher,
    ParserUnavailable,
    RegistryLLMRouter,
    build_confirm_queue,
    classify_path,
    fetcher_for_tenant,
    find_public_leaks,
    merge_candidates,
    project_public,
    value_grounded,
)

FIX = SWARM / "fixtures" / "pipeline"


class FakeRouter:
    name = "fake-router"
    model = "test-cheap-model"

    def __init__(self, per_url):
        self.per_url = per_url
        self.calls = []

    def extract(self, url, text):
        self.calls.append(url)
        return self.per_url.get(url)


def load_niche(name: str, base: str) -> dict[str, str]:
    d = FIX / name
    out = {base: (d / "index.html").read_text()}
    for fname in ("about", "menu", "services", "products"):
        p = d / f"{fname}.html"
        if p.exists():
            out[base.rstrip("/") + "/" + fname] = p.read_text()
    return out


NICHES = {
    "restaurant": {
        "base": "https://acme-cafe.example/",
        "name": "Acme Cafe",
        "tagline": "Neighbourhood coffee and toast on Elm Street",
        "phone": "555-0101",
        "hours": "Mon-Fri 07:00-15:00",
        "offer_page": "https://acme-cafe.example/menu",
        "offerings": [
            {"name": "Filter coffee", "description": "House roast", "price": "3.50"},
            {"name": "Avocado toast", "description": "Sourdough and chili", "price": "8.00"},
        ],
        "about_page": "https://acme-cafe.example/about",
        "positioning": "family owned since 1998",
        "margin": "42%",
        "owner_email": "owner@acmecafe.example",
    },
    "service": {
        "base": "https://northside-plumbing.example/",
        "name": "Northside Plumbing",
        "tagline": "Same-day repairs by licensed plumbers",
        "phone": "555-0202",
        "hours": "Mon-Sat 08:00-18:00",
        "offer_page": "https://northside-plumbing.example/services",
        "offerings": [
            {"name": "Emergency leak repair"},
            {"name": "Water heater installation"},
            {"name": "Drain cleaning"},
        ],
        "about_page": "https://northside-plumbing.example/about",
        "positioning": "Licensed since 2004",
        "margin": "38%",
        "owner_email": "owner@northsideplumbing.example",
    },
    "retail": {
        "base": "https://bloom-supply.example/",
        "name": "Bloom Supply",
        "tagline": "Plants and home goods for small spaces",
        "phone": "555-0303",
        "hours": "Tue-Sun 10:00-19:00",
        "offer_page": "https://bloom-supply.example/products",
        "offerings": [
            {"name": "Monstera plant", "description": "Easy care indoor plant", "price": "24.00"},
            {"name": "Ceramic pot", "description": "Hand-thrown stoneware", "price": "18.00"},
        ],
        "about_page": "https://bloom-supply.example/about",
        "positioning": "Woman-owned since 2012",
        "margin": "51%",
        "owner_email": "owner@bloomsupply.example",
    },
}


def build_router(case: dict) -> FakeRouter:
    base = case["base"]
    about = case["about_page"]
    offer = case["offer_page"]
    return FakeRouter({
        base: {"fields": {
            "identity.name": {"value": case["name"], "confidence": 0.96},
            "identity.tagline": {"value": case["tagline"], "confidence": 0.91},
            "identity.phone": {"value": case["phone"], "confidence": 0.95},
            "operations.hours": {"value": case["hours"], "confidence": 0.94},
            # Explicit null must stay null; a missing field stays missing.
            "identity.elevator_pitch": {"value": None, "confidence": 1.0},
        }},
        about: {"fields": {
            "strategy.positioning": {"value": case["positioning"], "confidence": 0.90},
            "financials.margins": {"value": case["margin"], "confidence": 0.90},
            "owner.email": {"value": case["owner_email"], "confidence": 0.90},
        }},
        offer: {"fields": {
            "offerings": {"value": case["offerings"], "confidence": 0.92},
        }},
    })


@pytest.mark.parametrize("niche", sorted(NICHES))
def test_extraction_fixtures_per_niche(niche):
    case = NICHES[niche]
    fixtures = load_niche(niche, case["base"])
    router = build_router(case)
    pipeline = ExtractionPipeline(router=router, fetcher=Crawl4AIFetcher(), now="2026-12-23T00:00:00+00:00")
    result = pipeline.run(case["base"], fixtures=fixtures, org_id=f"org_{niche}")

    assert [s["stage"] for s in result["stages"]] == ["discover", "fetch", "parse", "schema-extract", "classify"]
    assert all(s["ok"] for s in result["stages"]), result["stages"]
    assert result["errors"] == []
    assert result["source_url"] == case["base"]

    fields = result["fields"]
    # Required provenance/metadata for every field.
    for path, rec in fields.items():
        assert rec["classification"] == classify_path(path)
        assert rec["sources"] and rec["source"] in rec["sources"]
        assert 0.0 <= rec["confidence"] <= 1.0
        assert rec["last_verified"] == "2026-12-23T00:00:00+00:00"
        prov = result["card"]["field_provenance"][path]
        for k in ("sources", "source", "confidence", "extracted_at", "last_verified",
                  "extractor_agent", "classification", "grounded", "conflict"):
            assert k in prov, (path, k)

    # Public facts exist; null stays null; missing stays missing.
    assert result["card"]["identity"]["name"] == case["name"]
    assert "elevator_pitch" in result["card"]["identity"]
    assert result["card"]["identity"]["elevator_pitch"] is None
    assert "location" not in result["card"]["identity"]
    assert "location" not in result["card"]["field_provenance"]
    assert result["public_view"]["identity"]["elevator_pitch"] is None
    assert "location" not in result["public_view"]["identity"]

    # Owner confirm queue: high-impact fields are queued; ordinary confident
    # fields are not; private fields never reach public.
    queue = {item["path"]: item["reasons"] for item in result["owner_confirm_queue"]}
    assert "high_impact" in queue["operations.hours"]
    assert "high_impact" in queue["offerings"]
    assert "high_impact" in queue["identity.phone"]
    assert "high_impact" in queue["financials.margins"]
    assert "identity.name" not in queue
    assert "strategy.positioning" not in queue  # private, confident, not high-impact
    assert "operations.hours" not in result["public_view"]
    assert "offerings" not in result["public_view"]
    assert result["public_view"]["identity"]["name"] == case["name"]

    # After owner confirmation high-impact public fields appear; private ones never do.
    confirmed = project_public(fields, confirmed_paths=("operations.hours", "offerings", "identity.phone"))
    assert confirmed["operations"]["hours"] == case["hours"]
    assert confirmed["offerings"] == case["offerings"]
    assert confirmed["identity"]["phone"] == case["phone"]
    assert "financials" not in confirmed and "owner" not in confirmed and "strategy" not in confirmed
    blob = json.dumps(result["public_view"], ensure_ascii=False)
    for secret in (case["positioning"], case["margin"], case["owner_email"]):
        assert secret not in blob
    assert find_public_leaks(result["public_view"], fields) == []


def test_public_projection_refuses_private_even_if_flag_is_mutated():
    fields = {
        "financials.margins": {
            "path": "financials.margins", "value": "42%", "classification": "public",
            "confidence": 0.99, "sources": ["https://x.test/"], "source": "https://x.test/",
            "extracted_at": "t", "last_verified": "t", "grounded": True, "conflict": False,
            "candidates": [],
        },
        "owner.email": {
            "path": "owner.email", "value": "owner@x.test", "classification": "public",
            "confidence": 0.99, "sources": ["https://x.test/"], "source": "https://x.test/",
            "extracted_at": "t", "last_verified": "t", "grounded": True, "conflict": False,
            "candidates": [],
        },
        "identity.name": {
            "path": "identity.name", "value": "Acme", "classification": "public",
            "confidence": 0.99, "sources": ["https://x.test/"], "source": "https://x.test/",
            "extracted_at": "t", "last_verified": "t", "grounded": True, "conflict": False,
            "candidates": [],
        },
    }
    view = project_public(fields)
    assert view == {"identity": {"name": "Acme"}}
    assert json.dumps(view) == '{"identity": {"name": "Acme"}}'


def test_low_confidence_excluded_and_queued_only_for_reasons():
    raw = [
        ("https://x.test/", "Acme Cafe open Mon-Fri 07:00-15:00", {"fields": {
            "identity.name": {"value": "Acme Cafe", "confidence": 0.95},
            "identity.tagline": {"value": "open Mon-Fri", "confidence": 0.4},  # low confidence
        }}),
    ]
    fields, ungrounded = merge_candidates(raw, now="t")
    assert ungrounded == []
    queue = {q["path"]: q["reasons"] for q in build_confirm_queue(fields)}
    assert "identity.name" not in queue
    assert "low_confidence" in queue["identity.tagline"]
    view = project_public(fields)
    assert view == {"identity": {"name": "Acme Cafe"}}
    # Confirming does not bypass the confidence floor.
    assert "tagline" not in project_public(fields, confirmed_paths=("identity.tagline",))["identity"]


def test_conflict_between_sources_queued_and_excluded():
    raw = [
        ("https://a.test/", "Acme Cafe hours Mon-Fri 07:00-15:00", {"fields": {
            "operations.hours": {"value": "Mon-Fri 07:00-15:00", "confidence": 0.9},
        }}),
        ("https://b.test/", "Acme Cafe hours Mon-Sat 08:00-16:00", {"fields": {
            "operations.hours": {"value": "Mon-Sat 08:00-16:00", "confidence": 0.95},
        }}),
    ]
    fields, _ = merge_candidates(raw, now="t")
    rec = fields["operations.hours"]
    assert rec["conflict"] is True
    assert len(rec["candidates"]) == 2
    queue = {q["path"]: q for q in build_confirm_queue(fields)}
    assert "conflict" in queue["operations.hours"]["reasons"]
    assert len(queue["operations.hours"]["candidates"]) == 2
    # Conflict is never auto-published, even with confirmation.
    assert "operations" not in project_public(fields, confirmed_paths=("operations.hours",))


def test_ungrounded_llm_claims_are_dropped_and_no_fallback_dna_is_fabricated():
    class HallucinatingRouter:
        name = "hallucinating-router"
        model = "fake"
        def extract(self, url, text):
            return {"fields": {
                "identity.name": {"value": "Ghost Business LLC", "confidence": 0.99},
                "financials.margins": {"value": "99%", "confidence": 0.99},
            }}

    fixtures = {"https://nope.example/": "<html><body><h1>Acme Cafe</h1><p>Mon-Fri 07:00-15:00</p></body></html>"}
    result = ExtractionPipeline(router=HallucinatingRouter(), now="t").run("https://nope.example/", fixtures=fixtures)
    assert result["fields"] == {}
    assert result["public_view"] == {}
    assert len(result["ungrounded"]) == 2
    assert "Unknown Business" not in json.dumps(result["card"])
    assert "Ghost Business" not in json.dumps(result["card"])
    assert "identity" not in result["card"]
    assert result["card"]["field_provenance"] == {}


def test_unavailable_router_fails_closed_without_heuristic_fallback():
    class DeadRouter:
        name = "dead"
        model = None
        def extract(self, url, text):
            return None

    fixtures = {"https://x.test/": "<html><body><h1>Acme Cafe</h1></body></html>"}
    result = ExtractionPipeline(router=DeadRouter(), now="t").run("https://x.test/", fixtures=fixtures)
    assert result["fields"] == {}
    assert result["card"]["field_provenance"] == {}
    stage = next(s for s in result["stages"] if s["stage"] == "schema-extract")
    assert stage["ok"] is False
    assert result["public_view"] == {}


def test_document_parser_uses_docling_then_paddleocr_and_fails_closed():
    class BrokenDocling:
        name = "docling"
        def parse(self, doc):
            raise ParserUnavailable("docling unavailable")

    class FakePaddle:
        name = "paddleocr"
        def parse(self, doc):
            return "Scanned menu: Filter coffee 3.50"

    doc = FetchedDocument("https://x.test/scan.pdf", "binary", "application/pdf", "fixture")
    parsed = DocumentParsers(docling=BrokenDocling(), paddleocr=FakePaddle()).parse(doc)
    assert parsed.parser == "paddleocr"
    assert "Filter coffee" in parsed.text

    class BrokenPaddle:
        name = "paddleocr"
        def parse(self, doc):
            raise ParserUnavailable("paddle missing")

    with pytest.raises(ParserUnavailable):
        DocumentParsers(docling=BrokenDocling(), paddleocr=BrokenPaddle()).parse(doc)


def test_firecrawl_fetcher_requires_configured_endpoint_and_credential():
    caller = FirecrawlFetcher(base_url="", api_key="")
    old = {k: os.environ.pop(k, None) for k in ("HELIX_FIRECRAWL_BASE_URL", "FIRECRAWL_API_KEY")}
    try:
        with pytest.raises(FetcherUnavailable):
            caller.fetch("https://example.test/")
    finally:
        for k, v in old.items():
            if v is not None:
                os.environ[k] = v
    # Fixture transport remains available without a key (offline tests).
    doc = FirecrawlFetcher(base_url="https://firecrawl.example", api_key="test-value").fetch(
        "https://example.test/", {"https://example.test/": "<h1>X</h1>"}
    )
    assert doc.source == "firecrawl" and doc.text == "<h1>X</h1>"


def test_web_fetch_adapter_and_llm_route_swap_by_registry_only():
    tmp = tempfile.TemporaryDirectory()
    saved = os.environ.copy()
    try:
        os.environ["HELIX_COMPANIES"] = tmp.name
        os.environ["HELIX_PROVIDER_REGISTRY"] = ""
        os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
        os.environ["EXTRACTION_TEST_KEY"] = "test-blue-key"
        os.environ["FIRECRAWL_TEST_KEY"] = "test-green-key"

        # Default: no tenant web/llm override -> Crawl4AI; llm unavailable
        # without an explicit key, but never falls back to a hardcoded host.
        assert isinstance(fetcher_for_tenant("defaultco"), Crawl4AIFetcher)

        tenant_dir = Path(tmp.name) / "acme"
        tenant_dir.mkdir()
        (tenant_dir / "providers.json").write_text(json.dumps({
            "schema": "helix.provider-registry/1",
            "tenant": "acme",
            "providers": {
                "llm": {
                    "adapter": "openai-compat",
                    "base_url": "https://llm.blue.example/v1",
                    "model": "pro-default",
                    "tiers": {"flash": "blue-cheap-flash", "pro": "blue-pro"},
                    "credential_ref": "env:EXTRACTION_TEST_KEY",
                },
                "web": {
                    "adapter": "firecrawl",
                    "base_url": "https://firecrawl.green.example",
                    "credential_ref": "env:FIRECRAWL_TEST_KEY",
                },
            },
        }))
        fetcher = fetcher_for_tenant("acme")
        assert isinstance(fetcher, FirecrawlFetcher)
        assert fetcher.name == "firecrawl"
        assert fetcher.base_url == "https://firecrawl.green.example"

        router = RegistryLLMRouter(tenant="acme")
        assert router.available is True
        assert router.base_url == "https://llm.blue.example/v1"
        assert router.model == "blue-cheap-flash"
        assert router._api_key == "test-blue-key"
    finally:
        os.environ.clear()
        os.environ.update(saved)
        tmp.cleanup()


def test_value_grounding_and_classification_defaults():
    assert value_grounded("Acme Cafe", "Welcome to Acme Cafe!")
    assert not value_grounded("Ghost Business", "Welcome to Acme Cafe!")
    assert value_grounded({"name": "Filter coffee", "price": "3.50"}, "Filter coffee 3.50")
    assert not value_grounded({"name": "Filter coffee", "price": "9.99"}, "Filter coffee 3.50")
    assert classify_path("identity.name") == "public"
    assert classify_path("financials.margins") == "private"
    assert classify_path("some.unknown.path") == "private"


def test_llm_extract_routes_by_registry_and_has_no_hardcoded_vendor(tmp_path, monkeypatch):
    import llm_extract

    monkeypatch.setenv("HELIX_COMPANIES", str(tmp_path))
    monkeypatch.setenv("HELIX_PROVIDER_REGISTRY", "")
    monkeypatch.delenv("HELIX_PROVIDER_REGISTRY_DEFAULTS", raising=False)
    monkeypatch.delenv("HELIX_MODEL_GATEWAY_URL", raising=False)
    monkeypatch.delenv("HELIX_MODEL_GATEWAY_KEY", raising=False)
    monkeypatch.delenv("HELIX_WRITER_MODEL", raising=False)
    monkeypatch.setenv("LLM_ROUTE_KEY", "route-test-key")
    tdir = tmp_path / "acme"
    tdir.mkdir()
    (tdir / "providers.json").write_text(json.dumps({
        "schema": "helix.provider-registry/1",
        "tenant": "acme",
        "providers": {
            "llm": {
                "adapter": "openai-compat",
                "base_url": "https://llm.route.example/v1",
                "model": "route-default",
                "tiers": {"flash": "route-flash", "pro": "route-pro"},
                "credential_ref": "env:LLM_ROUTE_KEY",
            },
        },
    }))
    monkeypatch.setenv("HELIX_TENANT", "acme")
    assert llm_extract._gateway() == (
        "https://llm.route.example/v1", "route-flash", "route-test-key")
    assert llm_extract.llm_configured() is True
    src = (SWARM / "llm_extract.py").read_text()
    for bad in ("api.deepseek.com", "/opt/hatch", "deepseek-v4-flash", "custom.deepseek"):
        assert bad not in src
