#!/usr/bin/env python3
"""Per-company backup, restore and verification (MASTER section 14).

  backup  --company SLUG --out ARCHIVE.tar.gz [--companies-dir DIR]
          [--secrets-file PATH] [--sid-cards-dir DIR]
  backup  --all --out ARCHIVE.tar.gz [--companies-dir DIR] ...
  restore --archive ARCHIVE.tar.gz --target-root DIR [--company SLUG]
          [--overwrite] [--bindings-dir DIR]
  verify  --archive ARCHIVE.tar.gz

Archive layout (one gzip tar):
  manifest.json
  secrets.enc.json                 only when a store existed at backup time
  companies/<slug>/CARD.md, card.json, providers.json, ai.json,
  companies/<slug>/agent-bindings/<id>.json,
  companies/<slug>/usage/<YYYY-MM>.jsonl|refusals.jsonl|overflow.jsonl,
  companies/<slug>/call-budget/<key>.json,
  companies/<slug>/identity-bindings.json   signed voice bindings, if present

Allowlist only: files not listed (api-keys.json, env/key material) are
never copied. The master key is never copied; the encrypted envelope is
copied as-is and only decrypted in memory at restore/health time.
"""
from __future__ import annotations
import contextlib, hashlib, io, json, math, os, re, shutil, sys, tarfile, tempfile, time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import provider_registry as registry  # noqa: E402

SCHEMA = "helix.company-backup/1"
# Archive layout version: 1 = per-company only (pre-2026-12-14 archives,
# recognised by the ABSENCE of layout_version); 2 = adds the platform
# section (accounts, audit segments, settings, metering file, registry).
LAYOUT_VERSION = 2
# Always excluded, recorded in every manifest: literal credential files.
# The master key is never in any archive; these are excluded for the same
# reason — they ARE secrets, and refs are what backup carries.
PLATFORM_EXCLUDED_ALWAYS = ("operator-keys", "session-secret", "master-key")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
ACTING_KEYS = ("identity", "voice", "offerings", "operations", "policies", "handoff", "knowledge")
REQUIRED_COMPANY_MEMBERS = ("CARD.md", "card.json")
EXCLUDED_NAMES = ("api-keys.json", "env", "identity", "session-secret")
RAW_SECRET_RE = re.compile(r"(sk-[A-Za-z0-9]|nsec1|-----BEGIN|ghp_[A-Za-z0-9]{10,})")
FORBIDDEN_JSON_KEYS = {"api_key", "apikey", "apiKey", "secret", "password", "passwd",
                       "private_key", "access_token", "keys", "nsec", "seckey"}


class BackupError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


def _fail(code: str, msg: str):
    raise BackupError(code, msg)


def valid_slug(slug: str) -> bool:
    return bool(SLUG_RE.fullmatch(slug or ""))


def companies_root(explicit: str | Path | None = None) -> Path:
    if explicit:
        return Path(explicit)
    return registry.companies_dir()


def secrets_file(explicit: str | Path | None = None) -> Path:
    if explicit:
        return Path(explicit)
    p = registry.secrets_path()
    return p if p is not None else Path("/etc/helix/secrets.enc.json")


def sid_cards_dir(explicit: str | Path | None = None) -> Path:
    if explicit:
        return Path(explicit)
    raw = os.environ.get("HELIX_SID_CARDS_DIR", "").strip()
    return Path(raw) if raw else Path("/etc/helix/telephony/sid_cards")


# ---------- canonical card hashing (mirrors compiler/src/business-md.ts) ----------

def _prune(v: Any) -> Any:
    if isinstance(v, list):
        return [_prune(x) for x in v]
    if isinstance(v, dict):
        out = {}
        for k, pv0 in v.items():
            pv = _prune(pv0)
            if isinstance(pv, list) and len(pv) == 0:
                continue
            if isinstance(pv, dict) and len(pv) == 0:
                continue
            out[k] = pv
        return out
    return v


def _canon(v: Any) -> str:
    v = _prune(v)
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, str):
        return json.dumps(v, ensure_ascii=True)
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        if not math.isfinite(v):
            raise ValueError("non-finite number in card")
        if v.is_integer() and abs(v) < 1e21:
            return str(int(v))
        return json.dumps(v)
    if isinstance(v, list):
        return "[" + ",".join(_canon(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k, ensure_ascii=True) + ":" + _canon(v[k]) for k in sorted(v)) + "}"
    raise ValueError(f"unsupported card value type {type(v).__name__}")


def card_hash(card: dict) -> str:
    body = {k: v for k, v in card.items() if k != "hash" and not k.startswith("_")}
    return hashlib.sha256(_canon(body).encode("utf-8")).hexdigest()


def acting_hash(card: dict) -> str:
    body = {k: card[k] for k in ACTING_KEYS if k in card}
    return hashlib.sha256(_canon(body).encode("utf-8")).hexdigest()


def _bare(hexish: Any) -> str:
    s = str(hexish or "")
    return s[7:] if s.startswith("sha256:") else s


