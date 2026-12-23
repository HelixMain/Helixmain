"""Provider registry: one JSON shape, credential refs only, swappable by config."""
from __future__ import annotations

import importlib.util
import json
import os
import re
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
        schema = json.loads(SCHEMA.read_text())
        schema.pop("$id", None)
        jsonschema.validate(json.loads(DEFAULTS.read_text()), schema)


ECO_SEED = ROOT / "agent-os" / "contracts" / "provider-registry.eco-seed.json"


class EcoSeedTests(unittest.TestCase):
    """The Eco tenant seed is config only: credential ref, no raw secret, swappable."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["HELIX_COMPANIES"] = self.tmp.name
        os.environ["HELIX_PROVIDER_REGISTRY"] = ""
        for name in ("OPENROUTER_API_KEY", "LLM_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_KEY"):
            os.environ.pop(name, None)
        os.environ["HELIX_SECRETS_FILE"] = ""
        self.mod = load_module()

    def tearDown(self):
        for name in ("OPENROUTER_API_KEY", "LLM_API_KEY"):
            os.environ.pop(name, None)
        self.tmp.cleanup()

    def _install_seed(self) -> None:
        tenant_dir = Path(self.tmp.name) / "eco"
        tenant_dir.mkdir(parents=True)
        (tenant_dir / "providers.json").write_text(ECO_SEED.read_text())

    def test_seed_is_referenced_in_docs(self):
        text = ECO_SEED.read_text()
        self.assertNotIn("sk-", text)
        doc = json.loads(text)
        self.assertEqual(doc["providers"]["llm"]["credential_ref"], "env:OPENROUTER_API_KEY")

    def test_seed_swaps_the_brain_by_config_only(self):
        self._install_seed()
        llm = self.mod.resolve_role("llm", tenant="eco")
        self.assertEqual(llm["source"], "tenant")
        self.assertEqual(llm["base_url"], "https://openrouter.ai/api/v1")
        self.assertEqual(llm["model"], "deepseek/deepseek-chat:free")
        # No env var means no key is resolved, and that fails loudly rather than inventing one.
        with self.assertRaises(self.mod.RegistryError):
            self.mod.resolve_llm_runtime(tenant="eco")
        # A fake key proves the route: same code, different provider, no edit.
        os.environ["OPENROUTER_API_KEY"] = "fake-openrouter-key-for-test"
        runtime = self.mod.resolve_llm_runtime(tenant="eco")
        self.assertEqual(runtime["base_url"], "https://openrouter.ai/api/v1")
        self.assertEqual(runtime["model"], "deepseek/deepseek-chat:free")
        self.assertEqual(runtime["key"], "fake-openrouter-key-for-test")
        self.assertNotIn("fake-openrouter-key-for-test", json.dumps(self.mod.public_registry(tenant="eco")))

    def test_seed_keeps_approved_defaults_for_media_and_embeddings(self):
        self._install_seed()
        self.assertEqual(self.mod.resolve_role("image", tenant="eco")["model"], "FLUX.2 Klein 4B")
        self.assertEqual(self.mod.resolve_role("video", tenant="eco")["model"], "Wan 2.2")
        self.assertEqual(self.mod.resolve_role("jingle", tenant="eco")["model"], "ACE-Step 1.5")
        self.assertEqual(self.mod.resolve_role("embeddings", tenant="eco")["model"], "BGE-M3")
        self.assertEqual(self.mod.resolve_role("speech_tts", tenant="eco")["model"], "Kokoro")

    def test_seed_subscriptions_start_empty(self):
        self._install_seed()
        self.assertEqual(self.mod.active_subscriptions(tenant="eco"), [])

    def test_seed_matches_schema(self):
        try:
            import jsonschema
        except ImportError:
            self.skipTest("jsonschema not installed")
        schema = json.loads(SCHEMA.read_text())
        # The contract id (`helix.provider-registry/1`) is not a resolvable URL;
        # jsonschema 4.10 tries to resolve local #/$defs against it. Drop only
        # the id for offline validation; the contract itself still pins it.
        schema.pop("$id", None)
        jsonschema.validate(json.loads(ECO_SEED.read_text()), schema)

    # Free route + premium route for every role (MASTER 2026-12-14): the
    # providers slot is the free/local default; the premium paid adapter is
    # an aspect-scoped slot, disabled until a config flip enables it.
    PREMIUM_SCOPES = {
        "brain": ("llm", "deepseek-reasoner"),
        "extraction": ("llm", "deepseek-reasoner"),
        "avatar": ("image", "Nano Banana Pro"),
        "video": ("video", "HeyGen talking avatar"),
        "jingle": ("jingle", "ElevenLabs Music"),
        "voice": ("speech_tts", "Cartesia Sonic"),
        "transcription": ("speech_stt", "Deepgram Flux"),
        "embeddings": ("embeddings", "Voyage embeddings"),
        "carrier": ("telephony", "Telnyx trunk via FreeSWITCH"),
        # Card-Protocol provider-ports-0.2 amendment 1 (d892549):
        "scrape": ("web", "Firecrawl hosted"),
        "vision": ("llm", "Gemini vision"),
        "ocr": ("llm", "LlamaParse"),
        "upscale": ("video", "Topaz upscale"),
        "lip_sync": ("video", "HeyGen lip-sync"),
    }
    FREE_ROLES = ("llm", "image", "video", "jingle", "speech_tts",
                  "speech_stt", "embeddings", "telephony", "web")

    def test_every_role_has_a_free_default_and_a_premium_option(self):
        doc = json.loads(ECO_SEED.read_text())
        for role in self.FREE_ROLES:
            slot = doc["providers"][role]
            self.assertTrue(slot.get("model"), role)
            ref = slot.get("credential_ref")
            # Free route: local (null) or a named env reference. Never a value.
            self.assertTrue(ref is None or str(ref).startswith("env:"), (role, ref))
        for aspect, (role, model) in self.PREMIUM_SCOPES.items():
            slot = doc["scopes"][aspect][role]
            self.assertEqual(slot["model"], model, aspect)
            self.assertIs(slot["enabled"], False, aspect)
            self.assertTrue(str(slot["credential_ref"]).startswith("secret://"), aspect)

    def test_premium_is_an_option_not_the_default_route(self):
        self._install_seed()
        free = self.mod.resolve_role("llm", tenant="eco")
        self.assertEqual(free["model"], "deepseek/deepseek-chat:free")
        self.assertEqual(free["source"], "tenant")
        premium = self.mod.resolve_role("llm", tenant="eco", aspect="brain")
        self.assertEqual(premium["model"], "deepseek-reasoner")
        self.assertEqual(premium["source"], "tenant-aspect")
        self.assertIs(premium["enabled"], False)
        self.assertEqual(premium["credential_ref"], "secret://helix/providers/deepseek")
        image = self.mod.resolve_role("image", tenant="eco", aspect="avatar")
        self.assertEqual(image["model"], "Nano Banana Pro")
        self.assertIs(image["enabled"], False)

    def test_amendment1_capabilities_resolve_free_with_premium_disabled(self):
        self._install_seed()
        web = self.mod.resolve_role("web", tenant="eco")
        self.assertIn("web.fetch", web["capabilities"])
        self.assertIsNone(web["credential_ref"])
        llm = self.mod.resolve_role("llm", tenant="eco")
        self.assertIn("model.vision", llm["capabilities"])
        self.assertIn("model.ocr", llm["capabilities"])
        video = self.mod.resolve_role("video", tenant="eco")
        self.assertIn("avatar_render.upscale", video["capabilities"])
        self.assertIn("avatar_render.lip_sync", video["capabilities"])
        # Selection by capability lands on the free default, never premium.
        picked = self.mod.select("web", tenant="eco", capability="web.fetch")
        self.assertEqual(picked["model"], "Crawl4AI (local fetch)")
        for aspect, role in (("scrape", "web"), ("vision", "llm"), ("ocr", "llm"),
                             ("upscale", "video"), ("lip_sync", "video")):
            premium = self.mod.resolve_role(role, tenant="eco", aspect=aspect)
            self.assertIs(premium["enabled"], False, aspect)
            self.assertTrue(str(premium["credential_ref"]).startswith("secret://"), aspect)

    def test_web_port_accepted_unknown_role_still_refused(self):
        self._install_seed()
        self.assertEqual(self.mod.resolve_role("web", tenant="eco")["adapter"], "crawl4ai")
        tenant_dir = Path(self.tmp.name) / "eco"
        doc = json.loads(ECO_SEED.read_text())
        doc["providers"]["wbe"] = {"adapter": "crawl4ai"}
        (tenant_dir / "providers.json").write_text(json.dumps(doc))
        with self.assertRaises(self.mod.RegistryError):
            self.mod.resolve_role("web", tenant="eco")

    def test_seed_carries_no_literal_secret(self):
        text = ECO_SEED.read_text()
        self.assertNotRegex(text, r"sk-[A-Za-z0-9]|nsec1|-----BEGIN")
        doc = json.loads(text)
        refs = [s.get("credential_ref") for s in doc["providers"].values()]
        refs += [s.get("credential_ref") for scoped in doc["scopes"].values() for s in scoped.values()]
        ref_re = r"^(env:[A-Z_][A-Z0-9_]*|secret://[A-Za-z0-9_./:#-]+|derived:[a-z0-9-]+)$"
        for ref in refs:
            self.assertTrue(ref is None or re.fullmatch(ref_re, str(ref)), ref)


if __name__ == "__main__":
    unittest.main()
