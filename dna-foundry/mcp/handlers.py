#!/usr/bin/env python3
"""MCP tool handlers for the DNA Foundry.

Usage: python3 handlers.py <tool> '<json args>'
Implements the tools declared in mcp/tools.json by driving the swarm
orchestrator and the TypeScript compiler. Pure glue — no extraction logic here.
"""
import glob
import hashlib
import json
import math
import os
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path

FOUNDRY = Path(__file__).resolve().parents[1]
CARD_DIRS = [FOUNDRY / "cards", FOUNDRY / "api" / "data" / "cards"]
COMPILED_DIR = FOUNDRY / "compiled"
COMPILER_CLI = FOUNDRY / "compiler" / "dist" / "cli.js"


def find_card(card_id: str) -> Path | None:
    for d in CARD_DIRS:
        hits = sorted(d.glob(f"{card_id}*.json")) if d.exists() else []
        if hits:
            return hits[-1]
    return None


def tool_extract(args: dict) -> dict:
    url = args["url"]
    org = args.get("organization_id", "org_demo0001")
    out = CARD_DIRS[0]
    out.mkdir(parents=True, exist_ok=True)
    r = subprocess.run(
        [sys.executable, str(FOUNDRY / "swarm" / "orchestrator.py"),
         "extract", "--url", url, "--org", org, "--out", str(out)],
        capture_output=True, text=True, cwd=str(FOUNDRY))
    if r.returncode != 0:
        return {"ok": False, "error": r.stderr[-2000:]}
    card_path = r.stdout.strip().splitlines()[-1]
    card = json.loads(Path(card_path).read_text())
    return {"ok": True, "card_id": card["id"], "version": card["version"],
            "card_path": card_path,
            "fields": sorted(card["field_provenance"].keys())}


def tool_get(args: dict) -> dict:
    p = find_card(args["card_id"])
    if not p:
        return {"ok": False, "error": f"card not found: {args['card_id']}"}
    return {"ok": True, "card": json.loads(p.read_text())}


def tool_compile(args: dict) -> dict:
    p = find_card(args["card_id"])
    if not p:
        return {"ok": False, "error": f"card not found: {args['card_id']}"}
    card = json.loads(p.read_text())
    out = COMPILED_DIR / f"{card['id']}_v{card['version']}"
    r = subprocess.run(["node", str(COMPILER_CLI), "--card", str(p), "--out", str(out)],
                       capture_output=True, text=True)
    if r.returncode != 0:
        return {"ok": False, "error": r.stderr[-2000:]}
    return {"ok": True, "card_id": card["id"], "version": card["version"],
            "out_dir": str(out),
            "artifacts": ["CARD.md", "card-changelog.json", "system-prompt.md",
                          "policy-seed.json", "tool-allowlist.json",
                          "rag-manifest.json", "dna-fields-used.json"],
            "card_md": str(out / "CARD.md")}


def tool_diff(args: dict) -> dict:
    pa, pb = find_card(args["card_a"]), find_card(args["card_b"])
    if not pa or not pb:
        return {"ok": False, "error": "one or both cards not found"}
    r = subprocess.run(["node", str(COMPILER_CLI), "--card", str(pa),
                        "--diff", str(pb)], capture_output=True, text=True)
    if r.returncode != 0:
        return {"ok": False, "error": r.stderr[-2000:]}
    return {"ok": True, "diff": json.loads(r.stdout)}


def _swarm(cmd: list[str]) -> dict:
    r = subprocess.run(cmd, capture_output=True, text=True, cwd=str(FOUNDRY))
    if r.returncode != 0:
        return {"ok": False, "error": r.stderr[-2000:] or r.stdout[-2000:]}
    try:
        return {"ok": True, **json.loads(r.stdout)}
    except Exception:
        return {"ok": True, "output": r.stdout[-2000:]}


def tool_propose_change(args: dict) -> dict:
    return _swarm([sys.executable, str(FOUNDRY / "swarm" / "mutate.py"), "propose",
                   "--card", args["card_id"], "--field", args["field"],
                   "--old", json.dumps(args["old"]), "--new", json.dumps(args["new"]),
                   "--evidence", args.get("evidence", "mcp"),
                   "--confidence", str(args.get("confidence", 0.7))])


