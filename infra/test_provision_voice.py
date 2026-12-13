# provision-voice regression tests (P1-8/P1-11): protected per-company
# minipae memory env + explicit loopback/off HTTP bridge decision.
from __future__ import annotations
import importlib.util, io, os, sys, tempfile, unittest
from contextlib import redirect_stdout
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("provision-voice.py")
SK_A = "11" * 32
SK_B = "22" * 32

def load_module(companies: str, bridge: str | None = None):
    os.environ["HELIX_COMPANIES"] = companies
    os.environ["HELIX_STATE_ROOT"] = companies + "-state"
    os.environ["DEEPSEEK_API_KEY"] = "test-llm-key"
    if bridge is None:
        os.environ.pop("HELIX_VOICE_BRIDGE", None)
    else:
        os.environ["HELIX_VOICE_BRIDGE"] = bridge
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
