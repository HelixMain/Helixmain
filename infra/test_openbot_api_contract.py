"""Contract tests for the OpenBot-facing API documents.

Checks the three schemas the contract promises (company, agent binding, provider
config) against example payloads, and — more importantly — that the provider
schema REJECTS a literal secret. A schema that accepts an API key is a schema
that will one day contain one.

jsonschema is optional in this environment: when it is missing the structural
checks still run and the schema-level cases are reported as skipped, never as
passing.
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = ROOT / "agent-os" / "contracts"

try:
    import jsonschema  # type: ignore

    HAVE_JSONSCHEMA = True
except Exception:  # pragma: no cover - environment dependent
    HAVE_JSONSCHEMA = False


def load(name: str) -> dict:
    return json.loads((CONTRACTS / name).read_text())


COMPANY = load("openbot-company.json")
BINDING = load("openbot-agent-binding.json")
PROVIDERS = load("openbot-provider-config.json")


def valid(instance: dict, schema: dict) -> bool:
    jsonschema.validate(instance=instance, schema=schema)
    return True


class SchemaShapeTests(unittest.TestCase):
    def test_schemas_are_draft_2020_12_with_stable_ids(self):
        for name, schema in (
            ("company", COMPANY),
            ("binding", BINDING),
            ("providers", PROVIDERS),
        ):
            self.assertEqual(
                schema["$schema"], "https://json-schema.org/draft/2020-12/schema", name
            )
            self.assertTrue(schema["$id"].startswith("https://helixmain.ai/contracts/"), name)
            self.assertTrue(schema.get("required"), name)

    def test_company_view_has_no_private_fields(self):
        # The public view must not carry a margin, an internal policy, or staff
        # contact data — those live in the private card layer only.
        props = set(COMPANY["properties"])
        for forbidden in ("margins", "margin", "internal_policy", "staff", "owner_email", "owner_phone"):
            self.assertNotIn(forbidden, props)

    def test_binding_requires_a_card_hash_and_version(self):
        self.assertIn("card_hash", BINDING["required"])
        self.assertIn("card_version", BINDING["required"])
        self.assertEqual(BINDING["properties"]["status"]["enum"], ["active", "paused", "stale", "revoked"])

    def test_provider_credential_ref_pattern_rejects_a_literal_key(self):
        ref = PROVIDERS["$defs"]["slot"]["properties"]["credential_ref"]["pattern"]
        import re

        good = ["env:LLM_API_KEY", "file:/etc/helix/secrets.json", "vault:helix/acme#llm"]
        bad = ["sk-live-abc123", "ghp_deadbeef", "LLM_API_KEY", "env:lowercase", ""]
        for value in good:
            self.assertTrue(re.search(ref, value), f"{value} should be a valid reference")
        for value in bad:
            self.assertIsNone(re.search(ref, value), f"{value} must not be accepted as a reference")


@unittest.skipUnless(HAVE_JSONSCHEMA, "jsonschema not installed")
class ExamplePayloadTests(unittest.TestCase):
    def test_company_view_example(self):
        self.assertTrue(valid({
            "company_id": "acme-robotics",
            "name": "Acme Robotics",
            "tagline": "We ship",
            "card_version": 3,
            "card_hash": "a" * 64,
            "acting_hash": "b" * 64,
            "status": "onboarded",
            "channels": ["messaging", "phone"],
            "updated_at": "2026-12-14T05:21:39.748Z",
            "dna_source": "extracted",
        }, COMPANY))

    def test_company_without_a_card_is_representable(self):
        # A fresh signup must be expressible: version 0, null hashes.
        self.assertTrue(valid({
            "company_id": "acme-robotics",
            "name": "Acme Robotics",
            "card_version": 0,
            "card_hash": None,
            "acting_hash": None,
            "status": "provisioned",
            "channels": ["messaging"],
            "updated_at": "2026-12-14T05:21:39.748Z",
        }, COMPANY))

    def test_binding_example(self):
        self.assertTrue(valid({
            "binding_id": "bind_abc12345",
            "company_id": "acme-robotics",
            "agent_id": "vtcode",
            "runtime": "acp-custom",
            "role": "front-desk",
            "card_version": 3,
            "card_hash": "a" * 64,
            "channels": ["messaging"],
            "status": "active",
            "created_at": "2026-12-14T05:21:39.748Z",
        }, BINDING))

    def test_provider_config_example_and_secret_rejected(self):
        ok = {
            "company_id": "acme-robotics",
            "schema": "helix.provider-registry/1",
            "slots": {
                "llm": {
                    "provider": "deepseek",
                    "model": "deepseek-chat",
                    "base_url": "https://api.deepseek.com/v1",
                    "credential_ref": "env:LLM_API_KEY",
                }
            },
            "updated_at": "2026-12-14T05:21:39.748Z",
        }
        self.assertTrue(valid(ok, PROVIDERS))

        leaky = json.loads(json.dumps(ok))
        leaky["slots"]["llm"]["credential_ref"] = "sk-live-abc123"
        with self.assertRaises(jsonschema.ValidationError):
            valid(leaky, PROVIDERS)


if __name__ == "__main__":
    unittest.main()
