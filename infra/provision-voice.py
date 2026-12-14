#!/usr/bin/env python3
"""provision-voice.py — give a company its voice endpoint, idempotently.

A company can answer a call only when four things exist on the VPS:

    <slug>/identity                sk / pk / npub   (the /call page reads the npub)
    <slug>/env                     the agent's runtime env (LLM key, relay, card, seckey)
    agent-voice-<slug>.service     the systemd unit
    the unit                      enabled and started

helix-onboard.sh create writes all four inline. The self-serve API path
(dna-foundry/api/src/services/signup.ts::provisionCompany) writes only
<slug>/seckey, so every company it creates is invisible to the page and can
never ring — that is the "voice not enabled for this business" bug. This is
that missing step, pulled out of the shell so BOTH paths call ONE implementation.

One npub per business: an existing identity is reused; a company that has only a
seckey has its pubkey/npub derived from it (never a second identity minted).

    provision-voice.py <slug>            ensure the endpoint (idempotent)
    provision-voice.py --check <slug>    report what is present, change nothing
    provision-voice.py --force <slug>    rewrite env + unit, restart

Run it ON THE VPS (it needs systemctl and /opt/minipae).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from typing import NoReturn

COMPANIES = os.environ.get("HELIX_COMPANIES", "/etc/helix/companies")
RELAY = os.environ.get("HELIX_VOICE_RELAY", "wss://omokoda.duckdns.org:3443")
# Memory relays default to the signalling relay; override per deployment.
NIPAE_RELAYS = os.environ.get("HELIX_NIPAE_RELAYS", RELAY)
# HTTP bridge decision, explicit in every generated env: the agent-voice
# HTTP bridge (e.g. /chat, /prompt) is either loopback-only or off.
# Never unauthenticated-public. Invalid values fail provisioning closed.
VOICE_BRIDGE = os.environ.get("HELIX_VOICE_BRIDGE", "loopback")
SETTINGS = os.environ.get("HELIX_SETTINGS", "/etc/helix/settings.json")
STATE_ROOT = os.environ.get("HELIX_STATE_ROOT", "/var/lib/helix")
SYSTEMD_DIR = os.environ.get("HELIX_SYSTEMD_DIR", "/etc/systemd/system")
# Deployment paths differ per host (Contabo uses /opt/helixmain/...).
# Defaults keep the original host's layout; override per deployment.
# Per-company Ed25519 identity key: the key that signs binding records and
# invite tokens. NOT the bundle publishing key (HELIX_BUNDLE_KEY): different
# holder, different lifetime, different failure. Dir is root-only.
IDENTITY_KEY_DIR = os.environ.get("HELIX_IDENTITY_KEY_DIR", "/etc/helix/identity")
VENV_PY = os.environ.get("HELIX_AGENT_VOICE_PY", "/opt/agent-voice-venv/bin/python")
AGENT_DIR = os.environ.get("HELIX_AGENT_VOICE_DIR", "/opt/agent-voice")


def die(msg: str, code: int = 1) -> NoReturn:
    print(f"error: {msg}", file=sys.stderr)
    raise SystemExit(code)


# ── crypto: secp256k1 pubkey (minipae) + npub (bech32), same as helix-onboard ──

def pubkey_hex(sk_hex: str) -> str:
    candidates = [p for p in (os.environ.get("HELIX_MINIPAE_DIR", ""), "/opt/minipae", "/opt/agent-phone", "/opt/helixmain/repos/minipae", "/opt/helixmain/repos/agent-phone") if p]
    for p in candidates:
        if p not in sys.path:
            sys.path.insert(0, p)
    import minipae  # noqa: E402
    pk_int = minipae.pubkey_from_secret(int(sk_hex, 16))
    pk = pk_int if isinstance(pk_int, bytes) else pk_int.to_bytes(32, "big")
    return pk.hex()


CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]


def _polymod(v: list[int]) -> int:
    chk = 1
    for b in v:
        t = chk >> 25
        chk = (chk & 0x1FFFFFF) << 5 ^ b
        for i in range(5):
            chk ^= GEN[i] if ((t >> i) & 1) else 0
    return chk


def _hrp_expand(h: str) -> list[int]:
    return [ord(c) >> 5 for c in h] + [0] + [ord(c) & 31 for c in h]


def _conv(data: list[int], fb: int, tb: int) -> list[int]:
    acc = bits = 0
    ret: list[int] = []
    for v in data:
        acc = ((acc << fb) | v) & 0xFFFFFFFF
        bits += fb
        while bits >= tb:
            bits -= tb
            ret.append((acc >> bits) & ((1 << tb) - 1))
    if bits:
        ret.append((acc << (tb - bits)) & ((1 << tb) - 1))
    return ret


def _bech32(hrp: str, payload_hex: str) -> str:
    d5 = _conv(list(bytes.fromhex(payload_hex)), 8, 5)
    pm = _polymod(_hrp_expand(hrp) + d5 + [0] * 6) ^ 1
    ck = [(pm >> (5 * (5 - i))) & 31 for i in range(6)]
    return f"{hrp}1" + "".join(CHARSET[x] for x in d5 + ck)


def npub_of(pk_hex: str) -> str:
    return _bech32("npub", pk_hex)


def nsec_of(sk_hex: str) -> str:
    """Per-company nsec, derived from the company's OWN seckey.

    Memory identity is card-scoped: each business gets its own nsec keyed
    to its own identity file — never one unscoped platform key shared
    across businesses (which would merge every tenant's memory)."""
    return _bech32("nsec", sk_hex)


# ── the company identity key (Ed25519, per company) ─────────────────────────

def identity_key_dir() -> str:
    return os.environ.get("HELIX_IDENTITY_KEY_DIR", IDENTITY_KEY_DIR)


def identity_key_path(slug: str) -> str:
    """The PKCS8 PEM private key. Read by the signers (agent-voice, invite tokens)."""
    return os.path.join(identity_key_dir(), f"{slug}.ed25519.key")


def identity_pub_path(slug: str) -> str:
    """The raw 64-hex public key. Read by verifiers, which must not hold the key."""
    return os.path.join(identity_key_dir(), f"{slug}.ed25519.pub")


def _openssl(*args: str) -> subprocess.CompletedProcess:
    r = subprocess.run(["openssl", *args], capture_output=True, text=True, check=False)
    if r.returncode != 0:
        die(f"openssl {' '.join(args)} failed: {r.stderr.strip() or 'no output'}")
    return r


def identity_pubkey_hex(key_path: str) -> str:
    """Raw 32-byte public key as 64 hex, from a PKCS8 PEM Ed25519 key.

    DER is binary, so this call must not be decoded as text: the trailing 32
    bytes of the SubjectPublicKeyInfo ARE the raw Ed25519 key.
    """
    r = subprocess.run(
        ["openssl", "pkey", "-in", key_path, "-pubout", "-outform", "DER"],
        capture_output=True,
        check=False,
    )
    if r.returncode != 0:
        die(f"{key_path}: openssl could not read the key ({r.stderr.decode(errors='replace').strip()})")
    raw = r.stdout
    if len(raw) < 32:
        die(f"{key_path}: not an Ed25519 public key")
    return raw[-32:].hex()


def check_key_mode(path: str) -> None:
    """Refuse a key any other local account could read.

    A 0644 private key is not a warning: it is the key that will sign bindings
    and invites, so provisioning stops rather than continuing and reporting success.
    """
    st = os.lstat(path)
    if not os.path.isfile(path) or os.path.islink(path):
        die(f"{path}: identity key must be a regular file, not a symlink")
    mode = st.st_mode & 0o777
    if mode & 0o077:
        die(
            f"{path}: identity key is mode {oct(mode)[2:]}, must be 0600 "
            "(chmod 600 it, or delete it to have provisioning mint a new one)"
        )


def ensure_identity_key(slug: str) -> dict[str, str]:
    """Mint the company's Ed25519 identity key once; never overwrite, never print.

    Returns references only: paths, the public key hex, and whether it was created.
    The private bytes never enter this module's output, the env file, or a log.
    """
    d = identity_key_dir()
    os.makedirs(d, mode=0o750, exist_ok=True)
    try:
        os.chmod(d, 0o750)
    except OSError:
        pass  # not ours to chmod on a shared host; the file mode still holds

    key_path = identity_key_path(slug)
    pub_path = identity_pub_path(slug)

    if os.path.exists(key_path):
        check_key_mode(key_path)
        pub = identity_pubkey_hex(key_path)
        # The .pub sidecar is public by definition; keep it correct even if it
        # was lost or hand-edited, because verifiers pin from it.
        current = ""
        if os.path.isfile(pub_path):
            with open(pub_path) as fh:
                current = fh.read().strip()
        if current != pub:
            with open(pub_path, "w") as fh:
                fh.write(pub + "\n")
            os.chmod(pub_path, 0o644)
        return {"key_path": key_path, "pub_path": pub_path, "pubkey": pub, "created": "no"}

    # Generate to a 0600 file from the first byte it exists: openssl would write
    # 0644 for a moment otherwise, and a world-readable key is the thing we refuse.
    fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    os.close(fd)
    _openssl("genpkey", "-algorithm", "ed25519", "-out", key_path)
    os.chmod(key_path, 0o600)
    pub = identity_pubkey_hex(key_path)
    with open(pub_path, "w") as fh:
        fh.write(pub + "\n")
    os.chmod(pub_path, 0o644)
    return {"key_path": key_path, "pub_path": pub_path, "pubkey": pub, "created": "yes"}


def voice_bridge() -> str:
    if VOICE_BRIDGE not in ("loopback", "off"):
        die(f"HELIX_VOICE_BRIDGE must be 'loopback' or 'off', got {VOICE_BRIDGE!r}")
    return VOICE_BRIDGE


# ── inputs ────────────────────────────────────────────────────────────────────

def company_dir(slug: str) -> str:
    return os.path.join(COMPANIES, slug)


def load_seckey(slug: str) -> str:
    """The company's channel key. Prefer `identity` line 1, fall back to `seckey`."""
    d = company_dir(slug)
    for name in ("identity", "seckey"):
        p = os.path.join(d, name)
        if not os.path.isfile(p):
            continue
        first = (open(p).read().splitlines() or [""])[0].strip()
        if re.fullmatch(r"[0-9a-f]{64}", first):
            return first
    die(f"{slug}: no usable identity/seckey in {d}")
    raise AssertionError  # unreachable


def existing_npub(slug: str) -> str:
    p = os.path.join(company_dir(slug), "identity")
    if os.path.isfile(p):
        for line in open(p):
            if line.strip().startswith("npub1"):
                return line.strip()
    return ""


def llm_runtime(slug: str) -> tuple[str, str, str]:
    """base_url, model, key from the provider registry. Never prints the key.

    The address and the model come from the same slot as the credential
    ref, so a key for one provider is not paired with another provider's
    hardcoded address. The shipped default slot preserves the current
    DeepSeek-compatible endpoint for tenants that have not overridden it.
    """
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from provider_registry import RegistryError, resolve_llm_runtime
    try:
        got = resolve_llm_runtime(tenant=slug, settings_path=SETTINGS)
    except RegistryError as exc:
        die(str(exc))
    return got["base_url"], got["model"], got["key"]


def has_card(slug: str) -> bool:
    d = company_dir(slug)
    return os.path.isfile(os.path.join(d, "card.json")) or os.path.isfile(os.path.join(d, "CARD.md"))


def card_id_for(slug: str) -> str:
    """The company's CARD id — NOT necessarily the slug.

    Agent-Voice confirmed nothing reads NIPAE_NAMESPACE on its side;
    session_context.memory_namespace_for derives mem/card/<card_id>/
    from the CARD id itself. The emitted env must therefore carry the
    CARD's id (CARD.md frontmatter is canonical; card.json is its parsed
    view) or it would be inert whenever slug != card_id. Falls back to
    the slug only when no card exists yet."""
    d = company_dir(slug)
    md = os.path.join(d, "CARD.md")
    if os.path.isfile(md):
        in_frontmatter = False
        for line in open(md):
            if line.strip() == "---":
                if in_frontmatter:
                    break
                in_frontmatter = True
                continue
            if in_frontmatter:
                m = re.match(r"^id:\s*(\S+)\s*$", line)
                if m:
                    return m.group(1)
    cj = os.path.join(d, "card.json")
    if os.path.isfile(cj):
        try:
            cid = (json.load(open(cj)) or {}).get("id")
            if cid:
                return str(cid)
        except Exception:
            pass
    return slug


# ── writers ──────────────────────────────────────────────────────────────────

def card_sid_id(slug: str) -> str:
    """SID id declared by the card, or "" when the card has none.

    Never invented: SID issuance is the SID service's job, so a card without
    one leaves the var out entirely instead of writing a placeholder.
    """
    d = company_dir(slug)
    cj = os.path.join(d, "card.json")
    candidates = []
    if os.path.isfile(cj):
        try:
            card = json.load(open(cj)) or {}
            for holder in (card.get("identity") or {}, card):
                for key in ("sid_id", "sid"):
                    if isinstance(holder.get(key), str):
                        candidates.append(holder[key].strip())
        except Exception:
            pass
    for value in candidates:
        if value:
            return value
    return ""


def write_identity(slug: str, sk: str, pk: str, npub: str) -> str:
    p = os.path.join(company_dir(slug), "identity")
    if os.path.isfile(p):
        return "identity: present (reused)"
    with open(p, "w") as fh:
        fh.write(f"{sk}\n{pk}\n{npub}\n")
    os.chmod(p, 0o600)
    return "identity: written (sk/pk/npub)"


def write_env(slug: str, force: bool, npub: str = "") -> str:
    d = company_dir(slug)
    p = os.path.join(d, "env")
    if os.path.isfile(p) and not force:
        return "env: present (kept)"
    sk = load_seckey(slug)
    base_url, model, key = llm_runtime(slug)
    bridge = voice_bridge()
    # Protected minipae memory env (P1-8): the env file is the protected
    # store (chmod 0600 below, never printed). NIPAE_NSEC is derived from
    # THIS company's seckey; NIPAE_OWNER is its public npub; the namespace
    # is the one card-scoped minipae namespace; absent any of these the
    # agent's memory silently disables, which is exactly the gap closed.
    # LLM_BASE_URL / LLM_MODEL come from the provider registry (same JSON
    # the dashboard reads), not from a vendor literal in this script.
    # Identity references the runtime actually reads (helix-agent):
    # HELIX_CARD_ID is the bare card id (never a mem/ prefix), HELIX_CARD is
    # the card path, HELIX_SID_ID is the SID id verbatim when the card
    # declares one. acting_hash is deliberately NOT an env var: the runtime
    # must read it from the verified card, a copy here could drift.
    sid_id = card_sid_id(slug)
    # The identity key is REFERENCED, never copied: env is handed to the runtime
    # and read by anything that can read the process env, while the key must stay
    # in its 0600 file. Absent the file, the line is absent rather than empty, so
    # a deployment cannot silently claim an identity it does not have.
    key_path = identity_key_path(slug)
    pub_path = identity_pub_path(slug)
    identity_lines = ""
    if os.path.isfile(key_path):
        identity_lines = (
            f"HELIX_IDENTITY_KEY={key_path}\n"
            f"HELIX_IDENTITY_PUBKEY_FILE={pub_path}\n"
        )
    body = (
        f"HELIX_CARD_ID={card_id_for(slug)}\n"
        f"HELIX_CARD={d}/CARD.md\n"
        + (f"HELIX_SID_ID={sid_id}\n" if sid_id else "")
        + f"LLM_API_KEY={key}\n"
        f"LLM_BASE_URL={base_url}\n"
        f"LLM_MODEL={model}\n"
        f"AGENT_VOICE_RELAYS={RELAY}\n"
        f"AGENT_VOICE_STATE={STATE_ROOT}/{slug}\n"
        f"AGENT_VOICE_CARD={d}/CARD.md\n"
        f"AGENT_VOICE_SECKEY={sk}\n"
        f"DEEPSEEK_API_KEY={key}\n"
        f"NIPAE_NSEC={nsec_of(sk)}\n"
        f"NIPAE_OWNER={npub}\n"
        f"NIPAE_NAMESPACE=mem/card/{card_id_for(slug)}\n"
        f"NIPAE_RELAYS={NIPAE_RELAYS}\n"
        f"AGENT_VOICE_HTTP_BRIDGE={bridge}\n"
        + identity_lines
    )
    with open(p, "w") as fh:
        fh.write(body)
    os.chmod(p, 0o600)
    os.makedirs(f"{STATE_ROOT}/{slug}", exist_ok=True)
    return "env: written"


def write_unit(slug: str, force: bool) -> str:
    d = company_dir(slug)
    name = f"agent-voice-{slug}"
    p = os.path.join(SYSTEMD_DIR, f"{name}.service")
    desc = slug
    try:
        card = json.load(open(os.path.join(d, "card.json")))
        desc = (card.get("identity") or {}).get("name") or (card.get("name") or {}).get("value") or slug
    except Exception:
        pass
    if os.path.isfile(p) and not force:
        return f"unit: {name}.service present (kept)"
    unit = f"""[Unit]
Description=Helix Agent Voice — {desc}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile={d}/env
ExecStart={VENV_PY} -m agent_voice
WorkingDirectory={AGENT_DIR}
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
"""
    with open(p, "w") as fh:
        fh.write(unit)
    return f"unit: {name}.service written"


def activate(slug: str) -> str:
    name = f"agent-voice-{slug}"
    subprocess.run(["systemctl", "daemon-reload"], check=False)
    subprocess.run(["systemctl", "enable", "--now", name], check=False)
    r = subprocess.run(["systemctl", "is-active", name], capture_output=True, text=True, check=False)
    return f"{name}: {r.stdout.strip() or 'unknown'}"


# ── main ─────────────────────────────────────────────────────────────────────

def env_names(slug: str) -> dict[str, str]:
    """Env var NAMES -> values for non-secret config only (bridge). Secret
    values (keys, NIPAE_NSEC) are never returned or printed."""
    p = os.path.join(company_dir(slug), "env")
    out: dict[str, str] = {}
    if os.path.isfile(p):
        for line in open(p):
            if "=" in line:
                k, v = line.strip().split("=", 1)
                out[k] = v
    return out


VOICE_KEYS = {"voice_profile", "language", "greeting_enabled", "channels", "door_endpoints", "credential_ref"}
VOICE_SECRET_KEYS = {"api_key", "apikey", "apiKey", "secret", "token", "password", "nsec", "seckey", "private_key", "access_token", "keys"}
VOICE_CHANNELS = {"phone", "chat", "messaging"}


def read_voice_settings(slug: str) -> dict:
    """Per-company voice config from <company>/ai.json `voice` (refs only).

    Mirrors the API validator in settings.ts: unknown fields and literal
    keys are reported by FIELD name only (never a value) and the block is
    treated as invalid rather than partially read. Absent stays absent —
    provisioning invents no provider or voice default.
    """
    path = os.path.join(company_dir(slug), "ai.json")
    if not os.path.isfile(path):
        return {"present": False}
    try:
        doc = json.loads(open(path).read())
    except Exception:
        return {"present": True, "valid": False, "problem_field": "voice"}
    voice = doc.get("voice")
    if voice is None:
        return {"present": False}
    if not isinstance(voice, dict):
        return {"present": True, "valid": False, "problem_field": "voice"}
    for k in voice:
        if k in VOICE_SECRET_KEYS:
            return {"present": True, "valid": False, "problem_field": f"voice.{k}"}
        if k not in VOICE_KEYS:
            return {"present": True, "valid": False, "problem_field": f"voice.{k}"}
    for k, v in voice.items():
        if isinstance(v, str) and re.search(r"(sk-[A-Za-z0-9]|nsec1|-----BEGIN)", v):
            return {"present": True, "valid": False, "problem_field": f"voice.{k}"}
    if "channels" in voice and (not isinstance(voice["channels"], list) or any(c not in VOICE_CHANNELS for c in voice["channels"])):
        return {"present": True, "valid": False, "problem_field": "voice.channels"}
    if "credential_ref" in voice and voice["credential_ref"] not in (None, ""):
        ref = str(voice["credential_ref"])
        if not re.match(r"^(env|file|vault|kms|secret):", ref):
            return {"present": True, "valid": False, "problem_field": "voice.credential_ref"}
    out = {"present": True, "valid": True}
    for k in sorted(VOICE_KEYS):
        if k in voice:
            out[k] = voice[k]
    out["hasCredentialRef"] = bool(voice.get("credential_ref"))
    return out


def voice_summary(slug: str) -> str:
    v = read_voice_settings(slug)
    if not v.get("present"):
        return "voice=unset"
    if not v.get("valid"):
        return f"voice=invalid({v.get('problem_field')})"
    bits = [f"profile={v.get('voice_profile', '-')}", f"lang={v.get('language', '-')}",
            f"greeting={'on' if v.get('greeting_enabled') else 'off' if 'greeting_enabled' in v else '-'}",
            f"channels={','.join(v.get('channels', [])) or '-'}",
            f"cred_ref={'yes' if v.get('hasCredentialRef') else 'no'}"]
    return "voice=" + " ".join(bits)


def cmd_check(slug: str) -> None:
    d = company_dir(slug)
    ident = os.path.isfile(os.path.join(d, "identity"))
    sec = os.path.isfile(os.path.join(d, "seckey"))
    unit = os.path.isfile(os.path.join(SYSTEMD_DIR, f"agent-voice-{slug}.service"))
    npub = existing_npub(slug)
    names = env_names(slug)
    nipae = all(k in names for k in ("NIPAE_NSEC", "NIPAE_OWNER", "NIPAE_NAMESPACE", "NIPAE_RELAYS"))
    keyp = identity_key_path(slug)
    idkey = "N"
    if os.path.isfile(keyp):
        try:
            idkey = "Y" if (os.lstat(keyp).st_mode & 0o777) == 0o600 else "BAD-MODE"
        except OSError:
            idkey = "?"
    print(f"{slug}: identity={'Y' if ident else 'N'} seckey={'Y' if sec else 'N'} "
          f"unit={'Y' if unit else 'N'} card={'Y' if has_card(slug) else 'N'} npub={npub[:20] or '-'} "
          f"env={'Y' if names else 'N'} nipae_env={'Y' if nipae else 'N'} idkey={idkey} "
          f"bridge={names.get('AGENT_VOICE_HTTP_BRIDGE', 'missing')} {voice_summary(slug)}")


def cmd_provision(slug: str, force: bool) -> None:
    if not re.fullmatch(r"[a-z0-9-]+", slug):
        die(f"{slug!r} is not a valid company id")
    if not os.path.isdir(company_dir(slug)):
        die(f"{slug}: no company dir at {company_dir(slug)}")

    sk = load_seckey(slug)
    npub = existing_npub(slug)
    pk = pubkey_hex(sk)
    if not npub:
        npub = npub_of(pk)

    print(f"{slug}:")
    print(f"  npub: {npub}")
    print(f"  {write_identity(slug, sk, pk, npub)}")
    key = ensure_identity_key(slug)
    print(
        f"  identity key: {'created' if key['created'] == 'yes' else 'present (reused)'} "
        f"{key['key_path']} pub={key['pubkey']}"
    )
    print(f"  {voice_summary(slug)} (refs only; door endpoints: {sorted((read_voice_settings(slug).get('door_endpoints') or {}).keys()) or '-'})")
    print(f"  {write_env(slug, force, npub)}")
    print(f"  {write_unit(slug, force)}")
    print(f"  {activate(slug)}")
    if not has_card(slug):
        print("  note: no card yet — the agent will answer generically until one exists")


def main(argv: list[str]) -> None:
    if not argv:
        die("usage: provision-voice.py <slug> | --check <slug> | --force <slug>")
    if argv[0] == "--check":
        if len(argv) < 2:
            die("usage: provision-voice.py --check <slug>")
        return cmd_check(argv[1])
    if argv[0] == "--force":
        if len(argv) < 2:
            die("usage: provision-voice.py --force <slug>")
        return cmd_provision(argv[1], force=True)
    return cmd_provision(argv[0], force=False)


if __name__ == "__main__":
    main(sys.argv[1:])