def parse_frontmatter(text: str) -> dict[str, str]:
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        _fail("CARD_FRONTMATTER_MISSING", "CARD.md does not start with a frontmatter block")
    fm: dict[str, str] = {}
    for line in lines[1:]:
        if line.strip() == "---":
            return fm
        if ":" in line:
            k, v = line.split(":", 1)
            fm[k.strip()] = v.strip()
    _fail("CARD_FRONTMATTER_MISSING", "CARD.md frontmatter block is not closed")


def verify_card(company_dir: Path) -> dict[str, Any]:
    card_path = company_dir / "card.json"
    md_path = company_dir / "CARD.md"
    if not card_path.is_file():
        _fail("CARD_JSON_MISSING", f"{card_path} is missing")
    if not md_path.is_file():
        _fail("CARD_MD_MISSING", f"{md_path} is missing")
    try:
        card = json.loads(card_path.read_text(encoding="utf-8"))
    except Exception as exc:
        _fail("CARD_JSON_INVALID", f"card.json is not valid JSON: {type(exc).__name__}")
    if not isinstance(card, dict):
        _fail("CARD_JSON_INVALID", "card.json must be a JSON object")
    fm = parse_frontmatter(md_path.read_text(encoding="utf-8", errors="replace"))
    want_hash, want_acting = card_hash(card), acting_hash(card)
    checks = []
    def cmp_fm(name, got, want):
        got_bare = _bare(got)
        ok = got_bare == want
        checks.append({"field": name, "ok": ok, "expected": want, "actual": got_bare or None})
        if not ok:
            _fail(f"CARD_{name.upper()}_MISMATCH",
                  f"CARD.md frontmatter {name} does not recompute from card.json (expected {want})")
    if "hash" not in fm:
        _fail("CARD_HASH_MISMATCH", "CARD.md frontmatter has no hash")
    cmp_fm("hash", fm.get("hash"), want_hash)
    if "acting_hash" not in fm:
        _fail("CARD_ACTING_HASH_MISMATCH", "CARD.md frontmatter has no acting_hash")
    cmp_fm("acting_hash", fm.get("acting_hash"), want_acting)
    for field, want in (("hash", want_hash), ("acting_hash", want_acting)):
        if field in card and card[field] is not None and _bare(card[field]) != want:
            _fail(f"CARD_{field.upper()}_MISMATCH", f"card.json {field} does not recompute (expected {want})")
    return {"card_id": card.get("id"), "hash": want_hash, "acting_hash": want_acting,
            "frontmatter_checks": checks,
            "card_json_hash_present": bool(card.get("hash")),
            "card_json_acting_hash_present": bool(card.get("acting_hash"))}


# ---------- ledger / bindings / registry / secrets verification ----------

def _read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows = []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        _fail("LEDGER_UNREADABLE", f"{path} cannot be read: {type(exc).__name__}")
    for i, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except Exception:
            _fail("LEDGER_ROW_INVALID", f"{path.name} line {i} is not valid JSON")
        if not isinstance(row, dict):
            _fail("LEDGER_ROW_INVALID", f"{path.name} line {i} is not a JSON object")
        rows.append(row)
    return rows


def verify_ledger(company_dir: Path, slug: str) -> dict[str, Any]:
    usage_dir = company_dir / "usage"
    totals: dict[str, Any] = {}
    if not usage_dir.is_dir():
        return {"present": False, "files": 0, "rows": 0, "periods": {}}
    files = sorted(p for p in usage_dir.glob("*.jsonl") if p.is_file())
    period_re = re.compile(r"^(\d{4}-\d{2})\.jsonl$")
    total_rows = 0
    for path in files:
        rows = _read_jsonl(path)
        total_rows += len(rows)
        m = period_re.match(path.name)
        period = m.group(1) if m else None
        bucket = totals.setdefault(period or path.name, {
            "rows": 0, "calls": 0, "unknown_price_calls": 0,
            "cost_usd_known": 0.0, "tokens_in": 0, "tokens_out": 0, "by_role": {}})
        for row in rows:
            if "company_id" in row and row["company_id"] != slug:
                _fail("LEDGER_COMPANY_MISMATCH",
                      f"{path.name} row names company {row['company_id']!r}, expected {slug!r}")
            if period and "period" in row and str(row["period"]) != period:
                _fail("LEDGER_PERIOD_MISMATCH",
                      f"{path.name} row period {row['period']!r} != file period {period}")
            if path.name in ("refusals.jsonl", "overflow.jsonl"):
                bucket["rows"] += 1
                continue
            status = row.get("cost_status")
            if status == "unknown_price" and row.get("cost_usd") is not None:
                _fail("LEDGER_UNKNOWN_PRICE_NOT_NULL",
                      f"{path.name} unknown_price row carries a non-null cost_usd (never coerce to a number)")
            if status == "priced" and not isinstance(row.get("cost_usd"), (int, float)):
                _fail("LEDGER_PRICED_WITHOUT_COST", f"{path.name} priced row has no numeric cost_usd")
            role = str(row.get("role") or "unknown")
            r = bucket["by_role"].setdefault(role, {"calls": 0, "unknown_price_calls": 0,
                                                    "cost_usd_known": 0.0, "tokens_in": 0, "tokens_out": 0})
            bucket["rows"] += 1
            for agg in (bucket, r):
                agg["calls"] += 1
                agg["tokens_in"] += int(row.get("tokens_in") or 0)
                agg["tokens_out"] += int(row.get("tokens_out") or 0)
                if status == "priced":
                    agg["cost_usd_known"] += float(row["cost_usd"])
                else:
                    agg["unknown_price_calls"] += 1
    for bucket in totals.values():
        bucket["cost_usd_known"] = round(bucket["cost_usd_known"], 6)
        for r in bucket["by_role"].values():
            r["cost_usd_known"] = round(r["cost_usd_known"], 6)
            r.pop("rows", None)
    return {"present": True, "files": len(files), "rows": total_rows, "periods": totals}


