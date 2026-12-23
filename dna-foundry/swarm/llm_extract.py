"""Per-agent structured LLM extraction — the "world-class brand strategist"
prompt pattern from Sacred Core's enhancedExtractionService, split per agent
instead of one mega-prompt.

Each domain prompt keeps the original's discipline: EXTREME conciseness
(15-word limits), exact item counts, JSON-only output. The LLM is the writer:
it produces strings the heuristics can't. Jev stays the decider.

Endpoint, model and credential come from the per-company provider registry
(role `llm`, aspect `extraction`, preferring its `flash` tier), resolved via
infra/provider_registry.py. Deployment-level env overrides are still honoured:
HELIX_MODEL_GATEWAY_URL, HELIX_MODEL_GATEWAY_KEY, HELIX_WRITER_MODEL and
HELIX_TENANT. No vendor host, model name, credential helper path, or key is
hardcoded here; fail closed with {} whenever no configured route exists.
"""
from __future__ import annotations

import json
import os
import urllib.request

_STRATEGIST = ("Act as a world-class brand strategist. CRITICAL: BE EXTREMELY "
               "CONCISE. Limit every description to 15 words. "
               "Respond with JSON only, exactly matching the requested shape. "
               "Use ONLY facts present in the provided page text. "
               "If a field cannot be grounded in the text, use null or []. "
               "NEVER invent competitor names, colors, or facts.")

PROMPTS: dict[str, dict] = {
    "voice": {
        "system": _STRATEGIST,
        "user": ("Page text:\n{TEXT}\n\nExtract voice:\n"
                 "{{\n"
                 '  "tone": ["exactly 4 adjectives"],\n'
                 '  "personality": "concise sketch, max 15 words",\n'
                 '  "description": "how the business sounds, max 15 words",\n'
                 '  "donts": ["exactly 3 things this voice would never say/do"],\n'
                 '  "sonic": {{"voiceType": "...", "musicGenre": "...", "soundKeywords": ["exactly 3"]}} '
                 "(null fields if the site gives no sonic evidence)\n"
                 "}}"),
        "fields": ["voice.tone", "voice.personality", "voice.description",
                   "voice.donts", "voice.sonic"],
    },
    "strategy": {
        "system": _STRATEGIST,
        "user": ("Page text:\n{TEXT}\n\nExtract strategy:\n"
                 "{{\n"
                 '  "positioning": "one line: how this business stands against alternatives",\n'
                 '  "keyMessaging": ["exactly 3 messages the business repeats"],\n'
                 '  "personas": [{{"name": "...", "role": "...", '
                 '"painPoints": ["exactly 3"]}}] (exactly 2 personas),\n'
                 '  "swot": {{"strengths": ["exactly 2"], "weaknesses": ["exactly 2"], '
                 '"opportunities": ["exactly 2"], "threats": ["exactly 2"]}},\n'
                 '  "competitors": ["names ONLY, and ONLY if named or linked on the site"]\n'
                 "}}"),
        "fields": ["strategy.positioning", "strategy.key_messaging",
                   "customers.personas", "strategy.swot", "competitors"],
    },
    "visual_style": {
        "system": _STRATEGIST + " Measured facts are provided below — interpret style from them, never invent new ones.",
        "user": ("Measured from the site's real CSS — these are FACTS, do not change them:\n"
                 "Colors: {COLORS}\nFonts: {FONTS}\n\n"
                 "Page text:\n{TEXT}\n\nInterpret visual style:\n"
                 "{{\n"
                 '  "styleKeywords": ["exactly 3"],\n'
                 '  "designSystem": "max 15 words",\n'
                 '  "imageStyle": "max 15 words, or null"\n'
                 "}}"),
        "fields": ["visual.style_keywords", "visual.design_system", "visual.image_style"],
    },
}

_MAX_TEXT = 6000



def _registry_gateway() -> tuple[str, str, str]:
    """Resolve (base_url, model, key) from the shared provider registry."""
    import sys
    sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parent.parent.parent / "infra"))
    try:
        import provider_registry as pr
        slot = pr.resolve_role(
            "llm", tenant=os.environ.get("HELIX_TENANT") or None, aspect="extraction")
    except Exception:
        return "", "", ""
    tiers = slot.get("tiers") or {}
    url = str(slot.get("base_url") or "").rstrip("/")
    model = str(tiers.get("flash") or slot.get("model") or "")
    ref = slot.get("credential_ref")
    try:
        key = pr.resolve_key(ref) if ref else ""
    except Exception:
        key = ""
    return url, model, key


def _gateway() -> tuple[str, str, str] | None:
    """Explicit deployment config wins; otherwise the registry route is used."""
    reg_url, reg_model, reg_key = _registry_gateway()
    url = (os.environ.get("HELIX_MODEL_GATEWAY_URL") or reg_url).rstrip("/")
    model = os.environ.get("HELIX_WRITER_MODEL") or reg_model
    key = os.environ.get("HELIX_MODEL_GATEWAY_KEY") or reg_key
    if not (url and model and key):
        return None
    return url, model, key



def llm_extract(domain: str, text: str, extra: dict | None = None) -> dict:
    """Run one per-agent strategist prompt. Returns {} when unconfigured or on failure."""
    spec = PROMPTS.get(domain)
    gateway = _gateway()
    if not gateway or not spec:
        return {}
    url, model, key = gateway
    user = spec["user"].replace("{TEXT}", text[:_MAX_TEXT])
    for k, v in (extra or {}).items():
        user = user.replace("{" + k.upper() + "}", str(v))
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": spec["system"]},
            {"role": "user", "content": user},
        ],
        "response_format": {"type": "json_object"},
        "temperature": 0.2,
    }
    try:
        req = urllib.request.Request(
            url + "/chat/completions",
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=60) as r:
            resp = json.loads(r.read())
        return json.loads(resp["choices"][0]["message"]["content"])
    except Exception:
        return {}


def llm_configured() -> bool:
    return _gateway() is not None
