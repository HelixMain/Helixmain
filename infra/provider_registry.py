#!/usr/bin/env python3
"""Per-tenant provider registry.

One JSON shape for the dashboard (settings.ts) and for provisioning.
Vendor and model names live only in the registry files. This module
knows roles (llm, image, video, ...) and how to merge layers.

Resolution, highest wins: tenant aspect → tenant file → account file →
shipped defaults (agent-os/contracts/provider-registry.defaults.json).

Credential values never sit in a registry file. A slot carries a
credential_ref (env:NAME, secret://..., or derived:...). Raw keys in a
registry file fail closed.

    provider_registry.py --role llm [--tenant SLUG] [--format json|tsv]
    provider_registry.py --role llm --select [--capability llm.chat]
    provider_registry.py --health [--role llm] [--tenant SLUG]
    provider_registry.py --role llm --tenant SLUG --write-fragment PATH

--write-fragment writes three lines (base_url, model, key) mode 0600.
The default formats never print a secret.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

SCHEMA = "helix.provider-registry/1"
REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULTS_PATH = REPO_ROOT / "agent-os" / "contracts" / "provider-registry.defaults.json"

REF_RE = re.compile(
    # `#` because a secret reference names an item inside a store:
    # secret://llm/deepseek#api_key. Rejecting it would push a reader towards
    # inventing a translation to an env var name, which is the bug this form prevents.
    r"^(env:[A-Z_][A-Z0-9_]*|secret://[A-Za-z0-9_./:#-]+|derived:[a-z0-9-]+)$"
)
FORBIDDEN_KEYS = {
    "api_key", "apikey", "apiKey", "secret", "token", "password",
    "nsec", "keys", "private_key", "access_token", "seckey",
}
RAW_SECRET_RE = re.compile(r"(sk-[A-Za-z0-9]|nsec1|-----BEGIN)")
LEGACY_REFS = {"env:LLM_API_KEY", "env:DEEPSEEK_API_KEY", "env:DEEPSEEK_KEY", None}
SLOT_KEYS = {
    "adapter", "kind", "base_url", "model", "tier", "tiers", "fallback",
    "credential_ref", "relays", "bridge", "enabled", "capabilities",
    "max_output_tokens", "timeout_sec", "health",
}
HEALTH_KEYS = {"path", "method", "expect_status", "auth"}
FALLBACK_KEYS = {"model", "enabled", "capabilities", "tier"}
SUBSCRIPTION_KEYS = {"id", "label", "price_usd", "credential_ref", "enabled"}
MEMORY_KEYS = {"scope", "namespace", "retention", "adapter"}
DOC_KEYS = {"schema", "tenant", "providers", "scopes", "subscriptions", "memory", "notes"}
ROLES = (
    "llm", "image", "video", "jingle", "speech_tts", "speech_stt",
    "embeddings", "memory", "telephony", "web",
)
RETENTION_RE = re.compile(r"^(keep|session|ttl:[1-9][0-9]*[smhd])$")


class RegistryError(Exception):
    pass


def _die(msg: str) -> None:
    raise RegistryError(msg)


def defaults_path() -> Path:
    override = os.environ.get("HELIX_PROVIDER_REGISTRY_DEFAULTS", "").strip()
    return Path(override) if override else DEFAULTS_PATH


def account_path() -> Path | None:
    raw = os.environ.get("HELIX_PROVIDER_REGISTRY")
    if raw is not None and raw.strip() == "":
        return None
    return Path(raw) if raw else Path("/etc/helix/provider-registry.json")


def companies_dir() -> Path:
    raw = os.environ.get("HELIX_COMPANIES") or os.environ.get("HELIX_COMPANIES_DIR")
    return Path(raw) if raw else Path("/etc/helix/companies")


def secrets_path() -> Path | None:
    # Encrypted store only (owner decision 2026-12-14). The plaintext
    # HELIX_SECRETS_FILE / secrets.json is NEVER read as a fallback.
    raw = os.environ.get("HELIX_SECRETS_ENC_FILE")
    if raw is not None and raw.strip() == "":
        return None
    return Path(raw) if raw and raw.strip() else Path("/etc/helix/secrets.enc.json")


def _master_key() -> bytes:
    raw = (os.environ.get("HELIX_SECRETS_KEY") or "").strip()
    if not raw:
        raise ValueError("HELIX_SECRETS_KEY is not set")
    try:
        return bytes.fromhex(raw) if re.fullmatch(r"[0-9a-fA-F]{64}", raw) else __import__("base64").b64decode(raw, validate=True)
    except Exception as exc:
        raise ValueError("HELIX_SECRETS_KEY must decode to 32 bytes") from exc


def _read_secret_store() -> dict:
    """Decrypt the AES-256-GCM envelope in memory. Raises ValueError named
    (no value) on missing key/file or tampered ciphertext."""
    path = secrets_path()
    if path is None or not path.is_file():
        raise ValueError(f"encrypted secret store not found at {path}")
    try:
        import base64 as _b64
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        env = json.loads(path.read_text())
        if env.get("version") != 1 or env.get("alg") != "aes-256-gcm":
            raise ValueError("encrypted secret store envelope is malformed")
        key = _master_key()
        if len(key) != 32:
            raise ValueError("HELIX_SECRETS_KEY must decode to exactly 32 bytes")
        ct = _b64.b64decode(env["ciphertext"]) + _b64.b64decode(env["tag"])
        plain = AESGCM(key).decrypt(_b64.b64decode(env["iv"]), ct, None)
        blob = json.loads(plain.decode("utf8"))
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("encrypted secret store could not be decrypted (wrong key or tampered ciphertext)") from exc
    if not isinstance(blob, dict):
        raise ValueError("decrypted secret store must be a JSON object")
    return blob


def _load_json(path: Path, label: str) -> dict[str, Any]:
    try:
        doc = json.loads(path.read_text())
    except FileNotFoundError:
        _die(f"{label} not found: {path}")
    except json.JSONDecodeError as exc:
        _die(f"{label} is not valid JSON ({path}): {exc}")
    if not isinstance(doc, dict):
        _die(f"{label} must be a JSON object ({path})")
    _reject_raw_secrets(doc, str(path))
    schema = doc.get("schema")
    if schema is None:
        _die(f"{label} is missing `schema`; a registry document must say it is {SCHEMA}")
    if schema != SCHEMA:
        _die(f"{label} schema {schema!r} is not {SCHEMA}")
    unknown = set(doc) - DOC_KEYS
    if unknown:
        # Fail closed. Ignoring a field we do not understand is how a `enabled: false`
        # or a `scope: private` gets read as its opposite.
        _die(f"{label} has unknown top-level fields: {', '.join(sorted(unknown))}")
    tenant = doc.get("tenant")
    if tenant is not None and not isinstance(tenant, str):
        _die(f"{label} tenant must be a company id string or null, not {type(tenant).__name__}")
    _check_roles(doc.get("providers"), f"{label}.providers")
    for aspect, scoped in (doc.get("scopes") or {}).items():
        if not isinstance(scoped, dict):
            _die(f"{label}.scopes.{aspect} must be an object")
        _check_roles(scoped, f"{label}.scopes.{aspect}")
    return doc


def _check_roles(providers: Any, where: str) -> None:
    """The role list is closed. A typo would otherwise be a slot nobody serves,
    and the caller would quietly use a different provider than the owner chose."""
    if providers is None:
        return
    if not isinstance(providers, dict):
        _die(f"{where} must be an object")
    unknown = [role for role in providers if role not in ROLES]
    if unknown:
        _die(f"{where} names unknown role(s) {', '.join(sorted(unknown))}; known roles: {', '.join(ROLES)}")


def _reject_raw_secrets(node: Any, where: str) -> None:
    if isinstance(node, dict):
        for key, value in node.items():
            if key in FORBIDDEN_KEYS:
                _die(f"{where} contains {key}; registry files take credential_ref only")
            _reject_raw_secrets(value, where)
    elif isinstance(node, list):
        for item in node:
            _reject_raw_secrets(item, where)
    elif isinstance(node, str) and RAW_SECRET_RE.search(node):
        _die(f"{where} contains a raw secret; use a credential_ref")


def normalize_ref(ref: Any, where: str = "registry") -> Any:
    """One spelling in memory: the string form.

    The object form ({kind: env|file, name|path}) is what helix-agent emits; a
    reader accepts it and normalises here so nothing downstream has to know there
    are two ways to write the same reference. Neither form may carry a value.
    """
    if ref is None or isinstance(ref, str):
        return ref
    if not isinstance(ref, dict):
        _die(f"{where} credential_ref must be a string or an object")
    unknown = set(ref) - {"kind", "name", "path", "id"}
    if unknown:
        _die(f"{where} credential_ref has unknown fields: {', '.join(sorted(unknown))}")
    kind = ref.get("kind")
    if kind == "env":
        name = ref.get("name")
        if not isinstance(name, str):
            _die(f"{where} credential_ref kind=env needs `name`")
        return f"env:{name}"
    if kind == "file":
        path = ref.get("path")
        if not isinstance(path, str) or not path:
            _die(f"{where} credential_ref kind=file needs `path`")
        return f"file:{path}"
    if kind == "derived":
        # `id`, not `name`: a derived credential is not an environment variable, and
        # accepting `name` here is how a secret:// reference would get reinterpreted.
        ident = ref.get("id")
        if not isinstance(ident, str) or not ident:
            _die(f"{where} credential_ref kind=derived needs `id` (not `name`)")
        return f"derived:{ident}"
    _die(f"{where} credential_ref kind {kind!r} is not env, file, or derived")


def _check_ref(ref: Any, where: str) -> None:
    if ref is None:
        return
    if not isinstance(ref, str) or not (REF_RE.fullmatch(ref) or ref.startswith("file:/")):
        _die(f"{where} credential_ref {ref!r} is not env:, file:, secret://, or derived:")


def _merge_slot(base: dict[str, Any], overlay: dict[str, Any], where: str) -> dict[str, Any]:
    unknown = set(overlay) - SLOT_KEYS
    if unknown:
        _die(f"{where} has unknown slot fields: {', '.join(sorted(unknown))}")
    merged = dict(base)
    overlay = dict(overlay)
    if "credential_ref" in overlay:
        overlay["credential_ref"] = normalize_ref(overlay["credential_ref"], where)
    kind = overlay.pop("kind", None)
    if kind is not None:
        # `kind` is helix-agent's word for `adapter`. One slot naming both is a
        # contradiction; a higher layer naming `kind` over an inherited `adapter`
        # is just an override, which is what layering is for.
        same_layer = overlay.get("adapter")
        if same_layer is not None and same_layer != kind:
            _die(f"{where} names both adapter={same_layer!r} and kind={kind!r}; pick one")
        overlay["adapter"] = kind
    merged.update(overlay)
    _check_ref(merged.get("credential_ref"), where)
    if "adapter" not in merged or not merged["adapter"]:
        _die(f"{where} is missing adapter")
    _check_slot_limits(merged, where)
    _check_health(merged.get("health"), where)
    return merged


def _check_slot_limits(slot: dict[str, Any], where: str) -> None:
    """Type-check the fields a reader will hand to a caller.

    A slot whose `model` is an object (someone's nested model/provider section) or
    whose `tiers` is a list is not a slot; it is a different shape that happens to
    share key names. Checking here means such a document is refused at load instead
    of failing later inside a request.
    """
    for key in ("model", "base_url", "adapter"):
        if key in slot and slot[key] is not None and not isinstance(slot[key], str):
            _die(f"{where} {key} must be a string")
    tiers = slot.get("tiers")
    if tiers is not None:
        if not isinstance(tiers, dict) or any(not isinstance(v, str) for v in tiers.values()):
            _die(f"{where} tiers must be an object of {{tier: model}}, not a list")
    for key in ("max_output_tokens", "timeout_sec"):
        value = slot.get(key)
        if value is None:
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
            _die(f"{where} {key} must be a positive number")
    caps = slot.get("capabilities")
    if caps is not None and (not isinstance(caps, list) or any(not isinstance(c, str) for c in caps)):
        _die(f"{where} capabilities must be a list of names")


def _check_health(health: Any, where: str) -> None:
    """`health` is how a provider that does not serve /models is probed honestly.

    Absent means the generic probe. A block we do not fully understand is refused,
    because a probe built on a half-read config reports on something else.
    """
    if health is None:
        return
    if not isinstance(health, dict):
        _die(f"{where} health must be an object")
    unknown = set(health) - HEALTH_KEYS
    if unknown:
        _die(f"{where} health has unknown fields: {', '.join(sorted(unknown))}")
    path = health.get("path")
    if not isinstance(path, str) or not path.startswith("/"):
        _die(f"{where} health.path must be a path starting with /")
    method = health.get("method", "GET")
    if method not in ("GET", "HEAD"):
        _die(f"{where} health.method must be GET or HEAD")
    expect = health.get("expect_status")
    if expect is not None:
        values = expect if isinstance(expect, list) else [expect]
        if not values or any(isinstance(v, bool) or not isinstance(v, int) or not 100 <= v <= 599 for v in values):
            _die(f"{where} health.expect_status must be an HTTP status or a list of them")
    auth = health.get("auth", "bearer")
    if auth not in ("bearer", "none"):
        _die(f"{where} health.auth must be bearer or none")


def _read_optional(path: Path | None) -> dict[str, Any] | None:
    if path is None or not path.is_file():
        return None
    return _load_json(path, str(path))


def tenant_file(tenant: str | None) -> Path | None:
    if not tenant:
        return None
    return companies_dir() / tenant / "providers.json"


def load_layers(tenant: str | None = None) -> list[tuple[str, dict[str, Any]]]:
    layers: list[tuple[str, dict[str, Any]]] = [("defaults", _load_json(defaults_path(), "defaults"))]
    account = _read_optional(account_path())
    if account is not None:
        layers.append(("account", account))
    tenant_doc = _read_optional(tenant_file(tenant))
    if tenant_doc is not None:
        layers.append(("tenant", tenant_doc))
    return layers


def normalize_fallback(entries: Any) -> list[dict[str, Any]]:
    """One shape for fallback entries: {model, enabled, capabilities}.

    A plain string is the common case (another model on the same adapter); an
    object is what an operator needs when the alternative must also be disabled or
    restricted to some capabilities. Normalising here means selection never has to
    care which form the file used.
    """
    out: list[dict[str, Any]] = []
    if entries is None:
        return out
    if not isinstance(entries, list):
        _die("fallback must be a list")
    for item in entries:
        if isinstance(item, str):
            if not item:
                _die("fallback entries cannot be empty strings")
            out.append({"model": item, "enabled": True, "capabilities": None})
            continue
        if not isinstance(item, dict):
            _die("fallback entries must be strings or objects")
        unknown = set(item) - FALLBACK_KEYS
        if unknown:
            _die(f"fallback entry has unsupported fields {sorted(unknown)}")
        model = item.get("model")
        if not isinstance(model, str) or not model:
            _die("fallback object entries need a model")
        caps = item.get("capabilities")
        if caps is not None and not isinstance(caps, list):
            _die("fallback capabilities must be a list")
        out.append({
            "model": model,
            "enabled": item.get("enabled", True) is not False,
            "capabilities": caps,
        })
    return out


def _slot_enabled(merged: dict[str, Any]) -> bool:
    return merged.get("enabled", True) is not False


def _slot_capabilities(merged: dict[str, Any]) -> list[str] | None:
    caps = merged.get("capabilities")
    if caps is None:
        return None
    if not isinstance(caps, list):
        _die("capabilities must be a list")
    return caps


def resolve_role(
    role: str,
    tenant: str | None = None,
    aspect: str | None = None,
) -> dict[str, Any]:
    """Resolved slot plus source. No secret value."""
    merged: dict[str, Any] | None = None
    source = "defaults"
    for name, doc in load_layers(tenant):
        slot = (doc.get("providers") or {}).get(role)
        if isinstance(slot, dict):
            merged = _merge_slot(merged or {}, slot, f"{name}.{role}")
            source = name
        if name == "tenant" and aspect:
            scoped = ((doc.get("scopes") or {}).get(aspect) or {}).get(role)
            if isinstance(scoped, dict):
                merged = _merge_slot(merged or {}, scoped, f"tenant-aspect.{aspect}.{role}")
                source = "tenant-aspect"
    if merged is None:
        _die(f"no registry entry for role {role}")
    model = merged.get("model")
    tier = merged.get("tier")
    tiers = merged.get("tiers") or {}
    if tier:
        if tier not in tiers:
            _die(f"role {role} tier {tier!r} is not in tiers")
        model = tiers[tier]
    return {
        "role": role,
        "adapter": merged.get("adapter"),
        "base_url": merged.get("base_url"),
        "model": model,
        "tier": tier,
        "fallback": normalize_fallback(merged.get("fallback")),
        "tiers": dict(merged.get("tiers") or {}),
        "credential_ref": merged.get("credential_ref"),
        "enabled": _slot_enabled(merged),
        "capabilities": _slot_capabilities(merged),
        "max_output_tokens": merged.get("max_output_tokens"),
        "timeout_sec": merged.get("timeout_sec"),
        "health": normalize_health(merged.get("health")),
        "source": source,
        "tenant": tenant,
    }


def normalize_health(health: Any) -> dict[str, Any] | None:
    """One shape for a probe spec, or None for the generic GET /models."""
    if health is None:
        return None
    expect = health.get("expect_status")
    if expect is None:
        expect = [200, 201, 204]
    elif not isinstance(expect, list):
        expect = [expect]
    return {
        "path": health["path"],
        "method": health.get("method", "GET"),
        "expect_status": list(expect),
        "auth": health.get("auth", "bearer"),
    }


def health_spec(role: str, tenant: str | None = None) -> dict[str, Any]:
    """What to call to test this role. Never a secret, never a guess."""
    slot = resolve_role(role, tenant=tenant)
    spec = slot.get("health")
    if spec is None:
        base = (slot.get("base_url") or "").rstrip("/")
        spec = {"path": "/models", "method": "GET", "expect_status": [200, 201, 204], "auth": "bearer"}
    return {**spec, "base_url": (slot.get("base_url") or "").rstrip("/"), "timeout_sec": slot.get("timeout_sec")}


def served_roles() -> set[str]:
    """Roles this runtime can actually serve.

    The role list in the contract is a vocabulary; what one binary serves is a
    property of that binary. A shared account file may legitimately name `image` or
    `telephony` while a runtime only does `llm`, so those are carried at load and
    refused here, at selection, with a skip in health. Loading must not fail on
    them, or one file becomes unreadable by every runtime but the biggest.
    """
    raw = os.environ.get("HELIX_SERVED_ROLES", "").strip()
    if not raw:
        return set(ROLES)
    return {part.strip() for part in raw.split(",") if part.strip()}


class SelectionError(RegistryError):
    """No candidate can serve this request. Carries a card-protocol code so a
    caller can decide without parsing English."""

    def __init__(self, code: str, message: str, *, role: str, capability: str | None, skipped: list[dict[str, Any]]):
        super().__init__(message)
        self.code = code
        self.role = role
        self.capability = capability
        self.skipped = skipped


def select(
    role: str,
    tenant: str | None = None,
    capability: str | None = None,
    aspect: str | None = None,
) -> dict[str, Any]:
    """Pick the first candidate that is enabled AND declares the capability.

    Selection is explicit about refusals, because the alternative is a fallback
    that quietly uses a disabled provider (spending money the operator turned off)
    or answers a capability it never claimed. When nothing qualifies, the error
    names the capability and lists why each candidate was skipped.
    """
    served = served_roles()
    if role not in served:
        raise SelectionError(
            "PORT_UNSUPPORTED_CAPABILITY",
            f"role {role} is known but not served by this runtime (serving: {', '.join(sorted(served))})",
            role=role,
            capability=capability,
            skipped=[],
        )
    slot = resolve_role(role, tenant=tenant, aspect=aspect)
    candidates: list[dict[str, Any]] = [{
        "model": slot.get("model"),
        "tier": slot.get("tier"),
        "enabled": slot.get("enabled", True),
        "capabilities": slot.get("capabilities"),
        "kind": "primary",
    }]
    for entry in slot.get("fallback") or []:
        candidates.append({**entry, "tier": entry.get("tier"), "kind": "fallback"})

    skipped: list[dict[str, Any]] = []
    for candidate in candidates:
        model = candidate.get("model")
        if candidate.get("enabled") is False:
            skipped.append({"model": model, "reason": "disabled"})
            continue
        caps = candidate.get("capabilities")
        if capability and caps is not None and capability not in caps:
            skipped.append({"model": model, "reason": "capability_missing", "declared": list(caps)})
            continue
        return {
            "role": role,
            "adapter": slot.get("adapter"),
            "base_url": slot.get("base_url"),
            "model": model,
            "tier": candidate.get("tier"),
            "credential_ref": slot.get("credential_ref"),
            "capability": capability,
            "chosen": candidate.get("kind"),
            "max_output_tokens": slot.get("max_output_tokens"),
            "timeout_sec": slot.get("timeout_sec"),
            "health": slot.get("health"),
            "fallback": slot.get("fallback") or [],
            "source": slot.get("source"),
            "tenant": tenant,
        }

    if capability:
        raise SelectionError(
            "PORT_UNSUPPORTED_CAPABILITY",
            f"role {role} has no enabled candidate for capability {capability!r}",
            role=role,
            capability=capability,
            skipped=skipped,
        )
    raise SelectionError(
        "PORT_PROVIDER_ERROR",
        f"role {role} has no enabled candidate",
        role=role,
        capability=None,
        skipped=skipped,
    )


def memory_section(tenant: str | None = None) -> dict[str, Any] | None:
    """Where an agent may keep memory for this company, or None if unconfigured.

    `scope` is a boundary: private memory never enters a public bundle. A block
    that is present but incomplete is refused rather than defaulted, because the
    default that would apply (`public`? `private`?) decides who sees a customer's
    data, and that is not a decision to make silently.
    """
    chosen: Any = None
    source = None
    for name, doc in load_layers(tenant):
        if "memory" in doc:
            chosen = doc.get("memory")
            source = name
    if chosen is None:
        return None
    if not isinstance(chosen, dict):
        _die("memory must be an object")
    unknown = set(chosen) - MEMORY_KEYS
    if unknown:
        _die(f"memory has unknown fields: {', '.join(sorted(unknown))}")
    scope = chosen.get("scope")
    if scope not in ("private", "public"):
        _die("memory.scope must be private or public")
    namespace = chosen.get("namespace")
    if not isinstance(namespace, str) or not namespace or len(namespace) > 128:
        _die("memory.namespace must be a non-empty string (max 128)")
    retention = chosen.get("retention", "keep")
    if not isinstance(retention, str) or not RETENTION_RE.fullmatch(retention):
        _die(f"memory.retention {retention!r} must be keep, session, or ttl:N[s|m|h|d]")
    adapter = chosen.get("adapter")
    if adapter is not None and not isinstance(adapter, str):
        _die("memory.adapter must be a string")
    return {
        "scope": scope,
        "namespace": namespace,
        "retention": retention,
        "adapter": adapter,
        "source": source,
    }


def active_subscriptions(tenant: str | None = None) -> list[dict[str, Any]]:
    """Last layer that sets subscriptions replaces the list. enabled only."""
    chosen: list[Any] | None = None
    for _name, doc in load_layers(tenant):
        if "subscriptions" in doc:
            subs = doc.get("subscriptions")
            if not isinstance(subs, list):
                _die("subscriptions must be a list")
            chosen = subs
    out: list[dict[str, Any]] = []
    for item in chosen or []:
        if not isinstance(item, dict):
            _die("subscription entries must be objects")
        unknown = set(item) - SUBSCRIPTION_KEYS
        if unknown:
            _die(f"subscription {item.get('id')} has unknown fields: {', '.join(sorted(unknown))}")
        _check_ref(normalize_ref(item.get("credential_ref"), f"subscription {item.get('id')}"),
                   f"subscription {item.get('id')}")
        if item.get("enabled", True) is False:
            continue
        out.append({
            "id": item.get("id"),
            "label": item.get("label"),
            "price_usd": item.get("price_usd"),
            "credential_ref": item.get("credential_ref"),
            "enabled": True,
        })
    return out


def lookup_ref(ref: str | None) -> str:
    if not ref:
        return ""
    if ref.startswith("env:"):
        return os.environ.get(ref[4:], "") or ""
    if ref.startswith("file:"):
        path = Path(ref[5:])
        try:
            return path.read_text().strip()
        except OSError:
            return ""
    if ref.startswith("secret://"):
        # Encrypted store only; fail closed (empty) on any problem. Never the
        # plaintext file, never an env var guessed from the ref name.
        try:
            blob = _read_secret_store()
        except Exception:
            return ""
        value = blob.get(ref)
        return value if isinstance(value, str) else ""
    return ""


def legacy_key(settings_path: str | None = None) -> str:
    """Historical platform key. Used only for the shipped default ref."""
    for name in ("LLM_API_KEY", "DEEPSEEK_API_KEY", "DEEPSEEK_KEY"):
        value = os.environ.get(name)
        if value:
            return value
    path = settings_path or os.environ.get("HELIX_SETTINGS", "/etc/helix/settings.json")
    try:
        settings = json.loads(Path(path).read_text())
    except (OSError, json.JSONDecodeError):
        return ""
    keys = settings.get("keys") or {}
    provider = settings.get("provider") or ""
    if provider and isinstance(keys.get(provider), str) and keys[provider]:
        return keys[provider]
    for value in keys.values():
        if isinstance(value, str) and value:
            return value
    return ""


def resolve_key(ref: str | None, settings_path: str | None = None) -> str:
    found = lookup_ref(ref)
    if found:
        return found
    if ref in LEGACY_REFS:
        return legacy_key(settings_path)
    return ""


def resolve_llm_runtime(
    tenant: str | None = None,
    settings_path: str | None = None,
) -> dict[str, str]:
    """base_url, model, and key for the llm role. Key may be empty."""
    slot = resolve_role("llm", tenant=tenant)
    base_url = slot.get("base_url") or ""
    model = slot.get("model") or ""
    if not base_url or not model:
        _die("llm slot needs base_url and model from the registry")
    key = resolve_key(slot.get("credential_ref"), settings_path)
    if not key:
        ref = slot.get("credential_ref")
        _die(f"llm credential_ref {ref} did not resolve (no raw key is read from the registry)")
    if "\n" in key or "\r" in key:
        _die("resolved llm key contains a newline")
    return {"base_url": base_url, "model": model, "key": key, "source": slot["source"],
            "credential_ref": slot.get("credential_ref") or ""}


def public_registry(tenant: str | None = None) -> dict[str, Any]:
    """Names, refs, and hasCredential only. Safe to print."""
    defaults = _load_json(defaults_path(), "defaults")
    roles = sorted((defaults.get("providers") or {}).keys())
    # Include roles that appear only on higher layers.
    for _name, doc in load_layers(tenant):
        for role in (doc.get("providers") or {}):
            if role not in roles:
                roles.append(role)
    providers = {}
    for role in roles:
        slot = resolve_role(role, tenant=tenant)
        ref = slot.get("credential_ref")
        providers[role] = {
            "adapter": slot["adapter"],
            "base_url": slot.get("base_url"),
            "model": slot.get("model"),
            "fallback": [f["model"] for f in (slot.get("fallback") or [])],
            "fallback_detail": slot.get("fallback") or [],
            "enabled": slot.get("enabled", True),
            "capabilities": slot.get("capabilities"),
            "max_output_tokens": slot.get("max_output_tokens"),
            "timeout_sec": slot.get("timeout_sec"),
            "health": slot.get("health"),
            "credential_ref": ref,
            "hasCredential": bool(lookup_ref(ref)) if ref else False,
            "source": slot["source"],
        }
    subs = []
    for item in active_subscriptions(tenant):
        ref = item.get("credential_ref")
        subs.append({
            **item,
            "hasCredential": bool(lookup_ref(ref)) if ref else False,
        })
    return {
        "schema": SCHEMA,
        "tenant": tenant,
        "providers": providers,
        "subscriptions": subs,
        "memory": memory_section(tenant),
    }


def write_fragment(path: str, tenant: str | None, settings_path: str | None = None) -> None:
    runtime = resolve_llm_runtime(tenant, settings_path)
    body = runtime["base_url"] + "\n" + runtime["model"] + "\n" + runtime["key"] + "\n"
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    fd = os.open(path, flags, 0o600)
    try:
        os.write(fd, body.encode())
    finally:
        os.close(fd)


def _emit(role: str, tenant: str | None, fmt: str) -> None:
    slot = resolve_role(role, tenant=tenant)
    if fmt == "tsv":
        print("\t".join([
            slot.get("base_url") or "",
            slot.get("model") or "",
            slot.get("credential_ref") or "",
            slot.get("source") or "",
        ]))
        return
    if fmt == "json":
        print(json.dumps(slot, indent=2))
        return
    _die(f"unknown format {fmt}")


def main(argv: list[str]) -> None:
    role = "llm"
    role_given = False
    tenant: str | None = None
    fmt = "json"
    capability: str | None = None
    select_mode = False
    health_mode = False
    fragment: str | None = None
    settings_path: str | None = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else ""
        if arg == "--role":
            role = nxt
            role_given = True
            i += 2
        elif arg == "--tenant":
            tenant = nxt or None
            i += 2
        elif arg == "--capability":
            capability = nxt or None
            i += 2
        elif arg == "--select":
            select_mode = True
            i += 1
        elif arg == "--format":
            fmt = nxt
            i += 2
        elif arg == "--write-fragment":
            fragment = nxt
            i += 2
        elif arg == "--settings":
            settings_path = nxt
            i += 2
        elif arg == "--health":
            health_mode = True
            i += 1
        elif arg == "--public":
            print(json.dumps(public_registry(tenant), indent=2))
            return
        else:
            _die(f"unknown argument {arg}")
    if fragment:
        write_fragment(fragment, tenant, settings_path)
        return
    if health_mode:
        try:  # noqa: PLC0415 - imported only when asked
            from . import provider_health as health
        except ImportError:  # run as a script, not as a package
            import provider_health as health  # type: ignore[no-redef]

        # Without an explicit --role, --health checks EVERY role: a health command
        # that silently checks one provider is how the others stay broken.
        results = [health.probe(role, tenant=tenant)] if role_given else health.probe_all(tenant)
        report = health.summarize(results)
        if fmt == "text":
            for item in results:
                print(f"{item['role']:<12} {item['status']:<5} {item['code'] or '-':<26} {item['detail']}")
            print(f"ok={report['ok']} complete={report['complete']} counts={report['counts']}")
        else:
            print(json.dumps(report, indent=2))
        # Exit non-zero when something failed, so a script can gate on it. Skips do
        # not fail the run: "not contacted" is a fact to report, not an incident.
        if not report["ok"]:
            sys.exit(1)
        return
    if select_mode:
        try:
            chosen = select(role, tenant=tenant, capability=capability)
        except SelectionError as exc:
            # A refusal is a value: code first, then the reason, never a traceback.
            print(json.dumps({"ok": False, "code": exc.code, "reason": str(exc), "skipped": exc.skipped}))
            sys.exit(2)
        print(json.dumps({"ok": True, **chosen}, indent=2))
        return
    _emit(role, tenant, fmt)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except RegistryError as exc:
        print(f"error: {exc}", file=sys.stderr)
        raise SystemExit(1) from exc