def _binding_canonical(record: dict) -> bytes:
    body = {k: v for k, v in record.items() if k not in ("signature", "carrier")}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def verify_bindings(company_dir: Path, slug: str, card: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"agent_bindings": 0, "identity_bindings": 0, "signed_verified": 0}
    pinned = os.environ.get("HELIX_BINDING_SIGNER_PUBKEY", "").strip() or None
    bdir = company_dir / "agent-bindings"
    if bdir.is_dir():
        for path in sorted(bdir.glob("*.json")):
            try:
                rec = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                _fail("BINDING_INVALID", f"{path.name} is not valid JSON")
            if rec.get("version") != 1:
                _fail("BINDING_VERSION_UNSUPPORTED", f"{path.name} version is {rec.get('version')!r}, expected 1")
            if rec.get("company_id") != slug:
                _fail("BINDING_COMPANY_MISMATCH", f"{path.name} names company {rec.get('company_id')!r}, expected {slug!r}")
            if rec.get("card_hash") and _bare(rec["card_hash"]) != card["hash"]:
                _fail("BINDING_CARD_HASH_MISMATCH", f"{path.name} card_hash does not match the restored card hash")
            out["agent_bindings"] += 1
    ipath = company_dir / "identity-bindings.json"
    if ipath.is_file():
        try:
            records = json.loads(ipath.read_text(encoding="utf-8"))
        except Exception:
            _fail("BINDING_INVALID", "identity-bindings.json is not valid JSON")
        if not isinstance(records, list):
            _fail("BINDING_INVALID", "identity-bindings.json must hold an array of binding records")
        signed = [r for r in records if isinstance(r, dict) and r.get("signature")]
        if signed:
            try:
                from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
            except ImportError:
                _fail("BINDING_VERIFIER_MISSING",
                      "signed binding records present but no Ed25519 verifier (cryptography) is installed")
            for rec in signed:
                out["identity_bindings"] += 1
                signer = rec.get("signer_pubkey")
                value = signer.get("value") if isinstance(signer, dict) else None
                if not isinstance(value, str) or len(value) != 64:
                    _fail("BINDING_SIGNER_MISSING", f"binding {rec.get('sid_id')} names no signer_pubkey.value")
                if pinned and value != pinned:
                    _fail("BINDING_SIGNER_MISMATCH", f"binding {rec.get('sid_id')} signer is not the pinned signer")
                try:
                    bytes.fromhex(value); sig = bytes.fromhex(str(rec["signature"]))
                except Exception:
                    _fail("BINDING_SIGNATURE_INVALID", f"binding {rec.get('sid_id')} has non-hex signer/signature")
                try:
                    Ed25519PublicKey.from_public_bytes(bytes.fromhex(value)).verify(sig, _binding_canonical(rec))
                except Exception:
                    _fail("BINDING_SIGNATURE_INVALID", f"binding {rec.get('sid_id')} signature does not verify")
                if _bare(rec.get("acting_hash")) and _bare(rec["acting_hash"]) != card["acting_hash"]:
                    # Fixture-era records may pin an older card; a mismatch is
                    # reported as stale, not forged. Only signature failure is fatal.
                    out.setdefault("stale_identity_bindings", []).append(rec.get("sid_id"))
                out["signed_verified"] += 1
        else:
            out["identity_bindings"] = len(records)
    return out


@contextlib.contextmanager
def _registry_env(root: Path, secrets: Path):
    saved = {k: os.environ.get(k) for k in ("HELIX_COMPANIES", "HELIX_COMPANIES_DIR", "HELIX_SECRETS_ENC_FILE")}
    os.environ["HELIX_COMPANIES"] = str(root)
    os.environ["HELIX_COMPANIES_DIR"] = str(root)
    os.environ["HELIX_SECRETS_ENC_FILE"] = str(secrets)
    try:
        yield
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def check_secrets_envelope(path: Path) -> dict[str, Any]:
    if not path.is_file():
        _fail("SECRETS_STORE_MISSING", f"encrypted secret store not found at {path}")
    try:
        env = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        _fail("SECRETS_STORE_INVALID", "encrypted secret store is not valid JSON")
    if not isinstance(env, dict) or set(env) - {"version", "alg", "iv", "tag", "ciphertext"}:
        _fail("SECRETS_STORE_INVALID", "encrypted secret store envelope has unknown or missing fields")
    if env.get("version") != 1 or env.get("alg") != "aes-256-gcm":
        _fail("SECRETS_STORE_INVALID", "encrypted secret store envelope is malformed (version/alg)")
    return {"refs_present": None, "envelope": "aes-256-gcm/v1"}


