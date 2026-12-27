import json
import os
import re
import shutil
import tempfile
import unittest
from pathlib import Path

from handlers import canonical_json, tool_import_draft


class DraftImportHandlerTest(unittest.TestCase):
    def test_existing_stale_lock_fails_closed_without_overwriting_card(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            library = root / "Clients"
            source = library / "safe" / "CARD.md"
            source.parent.mkdir(parents=True)
            source.write_text("# Safe (DRAFT)\n")
            portfolio = root / "portfolio"
            company = portfolio / "safe"
            company.mkdir(parents=True)
            lock = company / ".draft-import.lock"
            lock.mkdir()
            (lock / "owner").write_text("simulated crashed pid\n")
            old_root = os.environ.get("HELIX_CARD_ROOT")
            os.environ["HELIX_CARD_ROOT"] = str(portfolio)
            try:
                result = tool_import_draft({"source_path": str(source), "library_root": str(library), "company_id": "safe"})
                self.assertFalse(result["ok"])
                self.assertTrue(result["conflict"])
                self.assertFalse((company / "card.json").exists())
                self.assertTrue(lock.exists(), "import must not reclaim stale locks automatically")
            finally:
                if old_root is None:
                    os.environ.pop("HELIX_CARD_ROOT", None)
                else:
                    os.environ["HELIX_CARD_ROOT"] = old_root

    def test_canonical_json_rejects_non_finite_numbers(self):
        for value in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaisesRegex(ValueError, "non-finite number"):
                canonical_json({"value": value})

    def test_canonical_json_escapes_lone_surrogates_like_js(self):
        value = json.loads('{"x":"\\ud800","y":"\\udc00","emoji":"\\ud83d\\ude00"}')
        encoded = canonical_json(value)
        self.assertEqual(encoded, '{"emoji":"😀","x":"\\ud800","y":"\\udc00"}')
        encoded.encode("utf-8")

    def test_import_refuses_source_outside_library_and_unsafe_slug(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            library = root / "Clients"
            outside = root / "CARD.md"
            outside.write_text("# external input")
            denied = tool_import_draft({"source_path": str(outside), "library_root": str(library),
                                        "company_id": "safe"})
            self.assertFalse(denied["ok"])
            self.assertIn("under the Clients Library", denied["error"])

            source = library / "safe" / "CARD.md"
            source.parent.mkdir(parents=True)
            source.write_text("draft fixture")
            denied_slug = tool_import_draft({"source_path": str(source), "library_root": str(library),
                                             "company_id": "../escape"})
            self.assertFalse(denied_slug["ok"])
            self.assertIn("safe portfolio slug", denied_slug["error"])

    def test_canonical_import_rejects_reserved_envelope_keys(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            library = root / "Clients"
            source = library / "safe" / "CARD.md"
            source.parent.mkdir(parents=True)
            source.write_text("# Safe (DRAFT)\n")
            portfolio = root / "portfolio"
            old_root = os.environ.get("HELIX_CARD_ROOT")
            os.environ["HELIX_CARD_ROOT"] = str(portfolio)
            try:
                forged = {"name": "Safe", "record_hash": "0" * 64, "version": 99,
                          "canonical_payload": {}, "import_source_payload": {}, "field_provenance": {},
                          "status": "live", "id": "other", "organization_id": "other",
                          "previous_version": 7, "previous_hash": "f" * 64, "source_sha256": "e" * 64}
                result = tool_import_draft({"source_path": str(source), "library_root": str(library),
                                            "company_id": "safe", "canonical_payload": forged,
                                            "field_provenance": {}})
                self.assertFalse(result["ok"])
                self.assertIn("reserved envelope field(s)", result["error"])
                self.assertIn("record_hash", result["error"])
                self.assertFalse((portfolio / "safe" / "card.json").exists())
            finally:
                if old_root is None:
                    os.environ.pop("HELIX_CARD_ROOT", None)
                else:
                    os.environ["HELIX_CARD_ROOT"] = old_root

    def test_same_request_is_idempotent_and_changed_source_chains(self):
        pilot = Path("/var/lib/openbot/OpenBot/Shared/Library/Clients/FunStay-Florida/CARD.md")
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            library = root / "Clients"
            source = library / "FunStay" / "CARD.md"
            source.parent.mkdir(parents=True)
            shutil.copyfile(pilot, source)
            portfolio = root / "portfolio"
            old_root = os.environ.get("HELIX_CARD_ROOT")
            os.environ["HELIX_CARD_ROOT"] = str(portfolio)
            try:
                args = {"source_path": str(source), "library_root": str(library), "company_id": "FunStay"}
                first = tool_import_draft(args)
                again = tool_import_draft(args)
                self.assertEqual(first["version"], 1)
                self.assertFalse(first["unchanged"])
                self.assertTrue(again["unchanged"])
                self.assertEqual(again["version"], 1)

                compiled = Path(first["card_md"]).read_text()
                previous_hash = re.search(r"^hash: sha256:([0-9a-f]{64})$", compiled, re.M).group(1)
                source.write_text(source.read_text() + "\n<!-- deterministic source revision -->\n")
                second = tool_import_draft(args)
                self.assertEqual(second["version"], 2)
                self.assertFalse(second["unchanged"])
                card = json.loads(Path(second["card_path"]).read_text())
                self.assertEqual(card["previous_version"], 1)
                self.assertEqual(card["previous_hash"], previous_hash)
                second_md = Path(second["card_md"]).read_text()
                self.assertEqual(re.search(r"^previous_hash: sha256:([0-9a-f]{64})$", second_md, re.M).group(1), previous_hash)
            finally:
                if old_root is None:
                    os.environ.pop("HELIX_CARD_ROOT", None)
                else:
                    os.environ["HELIX_CARD_ROOT"] = old_root


if __name__ == "__main__":
    unittest.main()
