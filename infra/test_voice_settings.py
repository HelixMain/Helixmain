"""Provisioning reads per-company voice config (refs only); invalid blocks
are reported by field name and never echoed."""
import importlib.util, json, os, sys, tempfile, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
def load():
    spec = importlib.util.spec_from_file_location("provision_voice_under_test", ROOT / "infra" / "provision-voice.py")
    mod = importlib.util.module_from_spec(spec); sys.modules[spec.name] = mod; spec.loader.exec_module(mod); return mod

class VoiceSettingsProvisionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.companies = Path(self.tmp.name) / "companies"
        (self.companies / "acme").mkdir(parents=True)
        self._prev = os.environ.get("HELIX_COMPANIES")
        os.environ["HELIX_COMPANIES"] = str(self.companies)
        self.mod = load()  # after env: provision-voice captures HELIX_COMPANIES at import
    def tearDown(self):
        if self._prev is None: os.environ.pop("HELIX_COMPANIES", None)
        else: os.environ["HELIX_COMPANIES"] = self._prev
        self.tmp.cleanup()
    def _write(self, slug, doc):
        (self.companies / slug).mkdir(parents=True, exist_ok=True)
        (self.companies / slug / "ai.json").write_text(json.dumps(doc))
    def test_absent_stays_absent(self):
        self.assertEqual(self.mod.read_voice_settings("acme"), {"present": False})
        self.assertEqual(self.mod.voice_summary("acme"), "voice=unset")
    def test_valid_refs_surface_in_summary_without_values(self):
        self._write("acme", {"voice": {"voice_profile": "kokoro:af_bella", "language": "en-GB",
            "greeting_enabled": True, "channels": ["phone"], "credential_ref": "secret://llm/deepseek#api_key"}})
        v = self.mod.read_voice_settings("acme")
        self.assertTrue(v["valid"]); self.assertTrue(v["hasCredentialRef"])
        summary = self.mod.voice_summary("acme")
        self.assertIn("kokoro:af_bella", summary); self.assertIn("en-GB", summary)
    def test_second_company_independent(self):
        self._write("acme", {"voice": {"voice_profile": "kokoro:af_bella"}})
        self._write("beta", {"voice": {"voice_profile": "elevenlabs:xyz", "language": "de"}})
        self.assertEqual(self.mod.read_voice_settings("beta")["voice_profile"], "elevenlabs:xyz")
    def test_literal_key_and_unknown_field_invalid_by_name_only(self):
        secret = "test-literal-value-do-not-echo"
        self._write("acme", {"voice": {"api_key": secret}})
        v = self.mod.read_voice_settings("acme")
        self.assertFalse(v["valid"]); self.assertEqual(v["problem_field"], "voice.api_key")
        self.assertNotIn(secret, self.mod.voice_summary("acme"))
        self._write("acme", {"voice": {"volume": 3}})
        self.assertEqual(self.mod.read_voice_settings("acme")["problem_field"], "voice.volume")

if __name__ == "__main__": unittest.main()
