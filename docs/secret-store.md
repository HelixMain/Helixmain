# Encrypted provider credential store (owner decision 2026-12-14)

`secret://…` refs resolve from one encrypted file, never from plaintext JSON.

- Format: `/etc/helix/secrets.enc.json`, mode `0600`, `{version:1, alg:"aes-256-gcm", iv, tag, ciphertext}` (AES-256-GCM over the JSON ref→value map). The same envelope is read by the TypeScript API (`dna-foundry/api/src/services/secretStore.ts`) and by Python provisioning (`infra/provider_registry.py`).
- Master key: 32 bytes in the `HELIX_SECRETS_KEY` environment variable (base64 or hex, length validated; a bad length refuses). Decryption is in memory only; no decrypted copy is written.
- Provision the key idempotently, like the identity key: `infra/encrypt-secrets.py --ensure-key` creates `/etc/helix/secrets.env` (0600) once and reuses it. Point the service at it with systemd `EnvironmentFile=/etc/helix/secrets.env` (then `HELIX_SECRETS_KEY` is in the service environment). The value is never printed by the tool.
- Migrate once: `infra/encrypt-secrets.py` encrypts the existing `/etc/helix/secrets.json` into the envelope. It does **not** delete the plaintext — the owner deletes it after verifying a provider call resolves. Readers never fall back to plaintext (`HELIX_SECRETS_FILE` is ignored for `secret://` refs).
- Fail closed: missing/invalid key, missing file, or tampered ciphertext ⇒ `hasCredential` is false and resolution refuses with a named error naming the ref only. No default provider is silently chosen and no value is echoed in errors or logs.
- Dashboard/API payloads carry only `hasCredential` booleans and refs — never values. The dashboard stores no credential in web storage (tested: `dashboard/test/noCredentialStorage.test.mjs`).

Honest limits: the master key protects the file at rest, not a process that already holds it in memory; env-file/systemd handling is deployment-owned; key rotation means re-encrypting with a new key (no in-place rotation tool yet).
