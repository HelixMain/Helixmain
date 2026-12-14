"""The record contracts carry a version a reader can see.

Two contracts gained `version: 1`: the agent binding record and the company record.
The point of the field is not documentation, it is that a consumer can tell which
shape it is reading and refuse one it does not know. So these tests validate real
records against the published schemas with a real JSON Schema validator, rather than
trusting the schema text to mean what it says.
"""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

try:
    import jsonschema
except ImportError:  # the stdlib-only runner; .venv-contracts has it
    jsonschema = None  # type: ignore[assignment]

HAS_VALIDATOR = jsonschema is not None

REPO_ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = REPO_ROOT / "agent-os" / "contracts"


def load(name: str) -> dict:
    return json.loads((CONTRACTS / name).read_text())


def binding_record(**over) -> dict:
    record = {
        "version": 1,
        "binding_id": "bind_0123456789abcdef",
        "company_id": "acme",
        "agent_id": "front-desk-1",
        "runtime": "openbot",
        "role": "front-desk",
        "card_version": 3,
        "card_hash": "a" * 64,
        "channels": ["messaging"],
        "status": "active",
        "created_at": "2026-12-14T00:00:00.000Z",
    }
    record.update(over)
    return record


def company_record(**over) -> dict:
    record = {
        "version": 1,
        "company_id": "acme",
        "name": "Acme Robotics",
        "card_version": 3,
        "card_hash": "a" * 64,
        "acting_hash": "b" * 64,
        "status": "onboarded",
        "channels": ["messaging"],
        "updated_at": "2026-12-14T00:00:00.000Z",
    }
    record.update(over)
    return record


@unittest.skipUnless(HAS_VALIDATOR, "jsonschema lives in .venv-contracts, not in the system python")
class VersionedRecordTests(unittest.TestCase):
    """Run with `.venv-contracts/bin/python -m pytest infra/test_contract_versions.py`.

    The plain runner skips this module rather than pretending to have validated
    anything: a schema test that did not run is not evidence that the schema holds.
    """
    @unittest.skipUnless(HAS_VALIDATOR, "jsonschema: run with .venv-contracts/bin/python")
    def test_both_schemas_require_version_one(self):
        for name in ("openbot-agent-binding.json", "openbot-company.json"):
            with self.subTest(contract=name):
                schema = load(name)
                self.assertIn("version", schema["required"])
                self.assertEqual(schema["properties"]["version"]["const"], 1)

    @unittest.skipUnless(HAS_VALIDATOR, "jsonschema: run with .venv-contracts/bin/python")
    def test_the_binding_record_validates_and_a_missing_version_does_not(self):
        schema = load("openbot-agent-binding.json")
        jsonschema.validate(binding_record(), schema)
        for bad in (
            {k: v for k, v in binding_record().items() if k != "version"},
            binding_record(version=2),
        ):
            with self.subTest(bad=bad.get("version", "absent")):
                with self.assertRaises(jsonschema.ValidationError):
                    jsonschema.validate(bad, schema)

    @unittest.skipUnless(HAS_VALIDATOR, "jsonschema: run with .venv-contracts/bin/python")
    def test_the_company_record_validates_and_a_missing_version_does_not(self):
        schema = load("openbot-company.json")
        jsonschema.validate(company_record(), schema)
        for bad in (
            {k: v for k, v in company_record().items() if k != "version"},
            company_record(version=0),
        ):
            with self.subTest(bad=bad.get("version", "absent")):
                with self.assertRaises(jsonschema.ValidationError):
                    jsonschema.validate(bad, schema)

    def test_provider_config_keeps_its_schema_const_and_gains_no_version(self):
        # It already says which shape it is (`schema: helix.provider-registry/1`).
        # A second version field would be two answers to one question.
        doc = load("openbot-provider-config.json")
        self.assertEqual(doc["properties"]["schema"]["const"], "helix.provider-registry/1")
        self.assertNotIn("version", doc["properties"])
        self.assertNotIn("version", doc.get("required", []))

    def test_the_store_writes_the_version_it_checks(self):
        # The runtime asserts this in test/agentBindings.test.mjs; here we only make
        # sure the source has not quietly stopped stamping the field.
        src = (REPO_ROOT / "dna-foundry" / "api" / "src" / "services" / "agentBindings.ts").read_text()
        self.assertRegex(src, r"const BINDING_VERSION = 1")
        self.assertRegex(src, r"version:\s*BINDING_VERSION")
        self.assertRegex(src, r"binding\.version !== BINDING_VERSION")

    def test_the_contract_documents_agree(self):
        api = (REPO_ROOT / "docs" / "contracts" / "openbot-api.md").read_text()
        # Two example payloads plus the prose sentence. The examples are validated
        # block by block in test_openbot_api_contract; this only makes sure the doc
        # still shows the field a reader is meant to copy.
        self.assertGreaterEqual(
            len(re.findall(r'"version": 1', api)),
            2,
            "the company example and the binding example both show version 1",
        )
        index = (CONTRACTS / "CONTRACTS.md").read_text()
        for name in ("Agent binding record", "Company record"):
            row = next(line for line in index.splitlines() if line.startswith(f"| {name} |"))
            self.assertIn("`1` const", row, f"{name} row should cite the version const, was: {row}")


if __name__ == "__main__":
    unittest.main()
