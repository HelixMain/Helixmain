#!/usr/bin/env python3
"""Backup one company (or --all) into a single restorable archive.

Usage:
  python3 infra/backup-company.py --company SLUG --out DIR/helix-<slug>.tar.gz
  python3 infra/backup-company.py --all --out DIR/helix-all.tar.gz

See infra/company_backup.py and docs/backup-and-restore.md.
"""
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
import company_backup  # noqa: E402

if __name__ == "__main__":
    argv = sys.argv[1:]
    if "--company" not in argv and "--all" not in argv:
        print("backup-company: needs --company SLUG or --all (see docs/backup-and-restore.md)", file=sys.stderr)
        raise SystemExit(2)
    raise SystemExit(company_backup.main(["backup", *argv]))
