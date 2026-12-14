"""The per-company Ed25519 identity key, provisioned once and never leaked.

This key signs binding records and invite tokens, so the tests that matter are
about what must NOT happen as much as what must:

- a provisioned company ends up with a 0600 key and a public sidecar;
- a second run reuses the same key (a rotated identity silently invalidates every
  published binding);
- a 0644 key is refused rather than used, because "the mode looked wrong but the
  deployment came up" is how a private key ends up in a backup;
- the private bytes never appear in the env file, which is the file handed to the
  runtime and readable by anything that can read a process environment.

openssl is required to mint a key; these tests skip cleanly without it.
"""
from __future__ import annotations

import importlib.util
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).with_name("provision-voice.py")
SK = "11" * 32


def have_openssl() -> bool:
    try:
        return subprocess.run(["openssl", "version"], capture_output=True, check=False).returncode == 0
    except OSError:
        return False


def load_module(companies: str, identity_dir: str):
    os.environ["HELIX_COMPANIES"] = companies
    os.environ["HELIX_STATE_ROOT"] = companies + "-state"
    os.environ["HELIX_IDENTITY_KEY_DIR"] = identity_dir
    os.environ["HELIX_SYSTEMD_DIR"] = companies + "-units"
    os.environ["DEEPSEEK_API_KEY"] = "test-llm-key"
    os.environ["HELIX_PROVIDER_REGISTRY"] = ""
    for name in ("HELIX_PROVIDER_REGISTRY_DEFAULTS", "HELIX_MINIPAE_DIR", "FAKE_LLM_KEY"):
        os.environ.pop(name, None)
    spec = importlib.util.spec_from_file_location("provision_voice_idkey", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def make_company(companies: str, slug: str) -> Path:
    d = Path(companies) / slug
    d.mkdir(parents=True)
    (d / "seckey").write_text(SK + "\n")
    (d / "CARD.md").write_text("---\nformat: business-card/0.2\nid: dna_test_company\n---\n")
    return d


@unittest.skipUnless(have_openssl(), "openssl not available to mint an Ed25519 key")
class IdentityKeyProvisioningTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.companies = os.path.join(self.tmp.name, "companies")
        os.makedirs(self.companies)
        self.idir = os.path.join(self.tmp.name, "identity")
        self.mod = load_module(self.companies, self.idir)
        self.dir = make_company(self.companies, "acme")

    def tearDown(self):
        for name in ("HELIX_IDENTITY_KEY_DIR", "HELIX_COMPANIES", "HELIX_STATE_ROOT", "HELIX_SYSTEMD_DIR"):
            os.environ.pop(name, None)
        self.tmp.cleanup()

    def test_first_provision_mints_a_0600_key_and_a_public_sidecar(self):
        out = self.mod.ensure_identity_key("acme")
        key = Path(out["key_path"])
        pub = Path(out["pub_path"])
        self.assertTrue(key.is_file())
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)
        self.assertIn("PRIVATE KEY", key.read_text(), "must be a real PKCS8 PEM key")
        self.assertEqual(out["created"], "yes")

        self.assertTrue(pub.is_file())
        self.assertEqual(stat.S_IMODE(pub.stat().st_mode), 0o644)
        self.assertRegex(pub.read_text().strip(), r"^[0-9a-f]{64}$")
        # The sidecar and the key agree, derived by two different calls.
        self.assertEqual(pub.read_text().strip(), self.mod.identity_pubkey_hex(str(key)))

    def test_identity_dir_is_not_world_readable(self):
        self.mod.ensure_identity_key("acme")
        mode = stat.S_IMODE(os.stat(self.idir).st_mode)
        self.assertFalse(mode & 0o007, f"identity dir mode {oct(mode)} is world-accessible")

    def test_second_provision_reuses_the_same_key(self):
        first = self.mod.ensure_identity_key("acme")
        before = Path(first["key_path"]).read_bytes()
        before_mtime = os.stat(first["key_path"]).st_mtime_ns
        second = self.mod.ensure_identity_key("acme")
        self.assertEqual(second["created"], "no")
        self.assertEqual(Path(second["key_path"]).read_bytes(), before, "the key was overwritten")
        self.assertEqual(os.stat(second["key_path"]).st_mtime_ns, before_mtime)
        self.assertEqual(second["pubkey"], first["pubkey"], "the public key moved on reuse")

    def test_a_world_readable_key_is_refused(self):
        out = self.mod.ensure_identity_key("acme")
        os.chmod(out["key_path"], 0o644)
        with self.assertRaises(SystemExit) as ctx:
            self.mod.ensure_identity_key("acme")
        self.assertEqual(ctx.exception.code, 1)

    def test_a_group_readable_key_is_refused(self):
        out = self.mod.ensure_identity_key("acme")
        os.chmod(out["key_path"], 0o640)
        with self.assertRaises(SystemExit):
            self.mod.ensure_identity_key("acme")

    def test_a_symlinked_key_is_refused(self):
        self.mod.ensure_identity_key("acme")
        real = Path(self.idir) / "elsewhere.key"
        real.write_text("not ours")
        target = Path(self.mod.identity_key_path("acme"))
        target.unlink()
        target.symlink_to(real)
        with self.assertRaises(SystemExit):
            self.mod.ensure_identity_key("acme")

    def test_provisioned_env_references_the_key_and_never_contains_it(self):
        out = self.mod.ensure_identity_key("acme")
        self.mod.write_env("acme", force=True)
        env = (self.dir / "env").read_text()
        self.assertIn(f"HELIX_IDENTITY_KEY={out['key_path']}", env)
        self.assertIn(f"HELIX_IDENTITY_PUBKEY_FILE={out['pub_path']}", env)
        # The env file is read by the runtime; the private bytes must not be in it.
        self.assertNotIn("PRIVATE KEY", env)
        self.assertNotIn(Path(out["key_path"]).read_text().strip().splitlines()[1], env)
        self.assertEqual(stat.S_IMODE(os.stat(self.dir / "env").st_mode), 0o600)

    def test_env_has_no_identity_lines_before_a_key_exists(self):
        self.mod.write_env("acme", force=True)
        env = (self.dir / "env").read_text()
        self.assertNotIn("HELIX_IDENTITY_KEY=", env)

    def test_check_reports_the_key_and_flags_a_bad_mode(self):
        import io
        from contextlib import redirect_stdout

        self.mod.ensure_identity_key("acme")
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.mod.cmd_check("acme")
        self.assertIn("idkey=Y", buf.getvalue())

        os.chmod(self.mod.identity_key_path("acme"), 0o644)
        buf = io.StringIO()
        with redirect_stdout(buf):
            self.mod.cmd_check("acme")
        self.assertIn("idkey=BAD-MODE", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
