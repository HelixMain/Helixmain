"""Provider registry: one JSON shape, credential refs only, swappable by config."""
from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = Path(__file__).with_name("provider_registry.py")
DEFAULTS = ROOT / "agent-os" / "contracts" / "provider-registry.defaults.json"
SCHEMA = ROOT / "agent-os" / "contracts" / "provider-registry.schema.json"


def load_module():
    spec = importlib.util.spec_from_file_location("provider_registry_under_test", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class ProviderRegistryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["HELIX_COMPANIES"] = self.tmp.name
        os.environ["HELIX_PROVIDER_REGISTRY"] = ""
        os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
        for name in ("FAKE_LLM_KEY", "LLM_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_KEY"):
            os.environ.pop(name, None)
        self.mod = load_module()

    def tearDown(self):
        for name in ("FAKE_LLM_KEY", "LLM_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_KEY"):
            os.environ.pop(name, None)
        self.tmp.cleanup()

    def test_shipped_defaults_are_the_approved_seeds(self):
        doc = json.loads(DEFAULTS.read_text())
        text = DEFAULTS.read_text()
        self.assertNotIn("sk-", text)
        llm = self.mod.resolve_role("llm")
        self.assertEqual(llm["base_url"], "https://api.deepseek.com/v1")
        self.assertEqual(llm["model"], "deepseek-chat")
        self.assertEqual(llm["credential_ref"], "env:LLM_API_KEY")
        self.assertEqual(llm["source"], "defaults")
        self.assertEqual(doc["providers"]["image"]["model"], "FLUX.2 Klein 4B")
        self.assertEqual(doc["providers"]["video"]["model"], "Wan 2.2")
        self.assertEqual(doc["providers"]["jingle"]["model"], "ACE-Step 1.5")
        self.assertEqual(doc["providers"]["speech_tts"]["model"], "Kokoro")
        self.assertEqual(doc["providers"]["speech_tts"]["fallback"], ["Qwen3-TTS"])
        self.assertEqual(doc["providers"]["embeddings"]["model"], "BGE-M3")
        subs = self.mod.active_subscriptions()
        self.assertEqual(subs[0]["label"], "Google AI Pro")
        self.assertEqual(subs[0]["price_usd"], 19.99)
        self.assertTrue(subs[0]["credential_ref"].startswith("secret://"))

    def test_subscription_removed_by_config(self):
        account = Path(self.tmp.name) / "account.json"
        account.write_text(json.dumps({
            "schema": "helix.provider-registry/1",
            "tenant": None,
            "providers": {},
            "subscriptions": [],
        }))
        os.environ["HELIX_PROVIDER_REGISTRY"] = str(account)
        self.assertEqual(self.mod.active_subscriptions(), [])
        account.write_text(json.dumps({
            "schema": "helix.provider-registry/1",
            "providers": {},
            "subscriptions": [{
                "id": "tier1",
                "label": "Google AI Pro",
                "price_usd": 19.99,
                "credential_ref": "secret://helix/subscriptions/tier1",
                "enabled": False,
            }],
        }))
        self.assertEqual(self.mod.active_subscriptions(), [])

    def test_fake_provider_and_raw_secret_rejected(self):
        tenant = Path(self.tmp.name) / "acme"
        tenant.mkdir()
        (tenant / "providers.json").write_text(json.dumps({
            "schema": "helix.provider-registry/1",
            "tenant": "acme",
            "providers": {
                "llm": {
                    "adapter": "openai-compat",
                    "base_url": "https://llm.example.test/v1",
                    "model": "fake-model-9",
                    "credential_ref": "env:FAKE_LLM_KEY",
                }
            },
        }))
        slot = self.mod.resolve_role("llm", tenant="acme")
        self.assertEqual(slot["base_url"], "https://llm.example.test/v1")
        self.assertEqual(slot["model"], "fake-model-9")
        self.assertEqual(slot["source"], "tenant")
        os.environ["FAKE_LLM_KEY"] = "not-a-real-secret"
        runtime = self.mod.resolve_llm_runtime("acme")
        self.assertEqual(runtime["key"], "not-a-real-secret")
        os.environ["DEEPSEEK_API_KEY"] = "deepseek-side-key"
        self.assertEqual(runtime["key"], "not-a-real-secret")
        (tenant / "providers.json").write_text(json.dumps({
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "x", "api_key": "sk-secret"}},
        }))
        with self.assertRaises(self.mod.RegistryError):
            self.mod.resolve_role("llm", tenant="acme")

    def test_public_view_has_no_secret_value(self):
        os.environ["LLM_API_KEY"] = "should-not-appear"
        view = json.dumps(self.mod.public_registry())
        self.assertNotIn("should-not-appear", view)
        self.assertIn("credential_ref", view)
        self.assertIn("hasCredential", view)

    def test_cli_json_omits_key_fragment_has_it(self):
        os.environ["LLM_API_KEY"] = "fragment-key"
        shown = subprocess.run(
            [sys.executable, str(MODULE_PATH), "--role", "llm", "--format", "json"],
            check=True, capture_output=True, text=True,
        )
        self.assertNotIn("fragment-key", shown.stdout)
        frag = Path(self.tmp.name) / "frag"
        subprocess.run(
            [sys.executable, str(MODULE_PATH), "--write-fragment", str(frag), "--role", "llm"],
            check=True, capture_output=True, text=True,
        )
        lines = frag.read_text().splitlines()
        self.assertEqual(lines[0], "https://api.deepseek.com/v1")
        self.assertEqual(lines[1], "deepseek-chat")
        self.assertEqual(lines[2], "fragment-key")
        self.assertEqual(frag.stat().st_mode & 0o777, 0o600)

    def test_provision_scripts_do_not_hardcode_the_endpoint(self):
        for name in ("infra/provision-voice.py", "helix-onboard.sh"):
            text = (ROOT / name).read_text()
            self.assertNotIn("https://api.deepseek.com", text, name)
        self.assertIn("provider_registry.py", (ROOT / "helix-onboard.sh").read_text())

    def test_defaults_match_schema(self):
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema not installed")
        jsonschema.validate(json.loads(DEFAULTS.read_text()), json.loads(SCHEMA.read_text()))


if __name__ == "__main__":
    unittest.main()
