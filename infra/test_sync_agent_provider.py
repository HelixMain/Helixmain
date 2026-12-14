"""The agent-runtime sync reads references, refuses what it cannot resolve, and is quiet.

`sync-agent-provider.py` is the one place a provider key must exist as a literal,
because the agent runtime's config format has no reference syntax. That makes it the
place where a bug is most expensive, so the properties are pinned:

  - settings.json is read as `key_refs`, resolved at sync time, never assumed literal;
  - an unresolvable reference is a refusal, not an empty `api_key = ""`;
  - a legacy literal `keys` map in settings or a tenant ai.json is refused rather than
    consumed, so a half-migrated host fails loudly instead of working until someone
    copies the file;
  - the config it writes is 0600, and no path prints a key.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPT = REPO_ROOT / "infra" / "sync-agent-provider.py"

SECRET = "sk-test-sync-value-0123456789abcdef"

CONFIG_TEMPLATE = """\
[agents.front]
model_provider = "openai.deepseek"
model = "deepseek-chat"
"""


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.config = self.root / "config.toml"
        self.settings = self.root / "settings.json"
        self.secrets = self.root / "secrets.json"
        self.companies = self.root / "companies"
        self.companies.mkdir()
        self.config.write_text(CONFIG_TEMPLATE)
        os.chmod(self.config, 0o600)

    def tearDown(self):
        self.tmp.cleanup()

    def write_settings(self, doc: dict) -> None:
        self.settings.write_text(json.dumps(doc, indent=2))

    def run_script(self, *args: str, env: dict[str, str] | None = None) -> tuple[int, str, str]:
        full_env = {
            **os.environ,
            "ZEROCLAW_CONFIG": str(self.config),
            "HELIX_SETTINGS_FILE": str(self.settings),
            "HELIX_COMPANIES_DIR": str(self.companies),
            "ZEROCLAW_RESTART": "0",
            **(env or {}),
        }
        out = subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            env=full_env, capture_output=True, text=True,
        )
        return out.returncode, out.stdout, out.stderr

    # ── resolution ──────────────────────────────────────────────────────────

    def test_an_env_reference_is_resolved_into_the_block(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o-mini",
                             "key_refs": {"openai": "env:MY_OPENAI_KEY"}})
        code, out, err = self.run_script(env={"MY_OPENAI_KEY": SECRET})
        self.assertEqual(code, 0, err)
        cfg = self.config.read_text()
        self.assertIn(SECRET, cfg, "the runtime block must carry the resolved value")
        self.assertIn('kind = "openai-compatible"', cfg)
        self.assertNotIn(SECRET, out + err, "a sync must not print the key")
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)

    def test_a_file_reference_with_a_pointer_is_resolved(self):
        self.secrets.write_text(json.dumps({"providers": {"openai": SECRET}}))
        os.chmod(self.secrets, 0o600)
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": f"file:{self.secrets}#providers.openai"}})
        code, out, err = self.run_script()
        self.assertEqual(code, 0, err)
        self.assertIn(SECRET, self.config.read_text())
        self.assertNotIn(SECRET, out + err)

    # ── refusals ────────────────────────────────────────────────────────────

    def test_an_unresolvable_reference_refuses_instead_of_writing_an_empty_key(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": "env:NOT_SET_ANYWHERE"}})
        before = self.config.read_text()
        code, out, err = self.run_script(env={"NOT_SET_ANYWHERE": ""})
        self.assertEqual(code, 1, "an unresolved reference must fail the sync")
        self.assertIn("NOT_SET_ANYWHERE", err)
        self.assertIn("not set", err)
        self.assertEqual(self.config.read_text(), before, "a refused sync must not rewrite the config")
        self.assertNotIn('api_key = ""', self.config.read_text())

    def test_a_vault_reference_is_refused_with_the_reason(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": "vault:helix/acme#openai"}})
        code, _, err = self.run_script()
        self.assertEqual(code, 1)
        self.assertIn("no vault adapter", err)
        self.assertNotIn(SECRET, err)

    def test_a_legacy_literal_in_settings_is_refused(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o", "keys": {"openai": SECRET}})
        code, out, err = self.run_script()
        self.assertEqual(code, 1)
        self.assertIn("migrate-settings-keys.py", err)
        self.assertNotIn(SECRET, out + err)

    def test_a_legacy_literal_in_a_tenant_file_is_refused(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": "env:MY_OPENAI_KEY"}})
        (self.companies / "acme").mkdir()
        (self.companies / "acme" / "ai.json").write_text(
            json.dumps({"provider": "openai", "keys": {"openai": SECRET}})
        )
        code, out, err = self.run_script(env={"MY_OPENAI_KEY": SECRET})
        self.assertEqual(code, 1)
        self.assertIn("companies/acme/ai.json", err)
        self.assertNotIn(SECRET, out + err)

    def test_a_tenant_literal_is_refused_even_without_an_agent_for_that_company(self):
        """The scan is unconditional: no agent block, still a refusal.

        Checking only the companies the config names would leave a literal readable by
        whatever does read that file, and the API already refuses it — so the tenant is
        broken either way. One command fixes it, and no config is half-written first.
        """
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": "env:MY_OPENAI_KEY"}})
        (self.companies / "orphan").mkdir()
        (self.companies / "orphan" / "ai.json").write_text(
            json.dumps({"provider": "openai", "keys": {"openai": SECRET}})
        )
        code, out, err = self.run_script(env={"MY_OPENAI_KEY": SECRET})
        self.assertEqual(code, 1)
        self.assertIn("companies/orphan/ai.json", err)
        self.assertNotIn(SECRET, out + err)
        self.assertEqual(self.config.read_text(), CONFIG_TEMPLATE,
                         "a refused sync writes no provider block")

    def test_a_malformed_reference_names_the_field(self):
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": SECRET}})
        code, _, err = self.run_script()
        self.assertEqual(code, 1)
        self.assertIn("key_refs.openai", err)
        self.assertNotIn(SECRET, err, "the refusal must not quote the literal it refused")

    def test_a_card_with_its_own_reference_gets_its_own_block(self):
        self.secrets.write_text(json.dumps({"providers": {"groq": SECRET}}))
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": "file:" + str(self.secrets) + "#providers.missing"}})
        # account key resolves through a second pointer, card key through groq
        self.secrets.write_text(json.dumps({"providers": {"openai": SECRET, "groq": SECRET + "-groq"}}))
        self.write_settings({"provider": "openai", "model": "gpt-4o",
                             "key_refs": {"openai": f"file:{self.secrets}#providers.openai"}})
        self.config.write_text(CONFIG_TEMPLATE + '\n[agents.acme]\nmodel_provider = "openai.deepseek"\nmodel = "x"\n')
        (self.companies / "acme").mkdir()
        (self.companies / "acme" / "ai.json").write_text(json.dumps({
            "provider": "groq", "model": "llama-3.3-70b-versatile",
            "key_refs": {"groq": f"file:{self.secrets}#providers.groq"},
        }))
        code, out, err = self.run_script()
        self.assertEqual(code, 0, err)
        cfg = self.config.read_text()
        self.assertIn("helix_llm_acme", cfg, "the card's own provider needs its own block")
        self.assertIn(SECRET + "-groq", cfg)
        self.assertNotIn(SECRET + "-groq", out + err)

    # ── parity with the TypeScript resolver ─────────────────────────────────

    def test_the_python_grammar_matches_the_typescript_one(self):
        """Both readers accept and refuse the same strings, via the parser itself.

        The two parsers are deliberately separate implementations (one runs in the
        API, one in a systemd unit), so the risk is drift rather than duplication.
        An earlier version of this test only checked that the scheme names were in a
        tuple, which is why a looser Python grammar passed while `env:lower` and
        `file:../x` were refused next door: it never called the parser.
        """
        sync = self.load_script()

        accepted = {
            "env:OPENAI_API_KEY": ("env", "OPENAI_API_KEY"),
            "file:/etc/helix/secrets.json#providers.openai": (
                "file", "/etc/helix/secrets.json#providers.openai"),
            "file:/run/secrets/openai": ("file", "/run/secrets/openai"),
            "vault:helix/acme#openai": ("vault", "helix/acme#openai"),
            "kms:alias/openai": ("kms", "alias/openai"),
        }
        for ref, expected in accepted.items():
            with self.subTest(ref=ref):
                self.assertEqual(sync.parse_ref(ref, "key_refs.openai"), expected)

        refused = ["sk-test-plain", "OPENAI_API_KEY", "env:lower", "env:",
                   "vault:item", "kms:", "file:relative/key", "file:/etc/../passwd"]
        for ref in refused:
            with self.subTest(ref=ref):
                with self.assertRaises(SystemExit) as ctx:
                    sync.parse_ref(ref, "key_refs.openai")
                self.assertEqual(ctx.exception.code, 1)
                message = ctx.exception.output
                self.assertIn("key_refs.openai", message,
                              "a refusal must name the field it refused")
                if not ref.startswith(("env:", "vault:", "kms:", "file:")):
                    self.assertNotIn(ref, message,
                                     "a refusal must not echo the literal it refused")

    def load_script(self):
        """Import the script and make `die` raise with its message attached."""
        spec = importlib.util.spec_from_file_location("sync", SCRIPT)
        sync = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(sync)

        def die(msg: str):
            exc = SystemExit(1)
            exc.output = msg
            raise exc

        sync.die = die
        return sync


if __name__ == "__main__":
    unittest.main()
