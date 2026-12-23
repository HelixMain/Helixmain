#!/usr/bin/env python3
"""Fail-closed extraction pipeline for Business DNA cards.

Stages:
  discover -> fetch (Crawl4AI default / Firecrawl adapter)
           -> parse (Docling / PaddleOCR for documents & scans)
           -> schema extraction (registry-routed cheap LLM)
           -> per-field classification, provenance, confidence, source,
              last-verified timestamp, owner-confirm queue, public projection.

Rules that are tests, not intentions:
  - fail closed: an unavailable fetcher/parser/LLM yields no field, never a
    fabricated fallback value ("Unknown Business" is not generated here);
  - null stays null and missing stays missing;
  - every extracted leaf is grounded in the fetched page text; an ungrounded
    model claim is dropped;
  - classification defaults to private; only an explicit public allowlist can
    reach the public projection, and low-confidence/conflicting/unconfirmed
    high-impact fields stay out;
  - provider endpoints, models and credential references come from the
    per-company provider registry. Credentials are resolved by reference and
    never printed or stored in a card.
"""
from __future__ import annotations

import asyncio
import dataclasses
import datetime as _dt
import html as _html
import importlib
import json
import os
import re
import sys
import urllib.request
import uuid
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import urljoin, urlparse

SWARM = Path(__file__).resolve().parent
REPO_ROOT = SWARM.parent.parent
INFRA = REPO_ROOT / "infra"
if str(INFRA) not in sys.path:
    sys.path.insert(0, str(INFRA))

EXTRACTOR_AGENT = "extractor:schema-llm"
MIN_PUBLIC_CONFIDENCE = 0.70
LOW_CONFIDENCE = 0.70

# Closed schema of fields the extractor may return -> classification.
# Anything not listed is refused (default-deny), never guessed into public.
PUBLIC_FIELD_PATHS = frozenset({
    "identity.name",
    "identity.tagline",
    "identity.elevator_pitch",
    "identity.phone",
    "identity.website",
    "identity.location",
    "operations.hours",
    "offerings",
    "policies",
    "voice.tone",
    "voice.personality",
})
PRIVATE_FIELD_PATHS = frozenset({
    "strategy.positioning",
    "customers.personas",
    "competitors",
    "insights",
    "visual",
    "financials.margins",
    "owner.email",
    "staff.names",
    "internal_policy",
})
KNOWN_FIELD_PATHS = PUBLIC_FIELD_PATHS | PRIVATE_FIELD_PATHS

# Fields where a human owner should confirm before publication even when the
# model is confident. These are the only always-queued fields; ordinary
# high-confidence non-conflicting fields are not queued.
HIGH_IMPACT_PATHS = frozenset({
    "identity.phone",
    "identity.website",
    "operations.hours",
    "offerings",
    "policies",
    "financials.margins",
    "owner.email",
    "staff.names",
    "internal_policy",
})

PRIVATE_KEYWORDS = (
    "strategy", "customers", "competitors", "insights", "visual", "financials",
    "margin", "margins", "owner", "staff", "internal", "private", "secret",
    "credential_ref", "credentials", "secrets", "costs", "supplier", "suppliers",
)


def utcnow() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat()


def classify_path(path: str) -> str:
    """Public only when explicitly allowlisted; every other path is private."""
    if path in PUBLIC_FIELD_PATHS:
        return "public"
    return "private"


def _set_path(target: dict, path: str, value: Any) -> None:
    parts = path.split(".")
    node = target
    for part in parts[:-1]:
        if not isinstance(node.get(part), dict):
            node[part] = {}
        node = node[part]
    node[parts[-1]] = value


def _normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", _html.unescape(text or "")).strip().lower()