def verify_secrets(path: Path) -> dict[str, Any]:
    info = check_secrets_envelope(path)
    if not (os.environ.get("HELIX_SECRETS_KEY") or "").strip():
        _fail("SECRETS_KEY_MISSING", "HELIX_SECRETS_KEY is not set; refusing to treat the store as loadable")
    saved = os.environ.get("HELIX_SECRETS_ENC_FILE")
    os.environ["HELIX_SECRETS_ENC_FILE"] = str(path)
    try:
        blob = registry._read_secret_store()
    except Exception as exc:
        _fail("SECRETS_KEY_INVALID", f"encrypted secret store could not be decrypted: {exc}")
    finally:
        if saved is None:
            os.environ.pop("HELIX_SECRETS_ENC_FILE", None)
        else:
            os.environ["HELIX_SECRETS_ENC_FILE"] = saved
    info["refs_present"] = len(blob)
    return info


def verify_registry(root: Path, slug: str, secrets: Path) -> dict[str, Any]:
    roles: list[str] = []
    with _registry_env(root, secrets):
        try:
            layers = registry.load_layers(slug)
        except Exception as exc:
            _fail("REGISTRY_INVALID", f"provider registry for {slug} does not load: {exc}")
        tenant_doc = next((d for n, d in layers if n == "tenant"), None)
        roles = sorted((tenant_doc or {}).get("providers") or {})
        if not roles:
            roles = ["llm"]
        resolved = {}
        for role in roles:
            try:
                slot = registry.resolve_role(role, tenant=slug)
            except Exception as exc:
                _fail("REGISTRY_UNRESOLVABLE", f"role {role} for {slug} does not resolve: {exc}")
            ref = slot.get("credential_ref")
            resolved[role] = {"model": slot.get("model"), "adapter": slot.get("adapter"),
                              "credential_ref": ref, "has_credential_ref": bool(ref),
                              "source": slot.get("source")}
    return {"roles": resolved}


def verify_company_dir(company_dir: Path, slug: str, *, root: Path, secrets: Path,
                       check_registry: bool = True, check_secrets: bool = True) -> dict[str, Any]:
    if not company_dir.is_dir():
        _fail("COMPANY_NOT_FOUND", f"company directory {company_dir} does not exist")
    card = verify_card(company_dir)
    ledger = verify_ledger(company_dir, slug)
    bindings = verify_bindings(company_dir, slug, card)
    report: dict[str, Any] = {"company": slug, "card": card, "ledger": ledger, "bindings": bindings}
    if check_secrets:
        report["secrets"] = verify_secrets(secrets)
    if check_registry:
        report["registry"] = verify_registry(root, slug, secrets)
    return report


# ---------- backup ----------

def _scan_json_forbidden(node: Any, where: str) -> None:
    if isinstance(node, dict):
        for k, v in node.items():
            if k in FORBIDDEN_JSON_KEYS and isinstance(v, str) and v:
                _fail("BACKUP_PLAINTEXT_SECRET",
                      f"{where} carries a literal value under field {k!r}; back up a credential reference, never a value")
            if k == "keys" and isinstance(v, dict) and v:
                _fail("BACKUP_PLAINTEXT_SECRET", f"{where} carries literal keys; migrate to references first")
            _scan_json_forbidden(v, where)
    elif isinstance(node, list):
        for item in node:
            _scan_json_forbidden(item, where)


def _scan_member(name: str, data: bytes) -> None:
    if name == "secrets.enc.json":
        return
    text = data.decode("utf-8", errors="replace")
    if RAW_SECRET_RE.search(text):
        _fail("BACKUP_PLAINTEXT_SECRET", f"{name} looks like it contains a raw secret; refusing to archive it")
    if name.endswith(".json"):
        try:
            doc = json.loads(text)
        except Exception:
            return
        _scan_json_forbidden(doc, name)


