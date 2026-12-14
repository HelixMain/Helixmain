"""Encrypted secret store: round-trip, fail-closed cases, no plaintext fallback."""
import base64, importlib.util, json, os, stat, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "infra"))
try:
    import encrypt_secrets as es  # noqa - module name has a hyphen, loaded below
except Exception:
    spec = importlib.util.spec_from_file_location("encrypt_secrets", ROOT / "infra" / "encrypt-secrets.py")
    es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
import provider_registry as pr

SECRET = "sk-encrypt-secrets-test-value"
REF = "secret://llm/deepseek#api_key"
KEY = "ab" * 32

class EncryptedSecretsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.enc = root / "secrets.enc.json"
        self.plain = root / "secrets.json"
        self.plain.write_text(json.dumps({REF: SECRET}))
        self._env = {k: os.environ.get(k) for k in ("HELIX_SECRETS_KEY", "HELIX_SECRETS_ENC_FILE", "HELIX_SECRETS_FILE")}
        os.environ["HELIX_SECRETS_KEY"] = KEY
        os.environ["HELIX_SECRETS_ENC_FILE"] = str(self.enc)
        os.environ["HELIX_SECRETS_FILE"] = str(self.plain)
    def tearDown(self):
        for k, v in self._env.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()
    def _require_crypto(self):
        try: import cryptography  # noqa
        except ImportError: self.skipTest("cryptography not installed")
    def test_round_trip_and_no_value_on_disk(self):
        self._require_crypto()
        es.write_encrypted({REF: SECRET}, self.enc, es.master_key())
        self.assertNotIn(SECRET, self.enc.read_text())
        self.assertEqual(pr.lookup_ref(REF), SECRET)
        self.assertEqual(stat.S_IMODE(self.enc.stat().st_mode), 0o600)
    def test_missing_and_wrong_key_fail_closed(self):
        self._require_crypto()
        es.write_encrypted({REF: SECRET}, self.enc, es.master_key())
        os.environ.pop("HELIX_SECRETS_KEY")
        self.assertEqual(pr.lookup_ref(REF), "")
        os.environ["HELIX_SECRETS_KEY"] = "cd" * 32
        self.assertEqual(pr.lookup_ref(REF), "")
    def test_tampered_refused(self):
        self._require_crypto()
        es.write_encrypted({REF: SECRET}, self.enc, es.master_key())
        env = json.loads(self.enc.read_text()); env["ciphertext"] = base64.b64encode(b"tamperedtampered").decode()
        self.enc.write_text(json.dumps(env))
        self.assertEqual(pr.lookup_ref(REF), "")
    def test_plaintext_legacy_never_read(self):
        self.assertEqual(pr.lookup_ref(REF), "")
    def test_ensure_key_idempotent_0600(self):
        env_file = Path(self.tmp.name) / "secrets.env"
        self.assertEqual(es.ensure_key(env_file), "created")
        first = env_file.read_text()
        self.assertEqual(es.ensure_key(env_file), "reused")
        self.assertEqual(env_file.read_text(), first)
        self.assertEqual(stat.S_IMODE(env_file.stat().st_mode), 0o600)
        self.assertNotIn(SECRET, first)

if __name__ == "__main__":
    unittest.main()