def value_grounded(value: Any, source_text: str) -> bool:
    """Every scalar leaf must literally appear in the source text.

    This is deliberately conservative: an LLM cannot invent a fact even when
    it is confident. Short numeric strings are still checked; punctuation is
    normalized only at the whitespace/HTML-entity level.
    """
    haystack = _normalize_text(source_text)
    if haystack == "":
        return False

    def leaf_ok(leaf: Any) -> bool:
        if leaf is None:
            return True
        if isinstance(leaf, bool):
            return True
        if isinstance(leaf, (int, float)):
            needle = str(leaf).lower()
        elif isinstance(leaf, str):
            needle = _normalize_text(leaf)
        else:
            needle = _normalize_text(json.dumps(leaf, ensure_ascii=False))
        return needle != "" and needle in haystack

    def walk(v: Any) -> bool:
        if isinstance(v, dict):
            return all(walk(x) for x in v.values())
        if isinstance(v, (list, tuple)):
            return all(walk(x) for x in v)
        return leaf_ok(v)

    return walk(value)


# ---------------------------------------------------------------------------
# Fetchers
# ---------------------------------------------------------------------------

@dataclasses.dataclass
class FetchedDocument:
    url: str
    text: str
    content_type: str = "text/html"
    source: str = "crawl4ai"
    fetched_at: str = dataclasses.field(default_factory=utcnow)


class FetcherUnavailable(RuntimeError):
    pass


class Crawl4AIFetcher:
    """Default local fetcher. Uses Crawl4AI when installed, else stdlib HTTP."""
    name = "crawl4ai"

    def fetch(self, url: str, fixtures: dict[str, str] | None = None) -> FetchedDocument:
        if fixtures is not None and url in fixtures:
            return FetchedDocument(url, fixtures[url], "text/html", self.name)
        try:
            from crawl4ai import AsyncWebCrawler  # type: ignore

            async def _go() -> str:
                async with AsyncWebCrawler() as crawler:
                    res = await crawler.arun(url=url)
                return (
                    getattr(res, "html", None)
                    or getattr(res, "markdown", None)
                    or getattr(res, "cleaned_html", None)
                    or ""
                )

            body = asyncio.run(_go())
            if body:
                return FetchedDocument(url, str(body), "text/html", self.name)
        except Exception:
            # Local stdlib fetch is the zero-dependency fallback. It never
            # calls a paid vendor API and fails closed when HTTP fails.
            pass
        try:
            req = urllib.request.Request(
                url, headers={"User-Agent": "HelixMain-Extractor/1.0"}
            )
            with urllib.request.urlopen(req, timeout=15) as resp:
                charset = resp.headers.get_content_charset() or "utf-8"
                raw = resp.read()
                ctype = resp.headers.get_content_type() or "text/html"
            return FetchedDocument(
                url, raw.decode(charset, errors="replace"), ctype, self.name
            )
        except Exception as exc:
            raise FetcherUnavailable(f"crawl4ai/local fetch failed for {url}: {exc}") from exc


