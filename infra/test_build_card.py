"""Regression tests for onboarding updates seeded from parsed CARD.md."""
from __future__ import annotations

import importlib.util
from argparse import Namespace
from pathlib import Path
import unittest


MODULE_PATH = Path(__file__).with_name("build-card.py")
SPEC = importlib.util.spec_from_file_location("build_card", MODULE_PATH)
build_card = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(build_card)


def args(**overrides):
    values = {
        "id": "santinos", "org": "", "name": "", "type": "",
        "location": "", "phone": "", "hours": "", "pitch": "",
        "offerings": "", "policies": "", "review_url": "",
        "socials": "", "specials": "", "sla": "",
        "policy_donts": "", "existing_file": "", "out": "",
    }
    values.update(overrides)
    return Namespace(**values)


class BuildCardTests(unittest.TestCase):
  def test_update_uses_parsed_card_as_prior_version(self):
    prior = {
        "id": "santinos", "version": 4, "hash": "ab" * 32,
        "organization_id": "org_demo0001", "status": "draft",
        "created_at": "2026-10-04T05:43:46Z",
        "identity": {"name": "Santino's Pizza", "type": "restaurant",
                     "location": "Parlin, NJ", "phone": "555-0100",
                     "elevator_pitch": "A neighborhood pizzeria."},
        "voice": {"tone": ["warm", "familial"], "personality": "Neighborly.",
                  "donts": ["Rush callers."]},
        "offerings": [{"name": "Cheese Pizza", "price": None}],
        "operations": {"hours": "11am–10pm", "channels": ["phone"]},
        "policies": [{"topic": "allergens", "rule": "Ask staff."}],
        "knowledge": [{"title": "Menu", "ref": "menu.html", "kind": "faq", "chunks": 1}],
        "previous_version": 3,
    }
    prior_file = Path(__file__).with_name(".parsed-card-test.json")
    try:
        import json
        prior_file.write_text(json.dumps(prior))
        updated = build_card.build(args(name="Santino's Pizza & Pasta",
                                        existing_file=str(prior_file)))
    finally:
        prior_file.unlink(missing_ok=True)

    self.assertEqual(updated["version"], 5)
    self.assertEqual(updated["previous_version"], 4)
    self.assertEqual(updated["previous_hash"], "ab" * 32)
    self.assertEqual(updated["created_at"], prior["created_at"])
    self.assertEqual(updated["identity"]["name"], "Santino's Pizza & Pasta")
    self.assertEqual(updated["identity"]["phone"], "555-0100")
    self.assertEqual(updated["voice"]["tone"], ["warm", "familial"])
    self.assertEqual(updated["offerings"], prior["offerings"])
    self.assertEqual(updated["policies"], prior["policies"])
    self.assertEqual(updated["knowledge"], prior["knowledge"])


if __name__ == "__main__":
    unittest.main()

