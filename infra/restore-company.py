#!/usr/bin/env python3
"""Restore a company archive into a target companies root, then prove it.

Usage:
  python3 infra/restore-company.py --archive DIR/helix-<slug>.tar.gz --target-root DIR [--company SLUG] [--overwrite]

Fails closed (named code, nothing written) on a corrupt/missing-member or
cross-company archive, a non-empty target without --overwrite, and a
missing/wrong HELIX_SECRETS_KEY. See docs/backup-and-restore.md.
"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import company_backup  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(company_backup.main(["restore", *sys.argv[1:]]))
