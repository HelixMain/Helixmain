# Signed QR production key plan

Status: plan only. No production key is generated here. The memory-only prototype in `signed_qr.py` stays the test double. Format remains `helix-qr-door/0.1-prototype` until a ceremony records a real `key_id`.

The signature is Ed25519 over the canonical payload bytes. A production signer has to produce that same 64-byte signature. A curve that is not Ed25519 does not verify against this prototype.

## Options

| Option | Private key leaves the box | Ed25519 | Fits this door | Note |
| --- | --- | --- | --- | --- |
| File on this VPS, mode 0600, root only | Yes, it is a file | Yes, in software | Weakest fit | Same machine as the API. A disk copy is a backup and a leak. |
| systemd credentials or an age-encrypted file | Yes, wrapped | Yes, in software | Temporary only | Still software. The wrap key has its own custody problem. |
| AWS KMS `ECC_NIST_EDWARDS25519` | No, sign via API | Yes | Best checked fit | `ED25519_SHA_512` with `MessageType` `RAW`. Public key can be downloaded. Source: AWS KMS supported algorithms, page current in the 2026-12 docs pass. |
| Cloud HSM or PKCS#11 token | Usually no | Confirm before ceremony | Only after a sign test | Do not assume the token has Ed25519. |
| Google Cloud KMS or Azure Key Vault | Not checked | Not confirmed this pass | Do not pick yet | This pass did not confirm an Ed25519 sign operation on those products. |

No account is created here. No key policy is applied. No KMS call is made.

## Ceremony

Two people. One operates, one watches. A ticket names the `door_id` values that this key may sign, the `not_before` time, and whether `not_after` is open.

1. Create the key inside the chosen signer. The private key is not exported and is not written into git, Library, or chat.
2. Download only the public key. Record `key_id`, the 32-byte raw public key as hex, and `sha256` of those raw bytes. That fingerprint is the audit name of the key.
3. Set the store row to `active` with `not_before`. The prototype rule stays: exactly one active in-window key may sign.
4. Both people sign the ceremony note. The note holds the fingerprint and the ticket id. It does not hold private key bytes.
5. Run the prototype verifier against one token signed by the production signer and one token signed by a throwaway test key. The throwaway key is discarded in the same sitting. A mismatch stops the ceremony. Do not point the live door at the key until that check passes.

## Rotation and revocation

Rotation mints a new `key_id`. The old key is `retire`d. Tokens whose `iat` is before `retired_at` still verify until they expire. New signatures use the new key only.

Revocation is the emergency path. It fails every token for that `key_id`, including ones already issued, and the private key is disabled in the signer. Revoke is not a substitute for expiry. Tokens still live at most 300 seconds.

Do not reuse a `key_id`. Do not keep two active keys in the same window.

## Backup

Back up the public key and the ceremony note. For AWS KMS, the backup of a non-exportable key is the key policy, the account recovery path, and a replica only if the product allows a replica without exporting the private key. Do not write a private-key PEM into this repo or into Library.

A software key on this VPS has no safe backup that is not also a second copy of the secret. That is why it is not the production choice.

## Audit

Append-only. Each sign line records time, `key_id`, fingerprint, `door_id`, `card_id`, `iat`, `exp`, and the nonce hash. It does not record the signature private input beyond the canonical payload hash, and it never records key bytes.

Each verify line records the result name from the prototype (`ok`, `expired`, `revoked`, `public_key_mismatch`, and the other existing refusals). A bad signature does not consume the nonce, matching the prototype.

The log is readable by the operator and writable by the signer process only. This plan does not create that log.

## What stays undone

No production key exists. The live door is unchanged. OMO `.git` is still not writable by this seat, so this file is local until root commits it.
