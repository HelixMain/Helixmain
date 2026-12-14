#!/usr/bin/env python3
"""One health command for the platform data tree (MASTER section 14).

  python3 infra/health-check.py [--company SLUG | --all] [--companies-dir DIR]
          [--secrets-file PATH] [--min-free-mb N] [--format json|text]

Per company: data dir readable, card hash valid (CARD.md frontmatter and
card.json agree with a recomputation), secrets store loadable with
HELIX_SECRETS_KEY, usage ledger readable and self-consistent, provider
registry resolvable for its served roles. Plus disk headroom once.

Statuses are ok / fail / skip. skip is never a pass.
Exit: 0 = every item ok, 1 = any fail, 3 = no fail but something skipped,
2 = usage error. One-line summary is the last text line / `summary` in JSON.
No secret value is ever printed: refs and booleans only.
"""
from __future__ import annotations
import json, os, shutil, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import company_backup as cb  # noqa: E402
import provider_registry as registry  # noqa: E402

DEFAULT_MIN_FREE_MB = 50


def _item(company, name, status, code, detail):
    return {"company": company, "item": name, "status": status, "code": code, "detail": detail}


def check_company(slug: str, root: Path, secrets: Path, *, crypto_hint: bool = True) -> list[dict]:
    items = []
    cdir = root / slug
    if not cdir.is_dir():
        return [_item(slug, "data_dir_readable", "fail", "COMPANY_NOT_FOUND", f"{cdir} does not exist")]
    readable = os.access(cdir, os.R_OK | os.X_OK)
    items.append(_item(slug, "data_dir_readable", "ok" if readable else "fail",
                       None if readable else "DATA_DIR_UNREADABLE",
                       f"{cdir} {'is' if readable else 'is not'} readable"))
    card = None
    try:
        card = cb.verify_card(cdir)
        items.append(_item(slug, "card_hash_valid", "ok", None,
                           f"hash and acting_hash recompute ({card['hash'][:12]}...) and agree with CARD.md/card.json"))
    except cb.BackupError as exc:
        items.append(_item(slug, "card_hash_valid", "fail", exc.code, str(exc)))
    # secrets store (global envelope; checked per company so a bad store is visible per tenant)
    try:
        info = cb.verify_secrets(secrets)
        items.append(_item(slug, "secrets_store_loadable", "ok", None,
                           f"encrypted store decrypts in memory ({info['refs_present']} ref(s)); no value shown"))
    except cb.BackupError as exc:
        items.append(_item(slug, "secrets_store_loadable", "fail", exc.code, str(exc)))
    # ledger
    try:
        ledger = cb.verify_ledger(cdir, slug)
        if ledger["present"]:
            items.append(_item(slug, "ledger_readable", "ok", None,
                               f"{ledger['rows']} row(s) in {ledger['files']} file(s); totals recompute from the ledger"))
        else:
            items.append(_item(slug, "ledger_readable", "skip", "LEDGER_ABSENT",
                               "no usage ledger under this company yet: nothing was checked"))
    except cb.BackupError as exc:
        items.append(_item(slug, "ledger_readable", "fail", exc.code, str(exc)))
    # bindings (reported in detail; a bad signature is a fail)
    if card is not None:
        try:
            b = cb.verify_bindings(cdir, slug, card)
            detail = (f"agent bindings={b['agent_bindings']}, identity bindings={b['identity_bindings']}, "
                      f"signed verified={b['signed_verified']}")
            if b.get("stale_identity_bindings"):
                detail += f"; stale identity bindings: {', '.join(b['stale_identity_bindings'])}"
            items.append(_item(slug, "bindings_verified", "ok", None, detail))
        except cb.BackupError as exc:
            items.append(_item(slug, "bindings_verified", "fail", exc.code, str(exc)))
    else:
        items.append(_item(slug, "bindings_verified", "skip", "CARD_UNVERIFIED",
                           "card did not verify, so bindings were not checked against it"))
    # registry resolvable for its served roles
    try:
        reg = cb.verify_registry(root, slug, secrets)
        roles = ", ".join(f"{r}={v['model']}({v['source']})" for r, v in reg["roles"].items())
        items.append(_item(slug, "registry_resolvable", "ok", None, f"roles resolve: {roles}"))
    except cb.BackupError as exc:
        items.append(_item(slug, "registry_resolvable", "fail", exc.code, str(exc)))
    return items


def disk_item(root: Path, min_free_mb: int) -> dict:
    probe = root if root.exists() else root.parent
    try:
        free = shutil.disk_usage(probe).free
    except OSError as exc:
        return _item(None, "disk_headroom", "fail", "DISK_UNREADABLE", f"cannot stat {probe}: {type(exc).__name__}")
    free_mb = free // (1024 * 1024)
    ok = free_mb >= min_free_mb
    return _item(None, "disk_headroom", "ok" if ok else "fail",
                 None if ok else "DISK_LOW_HEADROOM",
                 f"{free_mb} MB free at {probe} (minimum {min_free_mb} MB)")


def run(slugs, root: Path, secrets: Path, min_free_mb: int) -> dict:
    items: list[dict] = []
    if not slugs:
        items.append(_item(None, "data_dir_readable", "fail", "NO_COMPANIES",
                           f"no companies with card.json under {root}"))
    for slug in slugs:
        items.extend(check_company(slug, root, secrets))
    items.append(disk_item(root, min_free_mb))
    counts = {"ok": 0, "fail": 0, "skip": 0}
    for it in items:
        counts[it["status"]] = counts.get(it["status"], 0) + 1
    overall = "fail" if counts["fail"] else ("incomplete" if counts["skip"] else "ok")
    summary = f"health: overall={overall} ok={counts['ok']} fail={counts['fail']} skip={counts['skip']}"
    return {"schema": "helix.health-check/1", "ok": overall == "ok", "complete": counts["skip"] == 0,
            "overall": overall, "counts": counts, "items": items, "summary": summary}


def _arg(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        return argv[i + 1] if i + 1 < len(argv) else ""
    return default


def main(argv: list[str]) -> int:
    if argv and argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0
    fmt = _arg(argv, "--format", "json")
    if fmt not in ("json", "text"):
        print(json.dumps({"ok": False, "error": f"unknown --format {fmt!r}"}))
        return 2
    known = {"--company", "--all", "--companies-dir", "--secrets-file", "--min-free-mb", "--format"}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--company", "--companies-dir", "--secrets-file", "--min-free-mb", "--format"):
            i += 2
        elif a == "--all":
            i += 1
        else:
            print(json.dumps({"ok": False, "error": f"unknown argument {a}"}))
            return 2
    root = cb.companies_root(_arg(argv, "--companies-dir"))
    secrets = cb.secrets_file(_arg(argv, "--secrets-file"))
    try:
        min_free = int(_arg(argv, "--min-free-mb", os.environ.get("HELIX_HEALTH_MIN_FREE_MB", DEFAULT_MIN_FREE_MB)))
    except ValueError:
        print(json.dumps({"ok": False, "error": "--min-free-mb must be an integer number of MB"}))
        return 2
    company = _arg(argv, "--company")
    if company:
        slugs = [company]
    else:
        slugs = cb.list_company_slugs(root)
    report = run(slugs, root, secrets, min_free)
    if fmt == "text":
        for it in report["items"]:
            print(f"{it['company'] or '-':<24} {it['item']:<24} {it['status']:<5} {it['code'] or '-':<28} {it['detail']}")
        print(report["summary"])
    else:
        print(json.dumps(report, indent=2, default=str))
    return 0 if report["overall"] == "ok" else (3 if report["overall"] == "incomplete" else 1)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
