#!/usr/bin/env python3
"""encrypt-secrets.py — migrate plaintext secrets.json to the encrypted store.

Owner decision 2026-12-14: AES-256-GCM, 32-byte master key in HELIX_SECRETS_KEY
(base64 or hex), file /etc/helix/secrets.enc.json mode 0600 holding
{version, iv, tag, ciphertext}. This tool encrypts an existing plaintext
secrets.json into that envelope. It NEVER deletes the plaintext (the owner
deletes it afterwards) and readers never fall back to plaintext.

  encrypt-secrets.py [--in secrets.json] [--out secrets.enc.json]
  encrypt-secrets.py --ensure-key [--env-file /etc/helix/secrets.env]

--ensure-key generates HELIX_SECRETS_KEY idempotently (0600 env file, like
HELIX_IDENTITY_KEY provisioning): an existing valid key is reused, never
rotated silently. The service loads it via the env file (systemd
EnvironmentFile=), documented in docs/secret-store.md. Values are never printed.
"""
from __future__ import annotations
import argparse, base64, json, os, re, sys
from pathlib import Path

def master_key(raw: str | None = None) -> bytes:
    raw = (raw if raw is not None else os.environ.get("HELIX_SECRETS_KEY") or "").strip()
    if not raw: raise SystemExit("error: HELIX_SECRETS_KEY is not set; refusing (no value echoed)")
    try:
        key = bytes.fromhex(raw) if re.fullmatch(r"[0-9a-fA-F]{64}", raw) else base64.b64decode(raw, validate=True)
    except Exception:
        raise SystemExit("error: HELIX_SECRETS_KEY must decode to exactly 32 bytes (base64 or hex)")
    if len(key) != 32: raise SystemExit("error: HELIX_SECRETS_KEY must decode to exactly 32 bytes (base64 or hex)")
    return key

def encrypt_map(mapping: dict, key: bytes) -> dict:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        raise SystemExit("error: cryptography is required (pip install cryptography)")
    iv = os.urandom(12)
    ct_tag = AESGCM(key).encrypt(iv, json.dumps(mapping).encode(), None)
    return {"version": 1, "alg": "aes-256-gcm", "iv": base64.b64encode(iv).decode(),
            "tag": base64.b64encode(ct_tag[-16:]).decode(), "ciphertext": base64.b64encode(ct_tag[:-16]).decode()}

def write_encrypted(mapping: dict, out: Path, key: bytes) -> None:
    env = encrypt_map(mapping, key)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(env, indent=2) + "\n"); os.chmod(tmp, 0o600); tmp.replace(out); os.chmod(out, 0o600)

def ensure_key(env_file: Path) -> str:
    """Idempotent: reuse a valid HELIX_SECRETS_KEY from env_file or env."""
    if env_file.is_file():
        for line in env_file.read_text().splitlines():
            if line.startswith("HELIX_SECRETS_KEY="):
                master_key(line.split("=", 1)[1].strip()); return "reused"
    if os.environ.get("HELIX_SECRETS_KEY"):
        master_key(); key_b64 = base64.b64encode(bytes.fromhex(os.environ["HELIX_SECRETS_KEY"]) if re.fullmatch(r"[0-9a-fA-F]{64}", os.environ["HELIX_SECRETS_KEY"].strip()) else base64.b64decode(os.environ["HELIX_SECRETS_KEY"])).decode()
    else:
        key_b64 = base64.b64encode(os.urandom(32)).decode()
    env_file.parent.mkdir(parents=True, exist_ok=True)
    tmp = env_file.with_name(env_file.name + f".{os.getpid()}.tmp")
    tmp.write_text(f"HELIX_SECRETS_KEY={key_b64}\n"); os.chmod(tmp, 0o600); tmp.replace(env_file); os.chmod(env_file, 0o600)
    return "created"

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--in", dest="src", default=os.environ.get("HELIX_SECRETS_FILE", "/etc/helix/secrets.json"))
    ap.add_argument("--out", dest="dst", default=os.environ.get("HELIX_SECRETS_ENC_FILE", "/etc/helix/secrets.enc.json"))
    ap.add_argument("--ensure-key", action="store_true")
    ap.add_argument("--env-file", default=os.environ.get("HELIX_SECRETS_ENV_FILE", "/etc/helix/secrets.env"))
    a = ap.parse_args()
    if a.ensure_key:
        state = ensure_key(Path(a.env_file))
        print(f"master key {state}; env file {a.env_file} (0600). Point the service at it with EnvironmentFile= (see docs/secret-store.md). Value not printed.")
        return 0
    src, dst = Path(a.src), Path(a.dst)
    if not src.is_file(): print(f"error: plaintext source not found: {src}", file=sys.stderr); return 1
    try: mapping = json.loads(src.read_text())
    except Exception: print("error: plaintext source is not valid JSON", file=sys.stderr); return 1
    if not isinstance(mapping, dict): print("error: plaintext source must be a JSON object", file=sys.stderr); return 1
    write_encrypted(mapping, dst, master_key())
    print(f"encrypted {len(mapping)} ref(s) -> {dst} (0600). Plaintext at {src} was NOT deleted; delete it yourself once verified.")
    return 0

if __name__ == "__main__": raise SystemExit(main())
