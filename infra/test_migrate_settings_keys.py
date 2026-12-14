"""The settings migration moves literal keys behind references, and prints no values.

The script is the only supported path from a deployment that stored keys in
settings.json. Two properties are worth a test of their own: a dry run writes
nothing, and no invocation ever puts a key on stdout, because stdout is a log.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / "infra" / "migrate-settings-keys.py"

SECRET = "sk-test-legacy-value-9f8e7d6c5b4a"


def load_module():
    spec = importlib.util.spec_from_file_location("migrate_settings_keys", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_module()
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.settings = self.root / "settings.json"
        self.secrets = self.root / "secrets.json"
        self.companies = self.root / "companies"
        self.companies.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def write_settings(self, doc: dict, path: Path | None = None) -> None:
        target = path or self.settings
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(doc, indent=2))
        os.chmod(target, 0o600)

    def run_main(self, *args: str) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = self.mod.main(
                [
                    "--settings", str(self.settings),
                    "--companies-dir", str(self.companies),
                    "--secrets-file", str(self.secrets),
                    *args,
                ]
            )
        return code, out.getvalue(), err.getvalue()

    def test_dry_run_writes_nothing_and_prints_no_value(self):
        self.write_settings({"provider": "openai", "keys": {"openai": SECRET}})
        code, out, err = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("openai -> file:", out)
        self.assertNotIn(SECRET, out + err)
        self.assertFalse(self.secrets.exists(), "a dry run must not create the secrets file")
        self.assertEqual(json.loads(self.settings.read_text())["keys"], {"openai": SECRET})

    def test_apply_moves_the_value_into_a_0600_secrets_file(self):
        self.write_settings({"provider": "openai", "keys": {"openai": SECRET}})
        code, out, err = self.run_main("--apply")
        self.assertEqual(code, 0, err)
        self.assertNotIn(SECRET, out + err)

        on_disk = self.settings.read_text()
        self.assertNotIn(SECRET, on_disk, "the settings file still contains the key")
        doc = json.loads(on_disk)
        self.assertNotIn("keys", doc)
        ref = doc["key_refs"]["openai"]
        self.assertTrue(ref.startswith("file:") and ref.endswith("#providers.openai"), ref)

        self.assertEqual(stat.S_IMODE(self.secrets.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.settings.stat().st_mode), 0o600)
        secrets = json.loads(self.secrets.read_text())
        self.assertEqual(secrets["providers"]["openai"], SECRET)

        # The reference the script wrote must be one the resolver accepts.
        sys.path.insert(0, str(REPO_ROOT / "dna-foundry" / "api"))
        creds = self._parse_ref(ref)
        self.assertEqual(creds["kind"], "file")
        self.assertEqual(creds["field"], "providers.openai")

    def _parse_ref(self, ref: str) -> dict:
        """The reference grammar as the TypeScript resolver reads it (no TS runner here)."""
        kind, _, rest = ref.partition(":")
        path, _, fragment = rest.partition("#")
        return {"kind": kind, "target": path, "field": fragment or None}

    def test_a_value_that_matches_the_env_var_becomes_an_env_reference(self):
        self.write_settings({"keys": {"openai": SECRET}})
        os.environ["OPENAI_API_KEY"] = SECRET
        try:
            code, out, _ = self.run_main("--apply")
        finally:
            os.environ.pop("OPENAI_API_KEY", None)
        self.assertEqual(code, 0)
        doc = json.loads(self.settings.read_text())
        self.assertEqual(doc["key_refs"]["openai"], "env:OPENAI_API_KEY")
        self.assertFalse(self.secrets.exists(), "an env reference needs no secrets file")
        self.assertNotIn(SECRET, out)

    def test_company_keys_migrate_to_their_own_pointer(self):
        self.write_settings({})
        ai = self.companies / "acme" / "ai.json"
        self.write_settings({"provider": "openai", "keys": {"openai": SECRET}}, ai)

        code, out, _ = self.run_main("--apply")
        self.assertEqual(code, 0)
        self.assertNotIn(SECRET, out)
        doc = json.loads(ai.read_text())
        self.assertNotIn("keys", doc)
        self.assertEqual(doc["key_refs"]["openai"], f"file:{self.secrets}#companies.acme.openai")
        secrets = json.loads(self.secrets.read_text())
        self.assertEqual(secrets["companies"]["acme"]["openai"], SECRET)
        self.assertNotIn(SECRET, self.settings.read_text())

    def test_a_second_run_is_a_no_op(self):
        self.write_settings({"keys": {"openai": SECRET}})
        self.assertEqual(self.run_main("--apply")[0], 0)
        code, out, _ = self.run_main("--apply")
        self.assertEqual(code, 0)
        self.assertIn("nothing to migrate", out)
        # And the secret is still where the first run put it, not duplicated.
        self.assertEqual(json.loads(self.secrets.read_text())["providers"], {"openai": SECRET})

    def test_an_unreadable_settings_file_is_left_alone(self):
        self.settings.write_text("not json{")
        code, out, err = self.run_main("--apply")
        self.assertEqual(code, 0)
        self.assertIn("nothing to migrate", out)
        self.assertEqual(self.settings.read_text(), "not json{")

    def test_no_provider_is_ever_printed_with_its_value(self):
        many = {p: f"sk-test-{p}-value" for p in ("openai", "anthropic", "gemini", "groq", "mistral", "deepseek", "openrouter")}
        self.write_settings({"keys": many})
        code, out, err = self.run_main("--apply")
        self.assertEqual(code, 0)
        for provider, value in many.items():
            self.assertIn(provider, out)
            self.assertNotIn(value, out + err)


if __name__ == "__main__":
    unittest.main()