class FirecrawlFetcher:
    """Optional hosted adapter. Endpoint and credential ref come from config."""
    name = "firecrawl"

    def __init__(self, base_url: str | None = None, api_key: str | None = None):
        self.base_url = (base_url or os.environ.get("HELIX_FIRECRAWL_BASE_URL") or "").rstrip("/")
        self._api_key = api_key or _resolve_env_ref("env:FIRECRAWL_API_KEY")

    def fetch(self, url: str, fixtures: dict[str, str] | None = None) -> FetchedDocument:
        if fixtures is not None and url in fixtures:
            return FetchedDocument(url, fixtures[url], "text/html", self.name)
        if not self.base_url:
            raise FetcherUnavailable("firecrawl adapter base_url is not configured")
        if not self._api_key:
            raise FetcherUnavailable("firecrawl adapter credential_ref did not resolve")
        payload = json.dumps({"url": url, "formats": ["html", "markdown"]}).encode()
        req = urllib.request.Request(
            self.base_url + "/v2/scrape",
            data=payload,
            headers={
                "Authorization": f"Bearer {self._api_key}",
                "Content-Type": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                body = json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            raise FetcherUnavailable(f"firecrawl fetch failed for {url}: {type(exc).__name__}") from exc
        data = body.get("data") if isinstance(body, dict) else None
        text = ""
        if isinstance(data, dict):
            text = data.get("html") or data.get("markdown") or ""
        if not text:
            raise FetcherUnavailable(f"firecrawl returned no content for {url}")
        return FetchedDocument(url, str(text), "text/html", self.name)


def _resolve_env_ref(ref: str | None) -> str:
    if not ref:
        return ""
    if ref.startswith("env:"):
        return os.environ.get(ref[4:], "") or ""
    try:
        import provider_registry as pr  # type: ignore
        return pr.resolve_key(ref)
    except Exception:
        return ""


def fetcher_for_tenant(tenant: str | None = None) -> Any:
    """Pick the web.fetch adapter from the company registry.

    Default is Crawl4AI (local). A tenant/account/aspect slot may select the
    Firecrawl adapter and its own base_url + credential_ref; no vendor host or
    key is hardcoded here.
    """
    try:
        import provider_registry as pr  # type: ignore
        try:
            slot = pr.resolve_role("web", tenant=tenant)
        except Exception:
            slot = {}
        adapter = (slot.get("adapter") or "crawl4ai").lower()
        if adapter == "firecrawl":
            key = pr.resolve_key(slot.get("credential_ref")) if slot.get("credential_ref") else ""
            return FirecrawlFetcher(base_url=slot.get("base_url"), api_key=key)
        return Crawl4AIFetcher()
    except Exception:
        return Crawl4AIFetcher()


# ---------------------------------------------------------------------------
# Parsers
# ---------------------------------------------------------------------------

@dataclasses.dataclass
class ParsedDocument:
    url: str
    text: str
    parser: str
    ok: bool = True


class ParserUnavailable(RuntimeError):
    pass


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() in ("script", "style", "noscript", "svg"):
            self._skip += 1
        elif tag.lower() in ("p", "div", "br", "li", "h1", "h2", "h3", "h4", "tr", "section"):
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() in ("script", "style", "noscript", "svg") and self._skip:
            self._skip -= 1
        elif tag.lower() in ("p", "div", "li", "h1", "h2", "h3", "h4", "tr", "section"):
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skip:
            self.parts.append(data)


def html_to_text(body: str) -> str:
    parser = _TextExtractor()
    parser.feed(body or "")
    lines = [re.sub(r"[ \t]+", " ", line).strip() for line in "".join(parser.parts).splitlines()]
    return "\n".join(line for line in lines if line)


class DoclingParser:
    name = "docling"

    def parse(self, doc: FetchedDocument) -> str:
        try:
            from docling.document_converter import DocumentConverter  # type: ignore
        except Exception as exc:
            raise ParserUnavailable("docling is not installed") from exc
        converter = DocumentConverter()
        result = converter.convert(doc.url)
        text = getattr(getattr(result, "document", None), "export_to_markdown", lambda: "")()
        return str(text or "")


class PaddleOCRParser:
    name = "paddleocr"

    def parse(self, doc: FetchedDocument) -> str:
        try:
            from paddleocr import PaddleOCR  # type: ignore
        except Exception as exc:
            raise ParserUnavailable("paddleocr is not installed") from exc
        ocr = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
        result = ocr.ocr(doc.url, cls=True)
        lines: list[str] = []
        for page in result or []:
            for item in page or []:
                if isinstance(item, (list, tuple)) and len(item) > 1 and isinstance(item[1], (list, tuple)) and item[1]:
                    lines.append(str(item[1][0]))
        return "\n".join(lines)


class DocumentParsers:
    def __init__(self, docling: Any = None, paddleocr: Any = None):
        self.docling = docling or DoclingParser()
        self.paddleocr = paddleocr or PaddleOCRParser()

    def parse(self, doc: FetchedDocument) -> ParsedDocument:
        ctype = (doc.content_type or "").lower()
        if "html" in ctype or doc.text.lstrip().startswith(("<!doctype", "<html", "<div", "<p")):
            return ParsedDocument(doc.url, html_to_text(doc.text), "html-text")
        if ctype.startswith("text/") or "markdown" in ctype or "json" in ctype:
            return ParsedDocument(doc.url, doc.text.strip(), "plain-text")
        errors: list[str] = []
        # Documents: Docling first. Scans/images: PaddleOCR fallback. Fail
        # closed if neither can produce text; never synthesize page content.
        for adapter in (self.docling, self.paddleocr):
            try:
                text = adapter.parse(doc)
                if text and text.strip():
                    return ParsedDocument(doc.url, text.strip(), getattr(adapter, "name", type(adapter).__name__))
                errors.append(f"{getattr(adapter, 'name', type(adapter).__name__)} returned empty text")
            except Exception as exc:
                errors.append(f"{getattr(adapter, 'name', type(adapter).__name__)}: {exc}")
        raise ParserUnavailable("; ".join(errors) or "no parser available")


# ---------------------------------------------------------------------------
# Registry-routed cheap LLM schema extraction
# ---------------------------------------------------------------------------

_SYSTEM = """You extract structured business-card facts from the supplied page text.
Return JSON only, exactly: {"fields": {"<path>": {"value": ..., "confidence": 0.0-1.0}}}.
Use ONLY facts literally present in the page text. For unknown fields omit them;
if the page explicitly says a value is null, return null. Never invent facts,
never infer margins or private notes, never return strings that are not in the text.
Allowed paths: """ + ", ".join(sorted(KNOWN_FIELD_PATHS)) + "."


class RegistryLLMRouter:
    """OpenAI-compatible router using the per-company provider registry.

    Cheap tier (`flash`) is preferred when the resolved slot declares tiers; the
    model id, base_url and credential_ref all come from the registry file. No
    endpoint/model literal lives in this module.
    """
    name = "registry-llm"

    def __init__(self, tenant: str | None = None):
        self.tenant = tenant
        self.base_url = ""
        self.model = ""
        self._api_key = ""
        self.available = False
        try:
            import provider_registry as pr  # type: ignore
            slot = pr.resolve_role("llm", tenant=tenant, aspect="extraction")
            tiers = slot.get("tiers") or {}
            self.model = str(tiers.get("flash") or slot.get("model") or "")
            self.base_url = str(slot.get("base_url") or "").rstrip("/")
            ref = slot.get("credential_ref")
            self._api_key = pr.resolve_key(ref) if ref else ""
            self.available = bool(self.model and self.base_url and self._api_key)
        except Exception:
            self.available = False

    def extract(self, url: str, text: str) -> dict[str, Any] | None:
        if not self.available:
            return None
        body = {
            "model": self.model,
            "messages": [
                {"role": "system", "content": _SYSTEM},
                {"role": "user", "content": f"URL: {url}\n\nPage text:\n{text[:6000]}"},
            ],
            "response_format": {"type": "json_object"},
            "temperature": 0,
        }
        try:
            req = urllib.request.Request(
                self.base_url + "/chat/completions",
                data=json.dumps(body).encode(),
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self._api_key}",
                },
            )
            with urllib.request.urlopen(req, timeout=45) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            content = raw["choices"][0]["message"]["content"]
            parsed = json.loads(content) if isinstance(content, str) else content
            return parsed if isinstance(parsed, dict) else None
        except Exception:
            return None


