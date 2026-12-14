"""The contract index must match the files it indexes.

An index that lists a file that does not exist, or misses a contract that is
cross-repo, is worse than no index: it is a confident answer that is wrong. So
these tests read `agent-os/contracts/CONTRACTS.md` and the directory itself, and
compare.

What is checked:

- every path named in the index exists;
- every cross-repo JSON contract on disk appears in the index (coverage, so a new
  contract cannot slip in unrecorded);
- every file with a version marker has that marker in its row, and every file the
  index calls unversioned really has none;
- every cross-repo row names a consumer, because "consumed by nobody" means it is
  not a cross-repo contract.
"""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
CONTRACTS = REPO_ROOT / "agent-os" / "contracts"
INDEX = CONTRACTS / "CONTRACTS.md"

# The three prefixes a cross-repo JSON contract uses for its id, plus the one
# registry-shaped id that predates them.
def _resolve(rel: str) -> Path:
    """A path in the index is either repo-relative or relative to this directory."""
    if rel.startswith(("agent-os/", "docs/", "infra/", "dna-foundry/")):
        return REPO_ROOT / rel
    return CONTRACTS / rel


CROSS_REPO_ID = re.compile(r"^https://helixmain\.ai/contracts/|^helix\.[a-z-]+/\d+$")


def table_rows(text: str, heading: str) -> list[list[str]]:
    """Rows of the first markdown table under `heading`, minus header and rule.

    Stops at the next `## ` heading: a table reader that runs to the end of the file
    silently returns every later table too, which is how a test passes while checking
    the wrong rows.
    """
    start = text.index(heading)
    rest = text[start + len(heading):]
    end = rest.find("\n## ")
    block = rest if end == -1 else rest[:end]
    lines = [ln for ln in block.splitlines() if ln.startswith("|")]
    rows = []
    for line in lines[1:]:
        if set(line.replace("|", "").strip()) <= {"-", " "}:
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        rows.append(cells)
    return rows


class ContractsIndexTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.text = INDEX.read_text()
        cls.rows = table_rows(cls.text, "## Cross-repo contracts")
        cls.internal = table_rows(cls.text, "## Not cross-repo")

    def test_the_index_exists(self):
        self.assertTrue(INDEX.is_file(), "agent-os/contracts/CONTRACTS.md is the durable record")
        self.assertIn("## Cross-repo contracts", self.text)
        self.assertIn("## Amendments, newest first", self.text)

    def test_every_listed_file_exists(self):
        missing = sorted({str(p) for p in self._declared() if not p.exists()})
        self.assertEqual(missing, [], f"index names files that do not exist: {missing}")

    def _declared(self) -> set[Path]:
        """Every file the two tables name, as a path on disk.

        Only table cells are read, because prose legitimately mentions things that
        are not paths (`CARD.md`, `openbot-*.json`) and a test that fails on
        documentation is a test people turn off.
        """
        out: set[Path] = set()
        for row in self.rows:
            for token in re.findall(r"`([^`]+)`", row[1]):
                if "*" in token:
                    continue
                out.add(_resolve(token))
        for row in self.internal:
            for token in re.findall(r"`([^`]+)`", row[0]):
                if "*" in token:
                    continue
                out.add(_resolve(token))
        return out

    def test_every_cross_repo_contract_on_disk_is_listed(self):
        listed = self._declared()
        on_disk = set()
        for path in CONTRACTS.glob("*.json"):
            try:
                doc = json.loads(path.read_text())
            except json.JSONDecodeError:
                continue
            ident = doc.get("$id") or ""
            if isinstance(ident, str) and CROSS_REPO_ID.match(ident):
                on_disk.add(path)
        missing = sorted(on_disk - listed)
        self.assertEqual(
            missing,
            [],
            "a cross-repo contract is on disk but not in the index: " + ", ".join(missing),
        )

    def test_a_version_marker_in_the_file_appears_in_the_index(self):
        for row in self.rows:
            contract, files, version = row[0], row[1], row[2]
            for rel in re.findall(r"`([^`]+\.json)`", files):
                path = REPO_ROOT / rel
                if not path.is_file():
                    continue
                doc = json.loads(path.read_text())
                marker = doc.get("$id") if isinstance(doc.get("$id"), str) and doc["$id"].startswith("helix.") else None
                marker = marker or doc.get("properties", {}).get("schema", {}).get("const")
                if isinstance(marker, str) and marker.startswith("helix."):
                    with self.subTest(contract=contract, file=rel):
                        self.assertIn(marker, version, f"{rel} declares {marker}, the index says {version}")

    def test_an_unversioned_claim_is_true(self):
        for row in self.rows:
            contract, files, version = row[0], row[1], row[2]
            if "unversioned" not in version and "no marker" not in version:
                continue
            for rel in re.findall(r"`([^`]+\.json)`", files):
                path = REPO_ROOT / rel
                if not path.is_file():
                    continue
                raw = path.read_text()
                with self.subTest(contract=contract, file=rel):
                    # A `schema: {const: helix.*}` in the DATA shape is a version marker.
                    self.assertNotIn('"helix.', raw, f"{rel} does appear to carry a version marker")

    def test_every_cross_repo_row_names_a_consumer(self):
        self.assertGreaterEqual(len(self.rows), 5, "the index must list the published contracts")
        for row in self.rows:
            with self.subTest(contract=row[0]):
                self.assertEqual(len(row), 5, f"row malformed: {row}")
                consumers = row[3]
                self.assertTrue(consumers and consumers not in {"-", "—"}, "no consumer named")
                self.assertNotEqual(consumers.lower(), "omo", "OMO-only is not cross-repo; list it as internal")

    def test_the_amendments_log_is_dated_and_committed(self):
        rows = table_rows(self.text, "## Amendments, newest first")
        self.assertGreaterEqual(len(rows), 5)
        for row in rows:
            with self.subTest(amendment=row[0]):
                self.assertRegex(row[0], r"^\d{4}-\d{2}-\d{2}$", "each amendment is dated")
                self.assertRegex(row[1], r"^`[0-9a-f]{7,}`$", "each amendment names a commit")

    def test_the_deliberate_decisions_are_recorded(self):
        for phrase in ("No per-aspect memory scope", "Unknown roles are carried"):
            self.assertIn(phrase, self.text)
        registry_doc = (CONTRACTS / "provider-registry.md").read_text()
        self.assertIn("document-level by decision", registry_doc)
        self.assertIn("per-aspect memory scope", registry_doc)


if __name__ == "__main__":
    unittest.main()