def collect_company(slug: str, root: Path, sid_dir: Path) -> tuple[list[tuple[str, bytes]], list[str]]:
    if not valid_slug(slug):
        _fail("COMPANY_SLUG_INVALID", f"{slug!r} is not a valid company slug")
    cdir = root / slug
    if not cdir.is_dir():
        _fail("COMPANY_NOT_FOUND", f"company directory {cdir} does not exist")
    for req in REQUIRED_COMPANY_MEMBERS:
        if not (cdir / req).is_file():
            _fail("BACKUP_REQUIRED_MEMBER_MISSING", f"{slug} is missing required member {req}")
    members: list[tuple[str, bytes]] = []
    excluded: list[str] = []
    for name in EXCLUDED_NAMES:
        if (cdir / name).exists():
            excluded.append(name)
    def add(rel: str, src: Path):
        data = src.read_bytes()
        _scan_member(rel, data)
        members.append((f"companies/{slug}/{rel}", data))
    for name in ("CARD.md", "card.json", "providers.json", "ai.json"):
        if (cdir / name).is_file():
            add(name, cdir / name)
    # tenant registry must pass the same loader the API/provisioning use
    if (cdir / "providers.json").is_file():
        try:
            registry._load_json(cdir / "providers.json", f"{slug}.providers")
        except Exception as exc:
            _fail("BACKUP_REGISTRY_INVALID", f"{slug}.providers.json does not load: {exc}")
    bdir = cdir / "agent-bindings"
    if bdir.is_dir():
        for p in sorted(bdir.glob("*.json")):
            add(f"agent-bindings/{p.name}", p)
    udir = cdir / "usage"
    if udir.is_dir():
        for p in sorted(udir.glob("*.jsonl")):
            add(f"usage/{p.name}", p)
    if (cdir / "economic-receipts.jsonl").is_file():
        add("economic-receipts.jsonl", cdir / "economic-receipts.jsonl")
    budir = cdir / "call-budget"
    if budir.is_dir():
        for p in sorted(budir.glob("*.json")):
            add(f"call-budget/{p.name}", p)
    sib = sid_dir / f"{slug}.json"
    if sib.is_file():
        add("identity-bindings.json", sib)
    return members, excluded


def _tar_bytes(members: list[tuple[str, bytes]]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mtime = 0
            info.mode = 0o600 if name == "secrets.enc.json" else 0o644
            tf.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def _env_path(name: str, fallback: str) -> Path:
    return Path(os.environ.get(name) or fallback)


def collect_platform(*, accounts_dir: Path | None = None, audit_path: Path | None = None,
                     settings_file: Path | None = None, metering_file: Path | None = None,
                     registry_file: Path | None = None) -> tuple[list[tuple[str, bytes]], dict[str, Any]]:
    """Platform-level OMO state (layout v2): auth accounts, audit ledger
    segments, settings, the metering accounts file, the live provider
    registry file. Every member passes the same plaintext-secret scan as
    company members. A settings file carrying literal secrets is EXCLUDED
    with a named record (never silently dropped, never archived): the
    backup stays usable and the exclusion is visible in the manifest and
    the restore report."""
    members: list[tuple[str, bytes]] = []
    excluded: list[dict[str, str]] = [{"path": n, "reason": "literal_credential_never_archived"}
                                       for n in PLATFORM_EXCLUDED_ALWAYS]
    def add(rel: str, src: Path) -> bool:
        data = src.read_bytes()
        try:
            _scan_member(rel, data)
        except BackupError:
            excluded.append({"path": rel, "reason": "literal_secret_refused"})
            return False
        members.append((rel, data))
        return True
    acc_dir = accounts_dir or _env_path("HELIX_ACCOUNTS_DIR", "/etc/helix/accounts")
    if acc_dir.is_dir():
        for f in sorted(acc_dir.glob("*.json")):
            add(f"accounts/{f.name}", f)
    audit = audit_path or _env_path("HELIX_AUDIT_PATH", "/etc/helix/audit.jsonl")
    seg = 0
    while True:
        src = audit if seg == 0 else Path(f"{audit}.{seg}")
        if not src.is_file():
            break
        add(f"audit/{src.name}", src)
        seg += 1
        if seg > 64:
            break
    settings = settings_file or _env_path("HELIX_SETTINGS_FILE", "/etc/helix/settings.json")
    if settings.is_file():
        add("settings.json", settings)
    metering = metering_file or _env_path("HELIX_ACCOUNTS_PATH", "/etc/helix/data/accounts.json")
    if metering.is_file():
        add("metering-accounts.json", metering)
    reg = registry_file or Path(os.environ.get("HELIX_PROVIDER_REGISTRY") or "")
    if str(reg) and reg.is_file():
        add("provider-registry.json", reg)
    info = {"members": [{"path": n, "sha256": hashlib.sha256(d).hexdigest(), "size": len(d)} for n, d in members],
            "excluded": excluded}
    return members, info


def make_backup(slugs: list[str], root: Path, out: Path, *, secrets: Path, sid_dir: Path,
                platform: dict[str, Any] | None = None) -> dict[str, Any]:
    if not slugs:
        _fail("BACKUP_NO_COMPANIES", "no company slug given (use --company SLUG or --all)")
    members: list[tuple[str, bytes]] = []
    manifest_companies = []
    for slug in slugs:
        cms, excluded = collect_company(slug, root, sid_dir)
        entries = []
        for name, data in cms:
            entries.append({"path": name, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)})
            members.append((name, data))
        manifest_companies.append({"slug": slug, "members": entries, "excluded_names": excluded,
                                   "required_members": [f"companies/{slug}/{r}" for r in REQUIRED_COMPANY_MEMBERS]})
    secrets_info = {"present": False, "path": "secrets.enc.json"}
    if secrets.is_file():
        check_secrets_envelope(secrets)
        data = secrets.read_bytes()
        members.append(("secrets.enc.json", data))
        secrets_info = {"present": True, "path": "secrets.enc.json",
                        "sha256": hashlib.sha256(data).hexdigest(), "size": len(data),
                        "note": "global encrypted envelope copied as-is; master key never included"}
    platform_members, platform_info = collect_platform(**(platform or {}))
    members.extend(platform_members)
    manifest = {"schema": SCHEMA, "layout_version": LAYOUT_VERSION,
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "companies": manifest_companies, "secrets": secrets_info,
                "platform": platform_info,
                "limits": "archive is unencrypted beyond the secret store envelope itself"}
    # manifest last entry in file list but written first in tar for early validation
    all_members = [("manifest.json", json.dumps(manifest, indent=2, sort_keys=True).encode())] + members
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + f".{os.getpid()}.tmp")
    tmp.write_bytes(_tar_bytes(all_members))
    os.chmod(tmp, 0o600)
    tmp.replace(out)
    return manifest


