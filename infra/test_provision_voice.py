# provision-voice regression tests (P1-8/P1-11): protected per-company
# minipae memory env + explicit loopback/off HTTP bridge decision.
from __future__ import annotations
import importlib.util, io, json, os, sys, tempfile, unittest
from contextlib import redirect_stdout
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("provision-voice.py")
SK_A = "11" * 32
SK_B = "22" * 32

def load_module(companies: str, bridge: str | None = None, extra_env: dict | None = None):
    os.environ["HELIX_COMPANIES"] = companies
    os.environ["HELIX_STATE_ROOT"] = companies + "-state"
    os.environ.pop("LLM_API_KEY", None)
    os.environ.pop("DEEPSEEK_KEY", None)
    os.environ["DEEPSEEK_API_KEY"] = "test-llm-key"
    os.environ["HELIX_PROVIDER_REGISTRY"] = ""
    os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
    os.environ.pop("FAKE_LLM_KEY", None)
    for _n in ("HELIX_AGENT_VOICE_PY", "HELIX_AGENT_VOICE_DIR", "HELIX_SYSTEMD_DIR", "HELIX_MINIPAE_DIR"):
        os.environ.pop(_n, None)
    if bridge is None:
        os.environ.pop("HELIX_VOICE_BRIDGE", None)
    else:
        os.environ["HELIX_VOICE_BRIDGE"] = bridge
    for _k, _v in (extra_env or {}).items():
        os.environ[_k] = _v
    spec = importlib.util.spec_from_file_location("provision_voice_under_test", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def make_company(companies: str, slug: str, sk: str) -> Path:
    d = Path(companies) / slug
    d.mkdir(parents=True)
    (d / "seckey").write_text(sk + "\n")
    (d / "CARD.md").write_text("---\nformat: business-card/0.1\n---\n")
    return d

class ProvisionVoiceEnvTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.companies = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_env_carries_card_scoped_nipae_and_loopback_bridge(self):
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        npub = "npub1acmetest"
        result = mod.write_env("acme", force=False, npub=npub)
        self.assertEqual(result, "env: written")
        env = dict(line.split("=", 1) for line in (d / "env").read_text().splitlines() if "=" in line)
        # exactly what the generated unit carries (names):
        for name in ("NIPAE_NSEC", "NIPAE_OWNER", "NIPAE_NAMESPACE", "NIPAE_RELAYS", "AGENT_VOICE_HTTP_BRIDGE"):
            self.assertIn(name, env)
        self.assertTrue(env["NIPAE_NSEC"].startswith("nsec1"))
        self.assertEqual(len(env["NIPAE_NSEC"]), 63)
        self.assertEqual(env["NIPAE_OWNER"], npub)
        self.assertEqual(env["NIPAE_NAMESPACE"], "mem/card/acme")
        self.assertEqual(env["AGENT_VOICE_HTTP_BRIDGE"], "loopback")
        self.assertEqual(os.stat(d / "env").st_mode & 0o777, 0o600)

    def test_env_carries_identity_references_the_runtime_reads(self):
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        (d / "CARD.md").write_text("---\nformat: business-card/0.2\nid: dna_acme0001\n---\n")
        (d / "card.json").write_text(json.dumps({
            "id": "dna_acme0001",
            "identity": {"name": "Acme", "sid_id": "sid_acme-reception"},
        }))
        mod.write_env("acme", force=False, npub="npub1acme")
        env = dict(line.split("=", 1) for line in (d / "env").read_text().splitlines() if "=" in line)
        self.assertEqual(env["HELIX_CARD_ID"], "dna_acme0001")
        self.assertFalse(env["HELIX_CARD_ID"].startswith("mem/"))
        self.assertEqual(env["HELIX_CARD"], str(d / "CARD.md"))
        self.assertEqual(env["HELIX_SID_ID"], "sid_acme-reception")
        # The namespace follows the card id, not the slug.
        self.assertEqual(env["NIPAE_NAMESPACE"], "mem/card/dna_acme0001")
        # acting_hash must never be an env copy: it comes from the card.
        self.assertNotIn("HELIX_CARD_ACTING_HASH", env)
        self.assertNotIn("ACTING_HASH", env)

    def test_env_omits_sid_when_the_card_has_none(self):
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        (d / "CARD.md").write_text("---\nformat: business-card/0.2\nid: dna_acme0001\n---\n")
        mod.write_env("acme", force=False, npub="npub1acme")
        env = dict(line.split("=", 1) for line in (d / "env").read_text().splitlines() if "=" in line)
        self.assertNotIn("HELIX_SID_ID", env)
        self.assertEqual(env["HELIX_CARD_ID"], "dna_acme0001")

    def test_nsec_is_per_company_never_shared(self):
        mod = load_module(self.companies)
        make_company(self.companies, "acme", SK_A)
        make_company(self.companies, "beta", SK_B)
        mod.write_env("acme", force=False, npub="npub1a")
        mod.write_env("beta", force=False, npub="npub1b")
        a = (Path(self.companies) / "acme/env").read_text()
        b = (Path(self.companies) / "beta/env").read_text()
        nsec_a = [l for l in a.splitlines() if l.startswith("NIPAE_NSEC=")][0]
        nsec_b = [l for l in b.splitlines() if l.startswith("NIPAE_NSEC=")][0]
        self.assertNotEqual(nsec_a, nsec_b)
        self.assertEqual(mod.nsec_of(SK_A), nsec_a.split("=", 1)[1])

    def test_bridge_off_and_invalid_bridge(self):
        mod = load_module(self.companies, bridge="off")
        make_company(self.companies, "acme", SK_A)
        mod.write_env("acme", force=False, npub="npub1a")
        env = (Path(self.companies) / "acme/env").read_text()
        self.assertIn("AGENT_VOICE_HTTP_BRIDGE=off", env)
        bad = load_module(self.companies, bridge="public")
        with self.assertRaises(SystemExit):
            bad.write_env("acme", force=True, npub="npub1a")

    def test_check_reports_names_without_leaking_nsec(self):
        mod = load_module(self.companies)
        make_company(self.companies, "acme", SK_A)
        mod.write_env("acme", force=False, npub="npub1acmetest")
        out = io.StringIO()
        with redirect_stdout(out):
            mod.cmd_check("acme")
        text = out.getvalue()
        self.assertIn("nipae_env=Y", text)
        self.assertIn("bridge=loopback", text)
        self.assertNotIn(mod.nsec_of(SK_A), text)
        self.assertNotIn("test-llm-key", text)

    def test_namespace_uses_card_id_not_slug(self):
        # Agent-Voice interface answer: session_context derives
        # mem/card/<card_id>/ from the CARD id; slug may differ from card_id.
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        (d / "CARD.md").write_text("---\nformat: business-card/0.1\nid: dna_acme99\nversion: 1\n---\n# Acme\n")
        mod.write_env("acme", force=False, npub="npub1acmetest")
        env = (d / "env").read_text()
        self.assertIn("NIPAE_NAMESPACE=mem/card/dna_acme99\n", env)
        self.assertNotIn("NIPAE_NAMESPACE=mem/card/acme\n", env)
        self.assertEqual(mod.card_id_for("acme"), "dna_acme99")

    def test_host_paths_default_and_override(self):
        mod = load_module(self.companies)
        self.assertEqual(mod.VENV_PY, "/opt/agent-voice-venv/bin/python")
        self.assertEqual(mod.AGENT_DIR, "/opt/agent-voice")
        mod2 = load_module(self.companies, extra_env={
            "HELIX_AGENT_VOICE_PY": "/opt/helixmain/venv/bin/python",
            "HELIX_AGENT_VOICE_DIR": "/opt/helixmain/repos/agent-voice",
        })
        self.assertEqual(mod2.VENV_PY, "/opt/helixmain/venv/bin/python")
        self.assertEqual(mod2.AGENT_DIR, "/opt/helixmain/repos/agent-voice")
        os.environ.pop("HELIX_AGENT_VOICE_PY", None)
        os.environ.pop("HELIX_AGENT_VOICE_DIR", None)

    def test_default_registry_keeps_current_endpoint(self):
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        mod.write_env("acme", force=False, npub="npub1acmetest")
        env = dict(line.split("=", 1) for line in (d / "env").read_text().splitlines())
        self.assertEqual(env["LLM_BASE_URL"], "https://api.deepseek.com/v1")
        self.assertEqual(env["LLM_MODEL"], "deepseek-chat")
        self.assertEqual(env["LLM_API_KEY"], "test-llm-key")

    def test_registry_switch_changes_endpoint_without_code_change(self):
        import json as _json
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        os.environ["FAKE_LLM_KEY"] = "other-provider-key"

        def use(base_url: str, model: str) -> None:
            (d / "providers.json").write_text(_json.dumps({
                "schema": "helix.provider-registry/1",
                "tenant": "acme",
                "providers": {
                    "llm": {
                        "adapter": "openai-compat",
                        "base_url": base_url,
                        "model": model,
                        "credential_ref": "env:FAKE_LLM_KEY",
                    }
                },
            }))

        use("https://llm.example.test/v1", "fake-model-9")
        mod.write_env("acme", force=True, npub="npub1acmetest")
        env = (d / "env").read_text()
        self.assertIn("LLM_BASE_URL=https://llm.example.test/v1\n", env)
        self.assertIn("LLM_MODEL=fake-model-9\n", env)
        self.assertIn("LLM_API_KEY=other-provider-key\n", env)
        self.assertNotIn("LLM_BASE_URL=https://api.deepseek.com/v1\n", env)

        use("https://other.example.test/v1", "fake-model-2")
        mod.write_env("acme", force=True, npub="npub1acmetest")
        env = (d / "env").read_text()
        self.assertIn("LLM_BASE_URL=https://other.example.test/v1\n", env)
        self.assertIn("LLM_MODEL=fake-model-2\n", env)
        self.assertNotIn("fake-model-9", env)

    def test_custom_credential_ref_does_not_borrow_another_key(self):
        import json as _json
        mod = load_module(self.companies)
        d = make_company(self.companies, "acme", SK_A)
        (d / "providers.json").write_text(_json.dumps({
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
        os.environ.pop("FAKE_LLM_KEY", None)
        with self.assertRaises(SystemExit):
            mod.write_env("acme", force=True, npub="npub1acmetest")

    def test_namespace_falls_back_to_card_json_then_slug(self):
        import json as _json
        mod = load_module(self.companies)
        d = make_company(self.companies, "beta", SK_B)
        (d / "CARD.md").unlink()
        (d / "card.json").write_text(_json.dumps({"id": "dna_beta7"}))
        self.assertEqual(mod.card_id_for("beta"), "dna_beta7")
        (d / "card.json").unlink()
        self.assertEqual(mod.card_id_for("beta"), "beta")

if __name__ == "__main__":
    unittest.main()
