"""Signed QR door tokens. Prototype only.

A token is a canonical payload plus an Ed25519 signature. Tests generate
keys in memory and discard them. This module does not read a production
key file and does not print key material.
"""
from __future__ import annotations

import json
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives import serialization

FORMAT = "helix-qr-door/0.1-prototype"
MAX_TTL_SECONDS = 300
SLUG = __import__("re").compile(r"^[a-z0-9][a-z0-9._:-]{0,80}$")
NONCE = __import__("re").compile(r"^[0-9a-f]{32}$")


def canonical_json(value) -> str:
    """Sorted compact JSON. Null stays null. Non-integers are refused."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=True, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        parts = []
        for key in sorted(value):
            if not isinstance(key, str):
                raise TypeError("canonical object keys must be strings")
            parts.append(canonical_json(key) + ":" + canonical_json(value[key]))
        return "{" + ",".join(parts) + "}"
    raise TypeError("canonical payload does not accept this value")


@dataclass
class DoorKey:
    key_id: str
    public_hex: str
    status: str
    not_before: int
    not_after: int | None
    retired_at: int | None
    _private: Ed25519PrivateKey | None

    def public_key(self) -> Ed25519PublicKey:
        return Ed25519PublicKey.from_public_bytes(bytes.fromhex(self.public_hex))


class MemoryKeyStore:
    """In-memory custody. One active signing key at a time."""

    def __init__(self) -> None:
        self._keys: dict[str, DoorKey] = {}

    def generate(self, key_id: str, *, not_before: int, not_after: int | None = None) -> str:
        if not SLUG.fullmatch(key_id):
            raise ValueError("invalid key id")
        if key_id in self._keys:
            raise ValueError("key id already exists")
        private = Ed25519PrivateKey.generate()
        public = private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        self._keys[key_id] = DoorKey(
            key_id=key_id,
            public_hex=public.hex(),
            status="active",
            not_before=not_before,
            not_after=not_after,
            retired_at=None,
            _private=private,
        )
        return key_id

    def register_public(self, key_id: str, public_hex: str, *, not_before: int,
                        not_after: int | None = None, status: str = "active") -> None:
        """Trust a public key only. This cannot sign."""
        if not SLUG.fullmatch(key_id):
            raise ValueError("invalid key id")
        if key_id in self._keys:
            raise ValueError("key id already exists")
        if status not in ("active", "retired", "revoked"):
            raise ValueError("invalid key status")
        try:
            raw = bytes.fromhex(public_hex)
        except ValueError as exc:
            raise ValueError("invalid public key") from exc
        if len(raw) != 32:
            raise ValueError("invalid public key")
        self._keys[key_id] = DoorKey(
            key_id=key_id,
            public_hex=raw.hex(),
            status=status,
            not_before=not_before,
            not_after=not_after,
            retired_at=None,
            _private=None,
        )

    def get(self, key_id: str) -> DoorKey | None:
        return self._keys.get(key_id)

    def signing_key(self, now: int) -> DoorKey:
        chosen = [
            key for key in self._keys.values()
            if key.status == "active" and _in_window(key, now) and key._private is not None
        ]
        if len(chosen) != 1:
            raise RuntimeError("store must have exactly one active signing key")
        return chosen[0]

    def retire(self, key_id: str, *, at: int) -> None:
        key = self._require(key_id)
        if key.status != "active":
            raise RuntimeError("only an active key can be retired")
        key.status = "retired"
        key.retired_at = at

    def revoke(self, key_id: str) -> None:
        key = self._require(key_id)
        key.status = "revoked"
        key._private = None

    def _require(self, key_id: str) -> DoorKey:
        key = self._keys.get(key_id)
        if key is None:
            raise KeyError(key_id)
        return key


class MemoryNonceStore:
    def __init__(self) -> None:
        self._seen: set[str] = set()

    def consume(self, nonce: str) -> bool:
        if nonce in self._seen:
            return False
        self._seen.add(nonce)
        return True


def _in_window(key: DoorKey, moment: int) -> bool:
    if moment < key.not_before:
        return False
    if key.not_after is not None and moment >= key.not_after:
        return False
    return True


def _payload_error(payload: dict) -> str | None:
    required = ("v", "door_id", "card_id", "account_id", "region", "nonce", "iat", "exp", "key_id")
    if not isinstance(payload, dict) or set(payload) != set(required):
        return "bad_shape"
    if payload["v"] != 1:
        return "bad_shape"
    for field in ("door_id", "card_id", "key_id"):
        if not isinstance(payload[field], str) or not SLUG.fullmatch(payload[field]):
            return "bad_shape"
    for field in ("account_id", "region"):
        value = payload[field]
        if value is not None and (not isinstance(value, str) or not SLUG.fullmatch(value)):
            return "bad_shape"
    if not isinstance(payload["nonce"], str) or not NONCE.fullmatch(payload["nonce"]):
        return "bad_shape"
    if not isinstance(payload["iat"], int) or not isinstance(payload["exp"], int):
        return "bad_shape"
    if payload["exp"] <= payload["iat"] or payload["exp"] - payload["iat"] > MAX_TTL_SECONDS:
        return "bad_ttl"
    return None


def issue(store: MemoryKeyStore, *, door_id: str, card_id: str, now: int, ttl: int,
          nonce: str, account_id: str | None = None, region: str | None = None) -> dict:
    if ttl <= 0 or ttl > MAX_TTL_SECONDS:
        raise ValueError("ttl out of range")
    key = store.signing_key(now)
    payload = {
        "v": 1,
        "door_id": door_id,
        "card_id": card_id,
        "account_id": account_id,
        "region": region,
        "nonce": nonce,
        "iat": now,
        "exp": now + ttl,
        "key_id": key.key_id,
    }
    error = _payload_error(payload)
    if error:
        raise ValueError(error)
    signed = canonical_json(payload).encode("utf-8")
    signature = key._private.sign(signed)
    return {
        "format": FORMAT,
        "payload": payload,
        "signature": {
            "alg": "ed25519",
            "key_id": key.key_id,
            "public_key": key.public_hex,
            "value": signature.hex(),
        },
    }


def verify(token: dict, store: MemoryKeyStore, nonces: MemoryNonceStore, *, now: int) -> tuple[bool, str]:
    if not isinstance(token, dict):
        return False, "bad_shape"
    payload = token.get("payload")
    signature = token.get("signature")
    if not isinstance(payload, dict) or not isinstance(signature, dict):
        return False, "bad_shape"
    error = _payload_error(payload)
    if error:
        return False, error
    if now < payload["iat"]:
        return False, "not_yet_valid"
    if now >= payload["exp"]:
        return False, "expired"
    if signature.get("alg") != "ed25519" or signature.get("key_id") != payload["key_id"]:
        return False, "bad_shape"
    key = store.get(payload["key_id"])
    if key is None:
        return False, "key_unknown"
    if key.status == "revoked":
        return False, "key_revoked"
    if signature.get("public_key") != key.public_hex:
        return False, "public_key_mismatch"
    if key.status == "retired":
        if key.retired_at is None or payload["iat"] >= key.retired_at or payload["iat"] < key.not_before:
            return False, "key_retired"
    elif key.status != "active" or not _in_window(key, payload["iat"]):
        return False, "key_inactive"
    raw_sig = signature.get("value")
    if not isinstance(raw_sig, str) or len(raw_sig) != 128:
        return False, "bad_shape"
    try:
        key.public_key().verify(bytes.fromhex(raw_sig), canonical_json(payload).encode("utf-8"))
    except Exception:
        return False, "signature_invalid"
    if not nonces.consume(payload["nonce"]):
        return False, "nonce_reused"
    return True, "ok"
