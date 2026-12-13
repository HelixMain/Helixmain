"""Skill: headings — offerings and positioning from heading structure."""
import re

from agents.base import Finding
from skills._util import headings, looks_like_noise

SKILL = {
    "name": "headings",
    "version": "1.0.0",
    "description": "Derive offerings and fallback tagline from h1/h2 structure.",
    "fields": ["offerings", "identity.tagline"],
}

_NOISE = {"home", "welcome", "menu", "about", "contact", "services", "products",
          "visit us", "visit", "our favorites", "favorites", "what our neighbors say",
          "testimonials", "reviews", "hours", "location", "find us", "follow us",
          "where to find us"}

# CTA / section-banner headings are not offerings, however they are worded:
# "Sign up for our newsletter & updates", "Get the Flour app", "Join the club".
_CTA_PREFIXES = ("sign up", "follow ", "get the ", "get our", "join ", "learn more",
                 "order ", "view ", "see ", "visit ", "find ", "where to", "welcome ",
                 "check out")
_UI_WORDS = {"modal", "title", "welcome", "home", "follow", "us", "sign", "up", "get",
             "the", "newsletter", "updates", "join", "learn", "more", "visit", "find"}


def _is_cta_or_ui(h: str) -> bool:
    low = h.lower()
    if low.startswith(_CTA_PREFIXES) or "newsletter" in low:
        return True
    words = [w for w in re.sub(r"[^a-z ]", "", low).split() if w]
    return bool(words) and all(w in _UI_WORDS for w in words)


def run(ctx):
    html, url = ctx.get("html", ""), ctx.get("url", "")
    out = []
    h1s = headings(html, 1)
    if h1s and not ctx.get("has_tagline"):
        out.append(Finding("identity.tagline", h1s[0], 0.6, [url]))
    seen = set()
    for h in headings(html, 2):
        h = h.strip()
        if len(h) < 4 or h.lower() in _NOISE or h.lower() in seen:
            continue
        if looks_like_noise(h) or _is_cta_or_ui(h):
            continue  # section headings ("Family owned and operated since 1970.") aren't offerings
        seen.add(h.lower())
        out.append(Finding("offerings", {"name": h}, 0.55, [url]))
        if len(seen) >= 8:
            break
    return out


SKILL["run"] = run
