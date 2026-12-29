# Signed QR door — plan and prototype

Status: prototype only. Not wired to the live door, the directory, or a production key.

## Payload

A token has `format`, `payload`, and `signature`. The signed bytes are the canonical payload, not the signature object.

| Field | Rule |
|---|---|
| `v` | `1` |
| `door_id`, `card_id`, `key_id` | Slug. No invented id is filled in. |
| `account_id`, `region` | String slug or `null`. Null stays null. |
| `nonce` | 32 lowercase hex. One use. |
| `iat`, `exp` | Integers. Lifetime is 1 to 300 seconds. |
| `signature.alg` | `ed25519` |
| `signature.public_key` | 32-byte raw public key, hex. Must match the store for `key_id`. |
| `signature.value` | 64-byte signature, hex, over the canonical payload. |

Canonical JSON sorts keys, uses compact separators, and keeps null. A float is refused.

## Key custody

Keys live in a store, not in the QR image and not in this repo. The prototype store is memory-only.

- Exactly one key may be `active` and inside its time window. Signing refuses any other count.
- `retire` stops new signatures. Tokens issued before `retired_at` still verify until they expire.
- `revoke` fails every token for that key, including ones already issued, and drops the private key from the store.
- The verifier uses the store's public key. A token that carries a different public key is refused.

## Verifier order

1. Shape and lifetime.
2. Not before `iat`, and not at or after `exp`.
3. Key known, not revoked, and valid at `iat`.
4. Signature check.
5. Nonce consume. A bad signature does not burn the nonce.

## What this is not

No production key is loaded. Tests call `Ed25519PrivateKey.generate()` and do not print the key. Nothing is published. The live QR lane is unchanged.

## Signer adapter

`kms_signer.py` is the production-shaped adapter. `MemorySigner` is ephemeral and test-only. `AwsKmsSigner` builds an `ED25519_SHA_512` request with message type `RAW` and gives it to an injected transport. The default transport refuses. The class does not open a network connection.

`verifier_endpoint.py` checks tokens on `127.0.0.1` only, `POST /v1/verify`. It uses `register_public`, so the verifier does not hold a private key. It is not wired to port 3101 or the live door.