# ---------------------------------------------------------------------------
# Merge, classify, confirm queue, projection
# ---------------------------------------------------------------------------

def _same_value(a: Any, b: Any) -> bool:
    return json.dumps(a, sort_keys=True, ensure_ascii=False) == json.dumps(b, sort_keys=True, ensure_ascii=False)


def _candidate(path: str, spec: Any, url: str, now: str) -> dict[str, Any] | None:
    if not isinstance(spec, dict) or "value" not in spec:
        return None
    conf = spec.get("confidence")
    if isinstance(conf, bool) or not isinstance(conf, (int, float)):
        return None
    conf = float(conf)
    if not 0.0 <= conf <= 1.0:
        return None
    return {
        "value": spec["value"],
        "confidence": conf,
        "source": url,
        "sources": [url],
        "extracted_at": now,
        "last_verified": now,
    }


def merge_candidates(
    per_page: Iterable[tuple[str, dict[str, Any]]],
    *,
    now: str | None = None,
    grounded_check: bool = True,
) -> tuple[dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Merge per-page schema output into field records.

    Returns (fields, ungrounded). Conflicts keep every candidate and are
    flagged; they are never silently resolved into a public fact.
    """
    now = now or utcnow()
    fields: dict[str, dict[str, Any]] = {}
    ungrounded: list[dict[str, Any]] = []
    for url, text, raw in per_page:  # type: ignore[misc]
        if not isinstance(raw, dict):
            continue
        payload = raw.get("fields")
        if not isinstance(payload, dict):
            continue
        for path, spec in payload.items():
            if path not in KNOWN_FIELD_PATHS:
                # Unknown/private-by-default path: refuse rather than leak.
                continue
            cand = _candidate(path, spec, url, now)
            if cand is None:
                continue
            value = cand["value"]
            if grounded_check and value is not None and not value_grounded(value, text):
                ungrounded.append({
                    "path": path,
                    "value": value,
                    "source": url,
                    "reason": "value not grounded in source text",
                })
                continue
            rec = fields.get(path)
            if rec is None:
                fields[path] = {
                    "path": path,
                    "value": value,
                    "classification": classify_path(path),
                    "confidence": cand["confidence"],
                    "sources": sorted(set(cand["sources"])),
                    "source": cand["source"],
                    "extracted_at": now,
                    "last_verified": now,
                    "grounded": True,
                    "conflict": False,
                    "candidates": [cand],
                }
                continue
            rec["candidates"].append(cand)
            rec["sources"] = sorted(set(rec["sources"]) | set(cand["sources"]))
            if _same_value(rec["value"], value):
                rec["confidence"] = max(rec["confidence"], cand["confidence"])
            else:
                # Different facts from different sources: conflict, queue for
                # owner confirmation, exclude from public until resolved.
                rec["conflict"] = True
                rec["conflict_values"] = [
                    {"value": c["value"], "confidence": c["confidence"], "source": c["source"]}
                    for c in rec["candidates"]
                ]
    # sort candidates deterministically
    for rec in fields.values():
        rec["candidates"] = sorted(
            rec["candidates"], key=lambda c: (-c["confidence"], c["source"], json.dumps(c["value"], sort_keys=True))
        )
    return fields, ungrounded


def build_confirm_queue(
    fields: dict[str, dict[str, Any]], *, low_confidence: float = LOW_CONFIDENCE
) -> list[dict[str, Any]]:
    """Queue only conflicts, low-confidence, or high-impact fields."""
    queue: list[dict[str, Any]] = []
    for path in sorted(fields):
        rec = fields[path]
        reasons: list[str] = []
        if rec.get("conflict"):
            reasons.append("conflict")
        if rec.get("value") is not None and float(rec.get("confidence", 0.0)) < low_confidence:
            reasons.append("low_confidence")
        if path in HIGH_IMPACT_PATHS:
            reasons.append("high_impact")
        if not reasons:
            continue
        item = {
            "path": path,
            "field": path,
            "reasons": reasons,
            "classification": rec["classification"],
            "confidence": rec["confidence"],
            "value": rec["value"],
            "source": rec["source"],
        }
        if rec.get("conflict"):
            item["candidates"] = rec.get("conflict_values", [])
        queue.append(item)
    return queue


def project_public(
    fields: dict[str, dict[str, Any]],
    *,
    confirmed_paths: Iterable[str] = (),
    min_confidence: float = MIN_PUBLIC_CONFIDENCE,
) -> dict[str, Any]:
    """Compile the public projection from classified, grounded candidates.

    Re-checks classification by path (never trusts a caller-supplied flag) and
    excludes private paths, low-confidence values, conflicts, and unconfirmed
    high-impact fields. Null values stay null; missing paths stay missing.
    """
    confirmed = set(confirmed_paths)
    queue_paths = {item["path"] for item in build_confirm_queue(fields, low_confidence=min_confidence)}
    view: dict[str, Any] = {}
    for path in sorted(fields):
        rec = fields[path]
        if classify_path(path) != "public":
            continue
        if rec.get("classification") != "public":
            continue
        if rec.get("conflict"):
            continue
        if float(rec.get("confidence", 0.0)) < min_confidence:
            continue
        if path in queue_paths and path not in confirmed:
            continue
        _set_path(view, path, rec.get("value"))
    return view


def find_public_leaks(
    public_view: dict[str, Any], fields: dict[str, dict[str, Any]]
) -> list[str]:
    """Diagnostic guard: private path names/values must not appear in public."""
    blob = json.dumps(public_view, sort_keys=True, ensure_ascii=False)
    leaks: list[str] = []
    for path, rec in fields.items():
        if classify_path(path) == "public":
            continue
        if path in blob:
            leaks.append(path)
            continue
        val = rec.get("value")
        for leaf in (val if isinstance(val, list) else [val]):
            if isinstance(leaf, str) and len(leaf.strip()) >= 4 and leaf in blob:
                leaks.append(path)
                break
            elif isinstance(leaf, (int, float)) and str(leaf) in blob:
                leaks.append(path)
                break
    return sorted(set(leaks))


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------

def discover_targets(start_url: str, fetcher: Any, fixtures: dict[str, str] | None = None,
                     max_pages: int = 10) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    try:
        home = fetcher.fetch(start_url, fixtures)
    except Exception as exc:
        return [], [f"discover: {exc}"]
    origin = urlparse(start_url).netloc
    seen = {start_url}
    ordered = [start_url]
    for href in re.findall(r'href\s*=\s*["\']([^"\']+)["\']', home.text or "", re.I):
        if href.startswith(("#", "mailto:", "tel:", "javascript:")):
            continue
        candidate = urljoin(start_url, href).split("#")[0]
        if urlparse(candidate).netloc != origin:
            continue
        if re.search(r"\.(css|js|png|jpe?g|svg|webp|gif|ico|pdf|zip)(\?|$)", candidate, re.I):
            continue
        if candidate not in seen and len(ordered) < max_pages:
            seen.add(candidate)
            ordered.append(candidate)
    return ordered, errors


class ExtractionPipeline:
    def __init__(
        self,
        *,
        tenant: str | None = None,
        router: Any = None,
        fetcher: Any = None,
        parsers: DocumentParsers | None = None,
        now: str | None = None,
        min_public_confidence: float = MIN_PUBLIC_CONFIDENCE,
        confirmed_paths: Iterable[str] = (),
    ):
        self.tenant = tenant
        self.router = router if router is not None else RegistryLLMRouter(tenant=tenant)
        self.fetcher = fetcher if fetcher is not None else fetcher_for_tenant(tenant=tenant)
        self.parsers = parsers or DocumentParsers()
        self.now = now
        self.min_public_confidence = min_public_confidence
        self.confirmed_paths = tuple(confirmed_paths)

    def _empty_result(self, url: str, org_id: str, now: str, stages: list[dict], errors: list[str]) -> dict[str, Any]:
        card = {
            "id": f"dna_{uuid.uuid4().hex[:8]}",
            "organization_id": org_id,
            "version": 1,
            "status": "draft",
            "created_at": now,
            "field_provenance": {},
        }
        return {
            "card": card,
            "fields": {},
            "ungrounded": [],
            "owner_confirm_queue": [],
            "public_view": {},
            "stages": stages,
            "errors": errors,
            "source_url": url,
        }

    def run(self, url: str, *, fixtures: dict[str, str] | None = None,
            org_id: str = "org_demo0001") -> dict[str, Any]:
        now = self.now or utcnow()
        stages: list[dict[str, Any]] = []
        errors: list[str] = []

        targets, derr = discover_targets(url, self.fetcher, fixtures)
        errors.extend(derr)
        stages.append({"stage": "discover", "ok": bool(targets), "urls": targets,
                       "error": derr[0] if derr else None})
        if not targets:
            return self._empty_result(url, org_id, now, stages, errors)

        fetched: list[FetchedDocument] = []
        fetch_errors: list[str] = []
        for target in targets:
            try:
                fetched.append(self.fetcher.fetch(target, fixtures))
            except Exception as exc:
                fetch_errors.append(f"{target}: {exc}")
        errors.extend(fetch_errors)
        stages.append({"stage": "fetch", "ok": bool(fetched),
                       "adapter": getattr(self.fetcher, "name", type(self.fetcher).__name__),
                       "count": len(fetched), "errors": fetch_errors})
        if not fetched:
            return self._empty_result(url, org_id, now, stages, errors)

        parsed: list[ParsedDocument] = []
        parse_errors: list[str] = []
        for doc in fetched:
            try:
                parsed.append(self.parsers.parse(doc))
            except Exception as exc:
                parse_errors.append(f"{doc.url}: {exc}")
        errors.extend(parse_errors)
        stages.append({"stage": "parse", "ok": bool(parsed), "count": len(parsed),
                       "errors": parse_errors})
        if not parsed:
            return self._empty_result(url, org_id, now, stages, errors)

        raw_pages: list[tuple[str, str, dict[str, Any]]] = []
        extract_errors: list[str] = []
        for pdoc in parsed:
            try:
                out = self.router.extract(pdoc.url, pdoc.text)
            except Exception as exc:
                out = None
                extract_errors.append(f"{pdoc.url}: {exc}")
            if isinstance(out, dict):
                raw_pages.append((pdoc.url, pdoc.text, out))
            else:
                extract_errors.append(f"{pdoc.url}: extractor unavailable or returned no schema")
        errors.extend(extract_errors)
        stages.append({"stage": "schema-extract", "ok": bool(raw_pages),
                       "router": getattr(self.router, "name", type(self.router).__name__),
                       "model": getattr(self.router, "model", None),
                       "pages": len(raw_pages), "errors": extract_errors})
        if not raw_pages:
            return self._empty_result(url, org_id, now, stages, errors)

        merged = merge_candidates(raw_pages, now=now)
        fields, ungrounded = merged
        queue = build_confirm_queue(fields, low_confidence=self.min_public_confidence)
        public_view = project_public(
            fields,
            confirmed_paths=self.confirmed_paths,
            min_confidence=self.min_public_confidence,
        )
        stages.append({"stage": "classify", "ok": True, "fields": len(fields),
                       "public_fields": sum(1 for r in fields.values() if r["classification"] == "public"),
                       "private_fields": sum(1 for r in fields.values() if r["classification"] == "private"),
                       "ungrounded_dropped": len(ungrounded)})

        card: dict[str, Any] = {
            "id": f"dna_{uuid.uuid4().hex[:8]}",
            "organization_id": org_id,
            "version": 1,
            "status": "draft",
            "created_at": now,
            "field_provenance": {},
        }
        for path in sorted(fields):
            rec = fields[path]
            _set_path(card, path, rec["value"])
            card["field_provenance"][path] = {
                "sources": rec["sources"],
                "source": rec["source"],
                "confidence": rec["confidence"],
                "extracted_at": rec["extracted_at"],
                "last_verified": rec["last_verified"],
                "extractor_agent": EXTRACTOR_AGENT,
                "classification": rec["classification"],
                "grounded": rec["grounded"],
                "conflict": rec["conflict"],
            }

        return {
            "card": card,
            "fields": fields,
            "ungrounded": ungrounded,
            "owner_confirm_queue": queue,
            "public_view": public_view,
            "stages": stages,
            "errors": errors,
            "source_url": url,
        }


__all__ = [
    "EXTRACTOR_AGENT", "MIN_PUBLIC_CONFIDENCE", "LOW_CONFIDENCE",
    "PUBLIC_FIELD_PATHS", "PRIVATE_FIELD_PATHS", "KNOWN_FIELD_PATHS",
    "HIGH_IMPACT_PATHS", "utcnow", "classify_path", "value_grounded",
    "FetchedDocument", "FetcherUnavailable", "Crawl4AIFetcher", "FirecrawlFetcher",
    "fetcher_for_tenant", "ParsedDocument", "ParserUnavailable", "html_to_text",
    "DoclingParser", "PaddleOCRParser", "DocumentParsers", "RegistryLLMRouter",
    "merge_candidates", "build_confirm_queue", "project_public", "find_public_leaks",
    "discover_targets", "ExtractionPipeline",
]