# ---------- archive reading / restore ----------

def read_archive(path: Path) -> tuple[dict[str, Any], dict[str, bytes]]:
    if not path.is_file():
        _fail("BACKUP_ARCHIVE_MISSING", f"archive {path} does not exist")
    try:
        with tarfile.open(path, mode="r:gz") as tf:
            infos = tf.getmembers()
            raw: dict[str, bytes] = {}
            for info in infos:
                name = info.name
                if name.startswith("/") or ".." in Path(name).parts or info.issym() or info.islnk():
                    _fail("BACKUP_ARCHIVE_UNSAFE", f"archive member {name!r} is unsafe (absolute, traversal, or link)")
                if not info.isfile():
                    continue
                f = tf.extractfile(info)
                if f is None:
                    _fail("BACKUP_CORRUPT", f"archive member {name} cannot be read")
                raw[name] = f.read()
    except BackupError:
        raise
    except Exception as exc:
        _fail("BACKUP_CORRUPT", f"archive cannot be read as gzip tar ({type(exc).__name__}); truncated or corrupt")
    if "manifest.json" not in raw:
        _fail("BACKUP_MANIFEST_MISSING", "archive has no manifest.json")
    try:
        manifest = json.loads(raw["manifest.json"].decode("utf-8"))
    except Exception:
        _fail("BACKUP_MANIFEST_INVALID", "manifest.json is not valid JSON")
    if manifest.get("schema") != SCHEMA:
        _fail("BACKUP_LAYOUT_UNKNOWN", f"manifest schema is {manifest.get('schema')!r}, expected {SCHEMA} (unknown layout)")
    layout = manifest.get("layout_version", 1)  # absent = legacy layout 1
    if layout not in (1, 2):
        if isinstance(layout, int) and layout > LAYOUT_VERSION:
            _fail("BACKUP_VERSION_UNSUPPORTED", f"archive layout_version {layout} is newer than this tool supports ({LAYOUT_VERSION}); upgrade the tool")
        _fail("BACKUP_LAYOUT_UNKNOWN", f"manifest layout_version is {layout!r} (unknown layout)")
    listed: dict[str, dict[str, Any]] = {}
    for comp in manifest.get("companies") or []:
        for entry in comp.get("members") or []:
            listed[entry["path"]] = entry
    for entry in (manifest.get("platform") or {}).get("members") or []:
        listed[entry["path"]] = entry
    if manifest.get("secrets", {}).get("present"):
        listed["secrets.enc.json"] = {"path": "secrets.enc.json",
                                       "sha256": manifest["secrets"].get("sha256"),
                                       "size": manifest["secrets"].get("size")}
    present = set(raw) - {"manifest.json"}
    missing = sorted(set(listed) - present)
    if missing:
        _fail("BACKUP_MEMBER_MISSING", f"archive is missing required member(s): {', '.join(missing)}")
    extra = sorted(present - set(listed))
    if extra:
        _fail("BACKUP_MEMBER_UNLISTED", f"archive carries member(s) not in the manifest: {', '.join(extra)}")
    for name, entry in listed.items():
        data = raw[name]
        if entry.get("size") is not None and len(data) != entry["size"]:
            _fail("BACKUP_HASH_MISMATCH", f"member {name} size {len(data)} != manifest {entry['size']}")
        if entry.get("sha256") and hashlib.sha256(data).hexdigest() != entry["sha256"]:
            _fail("BACKUP_HASH_MISMATCH", f"member {name} sha256 does not match the manifest")
    for comp in manifest.get("companies") or []:
        for req in comp.get("required_members") or []:
            if req not in raw:
                _fail("BACKUP_MEMBER_MISSING", f"archive is missing required member {req}")
    return manifest, raw