def tool_decide_proposal(args: dict) -> dict:
    return _swarm([sys.executable, str(FOUNDRY / "swarm" / "mutate.py"), "decide",
                   "--proposal", args["proposal_id"], "--decision", args["decision"],
                   "--by", args.get("decided_by", "operator")])


def tool_sense(args: dict) -> dict:
    cmd = [sys.executable, str(FOUNDRY / "swarm" / "sense.py"),
           "--org", args["organization_id"]]
    if args.get("force"):
        cmd.append("--force")
    return _swarm(cmd)


@contextmanager
def draft_import_lock(company_dir: Path, wait_seconds: float = 5.0):
    """Cross-process lock shared with the API draft importer; fail closed on stale lock."""
    lock = company_dir / ".draft-import.lock"
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            lock.mkdir(mode=0o700)
            (lock / "owner").write_text(f"{os.getpid()}\n")
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise TimeoutError("another draft import holds the company lock; retry later")
            time.sleep(0.01)
    try:
        yield
    finally:
        (lock / "owner").unlink()
        lock.rmdir()


def _combine_surrogate_pairs(value: str) -> str:
    chars = []
    index = 0
    while index < len(value):
        code = ord(value[index])
        if 0xD800 <= code <= 0xDBFF and index + 1 < len(value):
            low = ord(value[index + 1])
            if 0xDC00 <= low <= 0xDFFF:
                chars.append(chr(0x10000 + ((code - 0xD800) << 10) + low - 0xDC00))
                index += 2
                continue
        chars.append(value[index])
        index += 1
    return "".join(chars)


def _escape_surrogates(text: str) -> str:
    return "".join(f"\\u{ord(char):04x}" if 0xD800 <= ord(char) <= 0xDFFF else char
                   for char in text)


def _json_string(value: str) -> str:
    return _escape_surrogates(json.dumps(_combine_surrogate_pairs(value), ensure_ascii=False))


def _dumps_utf8_json(value: object, **kwargs) -> str:
    return _escape_surrogates(json.dumps(value, ensure_ascii=False, **kwargs))


def canonical_json(value: object) -> str:
    """Canonical JSON with the same shortest-number thresholds as JS JSON.stringify."""
    from decimal import Decimal

    def number(item: float) -> str:
        if not math.isfinite(item):
            raise ValueError("non-finite number in canonical payload")
        if item == 0:
            return "0"
        if item.is_integer() and abs(item) < 1e21:
            return str(int(item))
        raw = repr(item).lower()
        if "e" not in raw:
            return raw
        mantissa, exp_text = raw.split("e", 1)
        exponent = int(exp_text)
        if 1e-6 <= abs(item) < 1e21:
            return format(Decimal(raw), "f")
        sign = "+" if exponent >= 0 else ""
        return f"{mantissa}e{sign}{exponent}"

    def encode(item):
        if item is None or isinstance(item, bool):
            return json.dumps(item, ensure_ascii=False, separators=(",", ":"))
        if isinstance(item, str):
            return _json_string(item)
        if isinstance(item, int):
            if abs(item) > 2**53:
                return number(float(item))
            return json.dumps(item, ensure_ascii=False, separators=(",", ":"))
        if isinstance(item, float):
            return number(item)
        if isinstance(item, list):
            return "[" + ",".join(encode(child) for child in item) + "]"
        if isinstance(item, dict):
            return "{" + ",".join(_json_string(key) + ":" + encode(item[key])
                                   for key in sorted(item)) + "}"
        raise TypeError(f"unsupported canonical JSON value: {type(item).__name__}")
    return encode(value)


