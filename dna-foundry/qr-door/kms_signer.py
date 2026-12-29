"""Signer adapter for the QR door.

The memory signer is for tests. The AWS-shaped signer never opens a network
connection. A transport has to be passed in, and the default transport refuses.
No production key is loaded.
"""
from __future__ import annotations

from dataclasses import dataclass

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from signed_qr import FORMAT, _payload_error, canonical_json

AWS_ED25519 = "ED25519_SHA_512"
AWS_MESSAGE_TYPE = "RAW"


class SignerUnavailable(RuntimeError):
    """The adapter has no signer. This is the safe default."""


@dataclass(frozen=True)
class KmsSignRequest:
    key_id: str
    message: bytes
    message_type: str
    signing_algorithm: str
    endpoint: str | None


class RefusingTransport:
    """Does not call AWS, and does not sign."""

    def sign(self, request: KmsSignRequest) -> bytes:
        raise SignerUnavailable("kms_not_configured")


class MemorySigner:
    """Ephemeral Ed25519 key. The private key stays on this object."""

    def __init__(self, key_id: str) -> None:
        self.key_id = key_id
        self._private = Ed25519PrivateKey.generate()
        public = self._private.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw
        )
        self._public_hex = public.hex()

    def public_key_hex(self) -> str:
        return self._public_hex

    def sign(self, message: bytes) -> bytes:
        if not isinstance(message, bytes) or not message:
            raise ValueError("message must be bytes")
        return self._private.sign(message)


class AwsKmsSigner:
    """Build an Ed25519 KMS sign request and hand it to a transport.

    `endpoint` is recorded on the request so a test can see it. This class
    does not open that endpoint.
    """

    def __init__(self, key_id: str, public_hex: str, transport=None, endpoint: str | None = None) -> None:
        if len(bytes.fromhex(public_hex)) != 32:
            raise ValueError("invalid public key")
        self.key_id = key_id
        self._public_hex = public_hex.lower()
        self.transport = transport if transport is not None else RefusingTransport()
        self.endpoint = endpoint

    def public_key_hex(self) -> str:
        return self._public_hex

    def sign(self, message: bytes) -> bytes:
        if not isinstance(message, bytes) or not message:
            raise ValueError("message must be bytes")
        request = KmsSignRequest(
            key_id=self.key_id,
            message=message,
            message_type=AWS_MESSAGE_TYPE,
            signing_algorithm=AWS_ED25519,
            endpoint=self.endpoint,
        )
        signature = self.transport.sign(request)
        if not isinstance(signature, bytes) or len(signature) != 64:
            raise ValueError("kms signature must be 64 bytes")
        return signature


def build_token(signer, *, door_id: str, card_id: str, now: int, ttl: int, nonce: str,
                account_id: str | None = None, region: str | None = None) -> dict:
    if ttl <= 0 or ttl > 300:
        raise ValueError("ttl out of range")
    payload = {
        "v": 1,
        "door_id": door_id,
        "card_id": card_id,
        "account_id": account_id,
        "region": region,
        "nonce": nonce,
        "iat": now,
        "exp": now + ttl,
        "key_id": signer.key_id,
    }
    error = _payload_error(payload)
    if error:
        raise ValueError(error)
    signature = signer.sign(canonical_json(payload).encode("utf-8"))
    return {
        "format": FORMAT,
        "payload": payload,
        "signature": {
            "alg": "ed25519",
            "key_id": signer.key_id,
            "public_key": signer.public_key_hex(),
            "value": signature.hex(),
        },
    }