def restore_archive(archive: Path, target_root: Path, *, company: str | None = None,
                    overwrite: bool = False, bindings_dir: Path | None = None,
                    platform_dir: Path | None = None) -> dict[str, Any]:
    manifest, raw = read_archive(archive)
    slugs = [c["slug"] for c in manifest.get("companies") or []]
    if company:
        if not valid_slug(company):
            _fail("COMPANY_SLUG_INVALID", f"{company!r} is not a valid company slug")
        if company not in slugs:
            _fail("BACKUP_COMPANY_MISMATCH",
                  f"archive holds {', '.join(slugs) or 'no companies'}, not {company!r}; refusing cross-company restore")
        slugs = [company]
    if not slugs:
        _fail("BACKUP_NO_COMPANIES", "archive manifest names no companies")
    platform_entries = (manifest.get("platform") or {}).get("members") or []
    platform_excluded = (manifest.get("platform") or {}).get("excluded") or []
    plat_dir = platform_dir or (target_root.parent / "platform")
    # All member hashes were verified in read_archive BEFORE anything is
    # written; platform non-empty targets are likewise refused up front.
    if platform_entries:
        for entry in platform_entries:
            dest = plat_dir / entry["path"]
            if dest.is_file() and dest.read_bytes() != raw[entry["path"]] and not overwrite:
                _fail("RESTORE_TARGET_NONEMPTY",
                      f"{dest} already exists with different content; pass --overwrite to replace platform state")
    secrets_present = bool(manifest.get("secrets", {}).get("present"))
    staged_secrets = target_root / "secrets.enc.json"
    # Secrets must be provably loadable with the caller's key BEFORE anything is written.
    if secrets_present:
        # decrypt in memory only, via a temp copy outside the target tree
        with tempfile.TemporaryDirectory(prefix="helix-restore-secrets-") as td:
            probe = Path(td) / "secrets.enc.json"
            probe.write_bytes(raw["secrets.enc.json"])
            os.chmod(probe, 0o600)
            verify_secrets(probe)
        if staged_secrets.is_file() and staged_secrets.read_bytes() != raw["secrets.enc.json"] and not overwrite:
            _fail("RESTORE_TARGET_NONEMPTY",
                  f"{staged_secrets} already exists with different content; pass --overwrite to replace it")
    for slug in slugs:
        dest = target_root / slug
        if dest.exists() and any(dest.iterdir()) and not overwrite:
            _fail("RESTORE_TARGET_NONEMPTY",
                  f"{dest} is non-empty; pass --overwrite to replace company {slug} (other companies are never touched)")
    target_root.mkdir(parents=True, exist_ok=True)
    reports = []
    for slug in slugs:
        dest = target_root / slug
        with tempfile.TemporaryDirectory(prefix=f"helix-restore-{slug}-", dir=str(target_root.parent)) as td:
            stage_root = Path(td)
            stage_company = stage_root / slug
            prefix = f"companies/{slug}/"
            for name, data in sorted(raw.items()):
                if not name.startswith(prefix):
                    continue
                rel = name[len(prefix):]
                out = stage_company / rel
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_bytes(data)
            # Prove the staged tree with the existing registry/secrets code paths.
            staged_secrets_path = stage_root / "secrets.enc.json"
            if secrets_present:
                staged_secrets_path.write_bytes(raw["secrets.enc.json"])
                os.chmod(staged_secrets_path, 0o600)
            report = verify_company_dir(
                stage_company, slug,
                root=stage_root,
                secrets=staged_secrets_path,
                check_registry=True,
                check_secrets=secrets_present)
            # Move into place (only now that verification passed). With
            # --overwrite the old dir is replaced; nothing else is removed.
            if dest.exists():
                shutil.rmtree(dest)
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(stage_company), str(dest))
            if secrets_present:
                staged_secrets.write_bytes(raw["secrets.enc.json"])
                os.chmod(staged_secrets, 0o600)
            if bindings_dir is not None:
                src = dest / "identity-bindings.json"
                if src.is_file():
                    bindings_dir.mkdir(parents=True, exist_ok=True)
                    dst = bindings_dir / f"{slug}.json"
                    dst.write_bytes(src.read_bytes())
                    os.chmod(dst, 0o600)
            reports.append(report)
    platform_restored: list[str] = []
    for entry in platform_entries:
        dest = plat_dir / entry["path"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(raw[entry["path"]])
        os.chmod(dest, 0o600)
        platform_restored.append(entry["path"])
    return {"restored": slugs, "target_root": str(target_root), "reports": reports,
            "platform": {"restored": platform_restored, "excluded": platform_excluded,
                         "dir": str(plat_dir) if platform_entries else None},
            "secrets": {"present": secrets_present, "path": str(staged_secrets) if secrets_present else None}}


def migrate_archive(archive: Path, out: Path) -> dict[str, Any]:
    """Rewrite a legacy layout-1 archive as layout 2 (member bytes
    unchanged; manifest gains layout_version + the platform section).
    Refuses unknown layouts via read_archive; a layout-2 archive is
    refused as already_current rather than rewritten pointlessly."""
    manifest, raw = read_archive(archive)
    layout = manifest.get("layout_version", 1)
    if layout >= LAYOUT_VERSION:
        _fail("BACKUP_ALREADY_CURRENT", f"archive is already layout {layout}; nothing to migrate")
    new_manifest = dict(manifest)
    new_manifest["layout_version"] = LAYOUT_VERSION
    new_manifest["migrated_from_layout"] = layout
    new_manifest["platform"] = {"members": [], "excluded": [
        {"path": n, "reason": "literal_credential_never_archived"} for n in PLATFORM_EXCLUDED_ALWAYS]}
    members = [("manifest.json", json.dumps(new_manifest, indent=2, sort_keys=True).encode())]
    members += [(n, d) for n, d in sorted(raw.items()) if n != "manifest.json"]
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + f".{os.getpid()}.tmp")
    tmp.write_bytes(_tar_bytes(members))
    os.chmod(tmp, 0o600)
    tmp.replace(out)
    return {"migrated_from_layout": layout, "layout_version": LAYOUT_VERSION,
            "companies": [c["slug"] for c in manifest.get("companies") or []]}


