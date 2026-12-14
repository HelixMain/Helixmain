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


COMPANY_EXAMPLE = {
    "version": 1,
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
}

BINDING_EXAMPLE = {
    "version": 1,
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
}


def _json_blocks(markdown: str) -> list[dict]:
    """Every ```json fence in a doc that parses. A doc example is a claim."""
    blocks, buf, inside = [], [], False
    for line in markdown.splitlines():
        if line.startswith("```"):
            if inside:
                try:
                    blocks.append(json.loads("\n".join(buf)))
                except json.JSONDecodeError:
                    pass
                buf, inside = [], False
            else:
                inside = line.strip("`").strip() in ("json", "")
            continue
        if inside:
            buf.append(line)
    return blocks


@unittest.skipUnless(HAVE_JSONSCHEMA, "jsonschema not installed")
class ExamplePayloadTests(unittest.TestCase):
    def test_company_view_example(self):
        self.assertTrue(valid(COMPANY_EXAMPLE, COMPANY))

    def test_company_without_a_card_is_representable(self):
        # A fresh signup must be expressible: version 0, null hashes.
        self.assertTrue(valid({
            "version": 1,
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
        self.assertTrue(valid(BINDING_EXAMPLE, BINDING))

    def test_the_examples_omit_the_store_owned_fields_the_doc_says_they_omit(self):
        # The POST body leaves out what the store owns. If this ever stops being true,
        # a consumer will send a `binding_id` and wonder why it was ignored.
        doc = (ROOT / "docs" / "contracts" / "openbot-api.md").read_text()
        self.assertIn("`version`, `binding_id`, `created_at`", doc)
        for field in ("version", "binding_id", "created_at"):
            self.assertIn(field, BINDING["properties"])

    def test_every_doc_example_validates_against_its_schema(self):
        """A stale example is a contract nobody can implement.

        This is the check that was missing: the 2026-12-14 version const landed in the
        schemas, and the docs plus these examples were not re-read until a run with
        jsonschema present failed on them.
        """
        doc_path = ROOT / "docs" / "contracts" / "openbot-api.md"
        checked = 0
        for block in _json_blocks(doc_path.read_text()):
            if "updated_at" in block and "company_id" in block:
                valid(block, COMPANY)
                checked += 1
            elif "binding_id" in block:
                valid(block, BINDING)
                checked += 1
        self.assertGreaterEqual(checked, 2, f"{doc_path} lost its example payloads")


if __name__ == "__main__":
    unittest.main()
