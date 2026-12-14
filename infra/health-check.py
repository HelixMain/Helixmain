#!/usr/bin/env python3
"""One health command for the platform data tree (MASTER section 14).

  python3 infra/health-check.py [--company SLUG | --all] [--companies-dir DIR]
          [--secrets-file PATH] [--min-free-mb N] [--format json|text]

With --platform, platform-level tri-state items are added: API reachable,
gatekeeper reachable, audit ledger chain verifies (storage is the disk
item, ledger is the per-company usage ledger). Unreachable services are
`skip` in dev/staging and `fail` when HELIX_ENVIRONMENT=prod — a health
check must never call an absent service "ok".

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
import hashlib, json, os, shutil, sys, urllib.error, urllib.request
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



def _reachable(url: str, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return True, f"{url} answered HTTP {r.status}"
    except urllib.error.HTTPError as exc:
        return True, f"{url} answered HTTP {exc.code} (server reachable)"
    except Exception as exc:
        return False, f"{url} did not answer ({type(exc).__name__})"


def _service_item(name: str, url: str, down_code: str) -> dict:
    ok, detail = _reachable(url)
    if ok:
        return _item(None, name, "ok", None, detail)
    if (os.environ.get("HELIX_ENVIRONMENT") or "").strip().lower() == "prod":
        return _item(None, name, "fail", down_code, detail + "; HELIX_ENVIRONMENT=prod, so unreachable is a failure")
    return _item(None, name, "skip", down_code, detail + "; not probed as a failure outside prod")


_AUDIT_ACTOR_KEYS = ("tenant", "level", "via", "tokenId", "fingerprint")
_AUDIT_BODY_KEYS = ("seq", "id", "ts", "actor", "action", "decision", "reason",
                    "scope", "route", "receiptId", "prevHash")


def verify_audit_chain(audit_path: Path) -> dict:
    """Mirror of the API auditLog chain (services/auditLog.ts): body is the
    compact JSON of the entry without `hash`, in the writer's key order;
    hash = sha256(prevHash + body). Segments (.1, .2, …) are read oldest
    first, matching the backup rotation."""
    segments = []
    for i in range(64, 0, -1):
        seg = Path(f"{audit_path}.{i}")
        if seg.is_file():
            segments.append(seg)
    if audit_path.is_file():
        segments.append(audit_path)
    if not segments:
        return {"present": False, "entries": 0}
    entries = []
    for seg in segments:
        for line in seg.read_text().splitlines():
            if line.strip():
                entries.append(json.loads(line))
    prev = entries[0].get("prevHash") if entries else None
    for idx, e in enumerate(entries):
        if e.get("prevHash") != prev:
            raise ValueError(f"audit chain break at entry {idx + 1}")
        body = {k: e.get(k) for k in _AUDIT_BODY_KEYS}
        body["actor"] = {k: (e.get("actor") or {}).get(k) for k in _AUDIT_ACTOR_KEYS}
        raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
        expect = hashlib.sha256((prev + raw).encode()).hexdigest()
        if expect != e.get("hash"):
            raise ValueError(f"audit hash mismatch at entry {idx + 1}")
        prev = e["hash"]
    return {"present": True, "entries": len(entries)}


def platform_items() -> list[dict]:
    items = []
    api_url = os.environ.get("HELIX_HEALTH_API_URL") or "http://127.0.0.1:3101/health"
    gk_url = os.environ.get("HELIX_HEALTH_GATEKEEPER_URL") or "http://127.0.0.1:9100/held"
    items.append(_service_item("api_reachable", api_url, "API_UNREACHABLE"))
    items.append(_service_item("gatekeeper_reachable", gk_url, "GATEKEEPER_UNREACHABLE"))
    audit_path = Path(os.environ.get("HELIX_AUDIT_PATH") or "/etc/helix/audit.jsonl")
    try:
        audit = verify_audit_chain(audit_path)
        if audit["present"]:
            items.append(_item(None, "audit_ledger_chain", "ok", None,
                               f"{audit['entries']} entr(ies) across segment(s) verify end-to-end (hashes only, no values shown)"))
        else:
            items.append(_item(None, "audit_ledger_chain", "skip", "AUDIT_ABSENT",
                               f"no audit ledger at {audit_path} (or segments): nothing was checked"))
    except Exception as exc:
        items.append(_item(None, "audit_ledger_chain", "fail", "AUDIT_CHAIN_BROKEN", str(exc)))
    return items

def run(slugs, root: Path, secrets: Path, min_free_mb: int, include_platform: bool = False) -> dict:
    items: list[dict] = []
    if not slugs:
        items.append(_item(None, "data_dir_readable", "fail", "NO_COMPANIES",
                           f"no companies with card.json under {root}"))
    for slug in slugs:
        items.extend(check_company(slug, root, secrets))
    items.append(disk_item(root, min_free_mb))
    if include_platform:
        items.extend(platform_items())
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
    known = {"--company", "--all", "--companies-dir", "--secrets-file", "--min-free-mb", "--format", "--platform"}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--company", "--companies-dir", "--secrets-file", "--min-free-mb", "--format"):
            i += 2
        elif a in ("--all", "--platform"):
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
    report = run(slugs, root, secrets, min_free, include_platform="--platform" in argv)
    if fmt == "text":
        for it in report["items"]:
            print(f"{it['company'] or '-':<24} {it['item']:<24} {it['status']:<5} {it['code'] or '-':<28} {it['detail']}")
        print(report["summary"])
    else:
        print(json.dumps(report, indent=2, default=str))
    return 0 if report["overall"] == "ok" else (3 if report["overall"] == "incomplete" else 1)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