def list_company_slugs(root: Path) -> list[str]:
    if not root.is_dir():
        return []
    return sorted(p.name for p in root.iterdir()
                  if p.is_dir() and valid_slug(p.name) and (p / "card.json").is_file())


def _arg(argv, name, default=None):
    if name in argv:
        i = argv.index(name)
        if i + 1 >= len(argv):
            _fail("CLI_USAGE", f"{name} needs a value")
        return argv[i + 1]
    return default


def main(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help"):
        print(__doc__)
        return 0 if argv else 2
    cmd, rest = argv[0], argv[1:]
    try:
        if cmd == "backup":
            root = companies_root(_arg(rest, "--companies-dir"))
            out_s = _arg(rest, "--out")
            if not out_s:
                _fail("CLI_USAGE", "backup needs --out ARCHIVE.tar.gz")
            if "--all" in rest:
                slugs = list_company_slugs(root)
            else:
                slug = _arg(rest, "--company")
                if not slug:
                    _fail("CLI_USAGE", "backup needs --company SLUG or --all")
                slugs = [slug]
            def _path_flag(name):
                v = _arg(rest, name)
                return Path(v) if v else None
            manifest = make_backup(slugs, root, Path(out_s),
                                   secrets=secrets_file(_arg(rest, "--secrets-file")),
                                   sid_dir=sid_cards_dir(_arg(rest, "--sid-cards-dir")),
                                   platform={"accounts_dir": _path_flag("--accounts-dir"),
                                             "audit_path": _path_flag("--audit-path"),
                                             "settings_file": _path_flag("--settings-file"),
                                             "metering_file": _path_flag("--metering-file"),
                                             "registry_file": _path_flag("--provider-registry-file")})
            print(json.dumps({"ok": True, "archive": out_s,
                              "companies": [c["slug"] for c in manifest["companies"]],
                              "secrets_present": manifest["secrets"]["present"]}))
            return 0
        if cmd == "restore":
            archive_s, target_s = _arg(rest, "--archive"), _arg(rest, "--target-root")
            if not archive_s or not target_s:
                _fail("CLI_USAGE", "restore needs --archive PATH --target-root DIR")
            result = restore_archive(
                Path(archive_s), Path(target_s),
                company=_arg(rest, "--company"),
                overwrite="--overwrite" in rest,
                bindings_dir=Path(_arg(rest, "--bindings-dir")) if _arg(rest, "--bindings-dir") else None,
                platform_dir=Path(_arg(rest, "--platform-dir")) if _arg(rest, "--platform-dir") else None)
            print(json.dumps({"ok": True, **result}, default=str))
            return 0
        if cmd == "verify":
            archive_s = _arg(rest, "--archive")
            if archive_s:
                manifest, _raw = read_archive(Path(archive_s))
                print(json.dumps({"ok": True, "companies": [c["slug"] for c in manifest["companies"]]}))
                return 0
            cdir_s, slug = _arg(rest, "--company-dir"), _arg(rest, "--company")
            if not cdir_s or not slug:
                _fail("CLI_USAGE", "verify needs --archive PATH or --company-dir DIR --company SLUG")
            cdir = Path(cdir_s)
            report = verify_company_dir(cdir, slug, root=cdir.parent,
                                        secrets=secrets_file(_arg(rest, "--secrets-file")))
            print(json.dumps({"ok": True, "report": report}, default=str))
            return 0
        if cmd == "migrate":
            archive_s, out_s = _arg(rest, "--archive"), _arg(rest, "--out")
            if not archive_s or not out_s:
                _fail("CLI_USAGE", "migrate needs --archive PATH --out PATH")
            report = migrate_archive(Path(archive_s), Path(out_s))
            print(json.dumps({"ok": True, **report}))
            return 0
        _fail("CLI_USAGE", f"unknown command {cmd!r} (backup|restore|verify|migrate)")
    except BackupError as exc:
        print(json.dumps({"ok": False, "code": exc.code, "error": str(exc)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
