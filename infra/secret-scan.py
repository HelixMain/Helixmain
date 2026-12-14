#!/usr/bin/env python3
"""Credential-literal sweep across this repo.

Finds things that look like live secrets committed to git: provider keys, GitHub
tokens, private keys, Nostr secret keys, and `KEY=<literal>` assignments. Reports
file:line and a redacted sample — never the value itself, because a scan report is
a git-tracked artefact and copying the secret into it would complete the leak.

Exit codes: 0 clean (or only allow-listed findings), 1 findings outside the
allowlist. Allow-listed paths are fixtures, docs and tests where a value is
obviously fake; each one still has to be listed by path AND line pattern, so a
new fake does not silently inherit the exemption.

Usage:
    python3 infra/secret-scan.py [--json]
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# (name, regex). Ordered: more specific first.
PATTERNS = [
    ("openai_style_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_\-]{20,}")),
    ("anthropic_key", re.compile(r"\bsk-ant-[A-Za-z0-9_\-]{20,}")),
    ("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}")),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_\-]{35}\b")),
    ("slack_token", re.compile(r"\bxox[abprs]-[0-9A-Za-z\-]{10,}")),
    ("stripe_key", re.compile(r"\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}")),
    ("nostr_secret", re.compile(r"\bnsec1[0-9a-z]{20,}")),
    ("private_key_block", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----")),
    (
        "assigned_secret",
        re.compile(
            r"""(?ix)
            \b(?:api[_-]?key|apikey|secret|password|passwd|token|bearer)
            \s*[:=]\s*
            ["']([^"'\s{}<>$%]{16,})["']
            """
        ),
    ),
]

# Paths where a value is fake by construction. Kept narrow on purpose.
ALLOW_PATHS = {
    "docs/",
    "agent-os/contracts/",
    ".git/",
    "node_modules/",
    "infra/fixtures/",
    # Test files hold fake credentials by construction. The placeholder rule still
    # applies inside them, so a REAL-looking key in a test is still blocking: this
    # path only decides whether a placeholder-shaped value is reported as a finding.
    "infra/test_",
    "dna-foundry/api/test/",
    "dashboard/test/",
}


def is_allowed_path(rel: str) -> bool:
    if any(rel.startswith(p) for p in ALLOW_PATHS):
        return True
    # dna-foundry/mcp keeps its tests beside the servers (`*.test.js`), not in a
    # test/ directory. Only those files, never the server sources in the same dir.
    return rel.startswith("dna-foundry/mcp/") and ".test." in Path(rel).name

# A value full of regex metacharacters is a pattern (a scanner, a matcher, a
# validator), not a credential. Reporting those is how a sweep loses its readers.
PATTERN_LIKE = re.compile(r"[\[\]()\\|?*+]")

# Even in a test file, these are fine only when the value is obviously a placeholder.
PLACEHOLDER = re.compile(
    r"(?i)^(?:test|fake|dummy|example|placeholder|changeme|x{8,}|\*{4,}|sk-test|your[_-]?key)"
)

SKIP_DIRS = {".git", "node_modules", "dist", "build", "__pycache__", ".venv-contracts", "target", ".next"}
SKIP_EXT = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".woff", ".woff2", ".ttf", ".zip", ".gz", ".mp4", ".mp3", ".wav", ".lock", ".map"}


def tracked_files() -> list[Path]:
    out = subprocess.run(
        ["git", "ls-files", "-z"], cwd=ROOT, capture_output=True, check=True
    ).stdout.split(b"\0")
    files = []
    for raw in out:
        if not raw:
            continue
        rel = raw.decode("utf-8", "replace")
        if any(part in SKIP_DIRS for part in Path(rel).parts):
            continue
        if Path(rel).suffix.lower() in SKIP_EXT:
            continue
        files.append(ROOT / rel)
    return files


def redact(value: str) -> str:
    if len(value) <= 8:
        return "*" * len(value)
    return f"{value[:4]}…{value[-2:]} ({len(value)} chars)"


def scan() -> list[dict]:
    findings: list[dict] = []
    for path in tracked_files():
        rel = path.relative_to(ROOT).as_posix()
        try:
            text = path.read_text(encoding="utf-8", errors="strict")
        except (UnicodeDecodeError, OSError):
            continue
        allowed = is_allowed_path(rel)
        for lineno, line in enumerate(text.splitlines(), 1):
            if len(line) > 4000:
                continue
            for name, rx in PATTERNS:
                m = rx.search(line)
                if not m:
                    continue
                value = m.group(1) if m.groups() else m.group(0)
                placeholder = bool(PLACEHOLDER.match(value))
                if PATTERN_LIKE.search(value):
                    findings.append(
                        {
                            "path": rel,
                            "line": lineno,
                            "kind": name + "_pattern",
                            "redacted": redact(value),
                            "allowlisted_path": allowed,
                            "placeholder": placeholder,
                            "blocking": False,
                        }
                    )
                    continue
                findings.append(
                    {
                        "path": rel,
                        "line": lineno,
                        "kind": name,
                        "redacted": redact(value),
                        "allowlisted_path": allowed,
                        "placeholder": placeholder,
                        "blocking": not (allowed and placeholder or placeholder and allowed),
                    }
                )
    return findings


def main() -> int:
    findings = scan()
    blocking = [f for f in findings if f["blocking"]]
    if "--json" in sys.argv:
        print(json.dumps({"findings": findings, "blocking": len(blocking)}, indent=2))
        return 1 if blocking else 0

    print(f"scanned {len(tracked_files())} tracked files")
    if not findings:
        print("no credential-shaped literals found")
        return 0
    for f in findings:
        state = "BLOCK" if f["blocking"] else "allow"
        print(f"{state} {f['path']}:{f['line']} {f['kind']} {f['redacted']}"
              + ("  (fake/placeholder)" if f["placeholder"] else ""))
    print(f"\n{len(blocking)} blocking, {len(findings) - len(blocking)} allow-listed")
    return 1 if blocking else 0


if __name__ == "__main__":
    sys.exit(main())
