# Extractor-skill regressions from real-site runs (flourbakery.com, santinospizza.com), 2026-12-13.
from __future__ import annotations
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent.parent))
from skills import contact_info, headings, offerings
from agents.crawl import pages_for_agent

def _offering_names(findings):
    return [f.value["name"] for f in findings if f.field == "offerings"]

def test_headings_reject_cta_and_ui_banners_but_keep_real_sections():
    html = (
        "<h1>Flour Bakery</h1>"
        "<h2>Where to find us</h2>"
        "<h2>Sign up for our newsletter &amp; updates</h2>"
        "<h2>Follow us</h2>"
        "<h2>Get the Flour app</h2>"
        "<h2>Modal Title</h2>"
        "<h2>Welcome To Santino's Pizza</h2>"
        "<h2>Dinner + Provisions Club</h2>"
        "<h2>Gulf Coast Favorites</h2>"
    )
    names = _offering_names(headings.run({"html": html, "url": "https://example.com"}))
    assert names == ["Dinner + Provisions Club", "Gulf Coast Favorites"]

def test_offerings_reject_cta_link_labels_but_keep_real_offerings():
    html = (
        '<a href="/menu">Our Menu</a>'
        '<a href="/menu">VIEW OUR MENU for Santino\'s Pizza</a>'
        '<a href="/club">Learn More</a>'
        '<a href="/club">join the club</a>'
        '<a href="/catering">Catering</a>'
        '<a href="/gift-cards">Gift Cards</a>'
    )
    names = _offering_names(offerings.run({"html": html, "url": "https://example.com"}))
    assert names == ["Catering"]

def test_contact_info_emits_phone_and_location():
    html = (
        "<p>5653 Woodbine Rd Pace, FL 32571 850-994-0014</p>"
        "<p>8102 N Davis Hwy Pensacola, FL 32514 850-637-1165</p>"
    )
    findings = contact_info.run({"html": html, "url": "https://example.com/locations/"})
    by_field = {f.field: f.value for f in findings}
    assert by_field["identity.phone"] == "850-994-0014"
    assert by_field["identity.location"].startswith("5653 Woodbine Rd")
    assert "phone" in by_field["operations.channels"]

def test_website_extractor_owns_contact_bucket():
    plan = {"home": "https://example.com/", "buckets": {"contact": ["https://example.com/locations/"], "about": ["https://example.com/about"]}}
    pages = pages_for_agent(plan, "extractor:website")
    assert "https://example.com/locations/" in pages