def normalize_canonical_numbers(value):
    """Normalize signed zero and integral floats to JS JSON number spellings."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int) and abs(value) > 2**53:
        value = float(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("non-finite number in canonical payload")
        if value == 0:
            return 0
        if value.is_integer() and abs(value) < 1e21:
            return int(value)
        return value
    if isinstance(value, list):
        return [normalize_canonical_numbers(child) for child in value]
    if isinstance(value, dict):
        return {key: normalize_canonical_numbers(child) for key, child in value.items()}
    return value


def tool_import_draft(args: dict) -> dict:
    # Library drafts are the only accepted source. Resolve and constrain paths so
    # this local MCP tool cannot be used to read arbitrary host files.
    library = Path(args.get("library_root") or "/var/lib/openbot/OpenBot/Shared/Library/Clients").resolve()
    source = Path(args["source_path"]).resolve()
    if not source.is_relative_to(library) or source.name != "CARD.md":
        return {"ok": False, "error": "source_path must be a CARD.md under the Clients Library"}
    slug = args["company_id"]
    if not slug or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_" for c in slug):
        return {"ok": False, "error": "company_id must be a safe portfolio slug"}
    root = Path(os.environ.get("HELIX_CARD_ROOT", "/etc/helix/companies"))
    target = root / slug
    target.mkdir(parents=True, exist_ok=True)
    try:
        with draft_import_lock(target):
            return _tool_import_draft_locked(args, library, source, slug, target)
    except TimeoutError as e:
        return {"ok": False, "error": str(e), "conflict": True}


def _tool_import_draft_locked(args: dict, library: Path, source: Path, slug: str, target: Path) -> dict:
    card_path = target / "card.json"
    prior = json.loads(card_path.read_text()) if card_path.exists() else None
    source_bytes = source.read_bytes()
    source_text = source_bytes.decode("utf-8")
    source_hash = hashlib.sha256(source_bytes).hexdigest()
    if "canonical_payload" in args or "field_provenance" in args:
        payload = normalize_canonical_numbers(args.get("canonical_payload"))
        provenance = normalize_canonical_numbers(args.get("field_provenance"))
        if not isinstance(payload, dict) or not isinstance(provenance, dict):
            return {"ok": False, "error": "canonical_payload and field_provenance objects are both required"}
        reserved = sorted(k for k in payload if k in _RESERVED_PAYLOAD_KEYS)
        if reserved:
            return {"ok": False, "error": f"canonical payload uses reserved envelope field(s): {', '.join(reserved)}"}
        err = _validate_canonical_provenance(payload, provenance)
        if err:
            return {"ok": False, "error": err}
        if prior and prior.get("source_sha256") == source_hash and prior.get("import_source_payload") == payload:
            return {"ok": True, "company_id": slug, "version": prior["version"],
                    "card_path": str(card_path), "record_hash": prior["record_hash"], "unchanged": True}
        version = int((prior or {}).get("version", 0)) + 1
        canonical_payload = {**payload, "id": slug, "organization_id": slug, "version": version,
                             "previous_version": (prior or {}).get("version"),
                             "previous_hash": (prior or {}).get("record_hash"),
                             "status": "draft", "source_sha256": source_hash,
                             "field_provenance": provenance}
        serialized = canonical_json(canonical_payload)
        record_hash = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
        card = {**canonical_payload, "canonical_payload": canonical_payload, "record_hash": record_hash,
                "import_source_payload": payload}
        temp = target / f".card.json.{os.getpid()}.{version}.tmp"
        temp.write_text(_dumps_utf8_json(card, indent=2) + "\n")
        os.chmod(temp, 0o600)
        os.replace(temp, card_path)
        (target / "source-draft.md").write_bytes(source_bytes)
        return {"ok": True, "company_id": slug, "version": version, "card_path": str(card_path),
                "record_hash": record_hash, "previous_hash": canonical_payload["previous_hash"], "unchanged": False}
    # Repeating the same MCP request is a no-op. Do not mint a new version or
    # hash-chain link unless the Library source bytes actually changed.
    if prior and f"sha256:{source_hash}" in prior.get("field_provenance", {}).get("draft_import", {}).get("sources", []):
        compiled_md = target / "compiled" / "CARD.md"
        if compiled_md.exists():
            return {"ok": True, "company_id": slug, "version": prior["version"],
                    "card_path": str(card_path), "card_md": str(compiled_md),
                    "source_sha256": source_hash, "unchanged": True}
    compiled_md = target / "compiled" / "CARD.md"
    if prior and compiled_md.exists():
        match = __import__("re").search(r"^hash: sha256:([0-9a-f]{64})$", compiled_md.read_text(), __import__("re").M)
        if match:
            prior["hash"] = match.group(1)
    compiler = FOUNDRY / "compiler" / "dist" / "draft-import.js"
    script = ("const fs=require('fs'); const {importDraftMarkdown}=require(process.argv[1]); "
              "const md=fs.readFileSync(process.argv[2],'utf8'); "
              "const prior=process.argv[4] ? JSON.parse(process.argv[4]) : null; "
              "process.stdout.write(JSON.stringify(importDraftMarkdown(md,process.argv[3],prior))); ")
    r = subprocess.run(["node", "-e", script, str(compiler), str(source), slug,
                        json.dumps(prior, ensure_ascii=False) if prior else ""],
                       capture_output=True, text=True, cwd=str(FOUNDRY))
    if r.returncode != 0:
        return {"ok": False, "error": r.stderr[-2000:]}
    card = json.loads(r.stdout)
    card_path.write_text(json.dumps(card, ensure_ascii=False, indent=2) + "\n")
    (target / "source-draft.md").write_text(source_text)
    out = target / "compiled"
    build = subprocess.run(["node", str(COMPILER_CLI), "--card", str(card_path), "--out", str(out)],
                           capture_output=True, text=True, cwd=str(FOUNDRY))
    if build.returncode != 0:
        return {"ok": False, "error": build.stderr[-2000:]}
    return {"ok": True, "company_id": slug, "version": card["version"],
            "card_path": str(card_path), "card_md": str(out / "CARD.md"),
            "source_sha256": source_hash, "unchanged": False}


_RESERVED_PAYLOAD_KEYS = {"canonical_payload", "field_provenance", "id", "import_source_payload",
                          "organization_id", "previous_hash", "previous_version", "record_hash",
                          "source_sha256", "status", "version"}


def _validate_canonical_provenance(payload: dict, provenance: dict) -> str | None:
    def walk(value, prefix=""):
        if isinstance(value, dict):
            for key, child in value.items():
                yield from walk(child, f"{prefix}.{key}" if prefix else key)
        elif isinstance(value, list):
            for index, child in enumerate(value):
                yield from walk(child, f"{prefix}[{index}]")
        else:
            yield prefix, value
    allowed = {"OWNER-CONFIRMED", "INFERRED", "PROPOSED", "UNKNOWN"}
    for field, value in walk(payload):
        item = provenance.get(field)
        if not isinstance(item, dict) or item.get("value") != value:
            return f"field provenance missing or value mismatch: {field}"
        if item.get("status") not in allowed:
            return f"invalid status: {field}"
        if not item.get("source_ref") or not item.get("captured_at_utc"):
            return f"source and UTC capture time required: {field}"
        confidence = item.get("confidence")
        if not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
            return f"confidence out of range: {field}"
        if value is None and item["status"] != "UNKNOWN":
            return f"null fields must have UNKNOWN status: {field}"
        if item["status"] == "OWNER-CONFIRMED" and (confidence != 1 or not all(item.get(k) for k in ("confirmed_by", "confirmed_role", "confirmed_at_utc", "confirmation_evidence"))):
            return f"owner confirmation evidence incomplete: {field}"
        if item["status"] == "INFERRED" and confidence >= 1:
            return f"inferred confidence must be below 1: {field}"
    return None

HANDLERS = {"dna_extract": tool_extract, "dna_get": tool_get,
            "dna_compile": tool_compile, "dna_diff": tool_diff,
            "dna_propose_change": tool_propose_change,
            "dna_decide_proposal": tool_decide_proposal, "dna_import_draft": tool_import_draft,
            "dna_sense": tool_sense}


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in HANDLERS:
        print(json.dumps({"ok": False,
                          "error": f"usage: handlers.py <{'|'.join(HANDLERS)}> '<json>'"}))
        sys.exit(2)
    args = json.loads(sys.argv[2])
    print(json.dumps(HANDLERS[sys.argv[1]](args), indent=2))


if __name__ == "__main__":
    main()
