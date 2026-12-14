"""Tests for the credential sweep itself.

A scanner nobody tested is a scanner that quietly stops finding things. These
cases plant a fake credential in a temp git repo and assert the sweep sees it,
and that a placeholder or a regex pattern is NOT reported as blocking.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCANNER = Path(__file__).resolve().with_name("secret-scan.py")


def run_scanner(root: Path) -> dict:
    # Run the COPY inside the temp tree: the scanner resolves its root from its
    # own location, so running the original would scan this repo instead.
    out = subprocess.run(
        [sys.executable, str(root / "infra" / "secret-scan.py"), "--json"],
        cwd=root,
        capture_output=True,
        text=True,
    )
    return json.loads(out.stdout or "{}")


class SecretScanTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        subprocess.run(["git", "init", "-q"], cwd=self.root, check=True)
        # Point the scanner at THIS repo's logic but the temp tree's files: the
        # scanner resolves ROOT from its own location, so copy it in.
        (self.root / "infra").mkdir()
        (self.root / "infra" / "secret-scan.py").write_text(SCANNER.read_text())

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, rel: str, text: str):
        p = self.root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    def scan(self):
        subprocess.run(["git", "add", "-A"], cwd=self.root, check=True)
        return run_scanner(self.root)

    def test_a_live_looking_key_is_blocking(self):
        # Assembled, never written as one literal: a scan that finds its own test
        # fixtures is a scan nobody can leave on in CI.
        fake = "-".join(["sk", "proj", "AbCdEf0123456789AbCdEf0123"])
        self.write("src/config.ts", f'const key = "{fake}";\n')
        res = self.scan()
        self.assertEqual(res["blocking"], 1)
        finding = res["findings"][0]
        self.assertEqual(finding["kind"], "openai_style_key")
        # The report must redact: a scan artefact never carries the secret.
        self.assertNotIn("AbCdEf0123456789AbCdEf0123", json.dumps(res))

    def test_github_token_and_private_key_header_are_found(self):
        token = "_".join(["ghp", "0123456789abcdefghijABCDEFGHIJ"])
        pem = "-" * 5 + "BEGIN RSA PRIVATE KEY" + "-" * 5
        self.write("scripts/push.sh", f"TOKEN={token}\n")
        self.write("certs/leak.pem", f"{pem}\nMIIE...\n")
        res = self.scan()
        kinds = {f["kind"] for f in res["findings"]}
        self.assertIn("github_token", kinds)
        self.assertIn("private_key_block", kinds)

    def test_a_live_looking_key_inside_a_test_path_is_still_blocking(self):
        """Widening the allow-list must not open a hole.

        The test-path entries exist so a FAKE value is not a finding; they must not
        let a real-looking one through, or "it is only a test file" becomes the
        easiest way to commit a key.
        """
        fake = "-".join(["sk", "proj", "AbCdEf0123456789AbCdEf0123"])
        for i, path in enumerate(("dna-foundry/api/test/x.test.mjs", "infra/test_something.py", "dashboard/test/x.test.mjs", "dna-foundry/mcp/x.test.js")):
            with self.subTest(path=path):
                # One file per case: the temp repo accumulates, so an exact count of 1
                # would pass for the wrong reason on the second and third.
                self.write(path, f'const key = "{fake}"; // case {i}\n')
                res = self.scan()
                blocking_paths = {f["path"] for f in res["findings"] if f["blocking"]}
                self.assertIn(path, blocking_paths, f"{path} let a live-looking key through")

    def test_placeholder_in_a_test_file_is_not_blocking(self):
        self.write("dna-foundry/api/test/x.test.mjs", 'const key = "test-key-placeholder-123";\n')
        # MCP tests sit beside the servers, not in a test/ directory.
        self.write("dna-foundry/mcp/x.test.js", 'const key = "test-key-placeholder-123";\n')
        res = self.scan()
        self.assertEqual(res["blocking"], 0)

    def test_regex_pattern_is_not_reported_as_a_credential(self):
        self.write("infra/rotate.sh", 'm = re.search(r\'api_key = "(sk-[0-9a-fA-F]+)"\', text)\n')
        res = self.scan()
        self.assertEqual(res["blocking"], 0)
        self.assertTrue(any(f["kind"].endswith("_pattern") for f in res["findings"]))

    def test_nostr_secret_is_found(self):
        secret = "nsec1" + "q" * 58
        self.write("infra/env.sample", f"NIPAE_NSEC={secret}\n")
        res = self.scan()
        self.assertTrue(any(f["kind"] == "nostr_secret" for f in res["findings"]))


class ThisRepoIsClean(unittest.TestCase):
    def test_the_real_repo_has_no_blocking_credential_literal(self):
        out = subprocess.run(
            [sys.executable, str(SCANNER), "--json"],
            cwd=SCANNER.parents[1],
            capture_output=True,
            text=True,
        )
        res = json.loads(out.stdout)
        self.assertEqual(res["blocking"], 0, json.dumps([f for f in res["findings"] if f["blocking"]], indent=2))


if __name__ == "__main__":
    unittest.main()
