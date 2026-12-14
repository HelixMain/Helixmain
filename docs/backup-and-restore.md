# Company backup, restore and health check (MASTER section 14)

One archive per company (or one for all companies), restore that proves
itself before anything is written, and one health command for the data
tree. Tools: `infra/backup-company.py`, `infra/restore-company.py`,
`infra/company_backup.py` (shared core), `infra/health-check.py`.
Tests: `infra/test_company_backup.py`.

## Backup

```bash
python3 infra/backup-company.py --company <slug> --out /var/backups/helix-<slug>.tar.gz
python3 infra/backup-company.py --all --out /var/backups/helix-all.tar.gz
```

Defaults read `HELIX_COMPANIES` (companies root), `HELIX_SECRETS_ENC_FILE`
(encrypted store, default `/etc/helix/secrets.enc.json`) and
`HELIX_SID_CARDS_DIR` (signed identity bindings). Override with
`--companies-dir`, `--secrets-file`, `--sid-cards-dir`.

Archive members per company: `CARD.md`, `card.json`, tenant
`providers.json`, `ai.json` (voice/communication settings, references
only), `agent-bindings/*.json`, `usage/*.jsonl` (usage ledger, refusals,
overflow), `call-budget/*.json`, and `identity-bindings.json` when a
signed binding file exists for the tenant. Plus a `manifest.json`
(member sizes + sha256, required members) and — copied as-is, never
decrypted, never with the master key — the encrypted secrets envelope
as `secrets.enc.json`. The archive file is written mode `0600`.

Allowlist only. Credential material is never archived: `api-keys.json`,
`env`, identity/session key files are excluded by construction (the
manifest records their names under `excluded_names`, never contents),
and a member that looks like a literal secret (raw key pattern, or a
literal value under a forbidden field in `ai.json`) refuses the backup
whole with `BACKUP_PLAINTEXT_SECRET`. Credential references
(`secret://...`, `env:...`) may appear; resolved values may not.

## Restore

```bash
HELIX_SECRETS_KEY=... python3 infra/restore-company.py \
  --archive /var/backups/helix-<slug>.tar.gz --target-root /etc/helix/companies \
  [--company <slug>] [--overwrite] [--bindings-dir /etc/helix/telephony/sid_cards]
```

`--target-root` is the companies root the company is restored into.
The encrypted store lands at `<target-root>/secrets.enc.json` (0600):
point `HELIX_SECRETS_ENC_FILE` there. Signed identity bindings stay in
the company dir as `identity-bindings.json`; `--bindings-dir` also
copies them to `<bindings-dir>/<slug>.json` (0600) for the telephony
door's existing file location.

Restore validates **before writing**, then stages and verifies, and
only then moves the company into place. Named fail-closed codes
(nothing written on any of these): `BACKUP_CORRUPT` (unreadable tar,
size/sha256 mismatch), `BACKUP_MEMBER_MISSING` /
`BACKUP_MEMBER_UNLISTED` / `BACKUP_MANIFEST_*`, `BACKUP_COMPANY_MISMATCH`
(archive holds a different slug than `--company`),
`RESTORE_TARGET_NONEMPTY` (company dir or a differing secrets envelope
already there; `--overwrite` replaces only that company and that
envelope), `SECRETS_KEY_MISSING` / `SECRETS_KEY_INVALID` (the envelope
must decrypt in memory with the caller's `HELIX_SECRETS_KEY`; restore
never writes plaintext and never mints a key).

Verification on the staged tree, via the existing code paths:
card `hash` and `acting_hash` recompute from `card.json` (canonical
JSON mirroring `dna-foundry/compiler/src/business-md.ts`) and agree
with `CARD.md` frontmatter and any stored card.json hashes; API
bindings name this company and the restored card hash; signed identity
bindings verify Ed25519 against their `signer_pubkey` (and
`HELIX_BINDING_SIGNER_PUBKEY` when set); usage ledger rows parse,
name this company and their file period, keep `unknown_price` costs
null, and totals (calls, tokens, known cost, unknown-price calls per
role/period) recompute from the ledger file; the tenant provider
registry loads through `provider_registry.load_layers`/`resolve_role`
and the secrets envelope decrypts through the same reader the API
uses.

## Health check

```bash
python3 infra/health-check.py [--company <slug> | --all] [--format text|json] [--min-free-mb N]
```

Per company: `data_dir_readable`, `card_hash_valid`,
`secrets_store_loadable`, `ledger_readable`, `bindings_verified`,
`registry_resolvable`; plus `disk_headroom` once (default minimum
50 MB, `HELIX_HEALTH_MIN_FREE_MB` or `--min-free-mb`). Exit `0` every
item ok, `1` any fail, `3` no fail but at least one skip (skip is
never a pass: e.g. a company with no ledger yet is `incomplete`), `2`
usage error. JSON carries the same counts and a one-line `summary`;
text ends with that line. Only references/booleans are printed.

## Honest limits

- **The archive itself is not encrypted** beyond the secrets envelope
  it carries: cards, ledger rows and config are plaintext inside the
  tar. It is written `0600`; protect and move it like company data.
- **No off-host storage and no scheduled snapshots**: this is a
  per-host file tool. Copying archives elsewhere and scheduling them
  are deployment decisions, not built in.
- The encrypted secrets envelope is **global** (one store for all
  tenants), so a single-company archive carries that envelope's
  ciphertext as-is. Without the master key it reveals no values; with
  it, it decrypts every tenant's refs. Treat the archive accordingly.
- Not archived (by design): `api-keys.json` and other login/session
  or identity key material, and the global metering accounts file
  behind the customer side of the usage view. After a restore,
  re-issue API keys and re-provision identity keys separately; the
  restored company data itself is complete without them.
- Card verification recomputes hashes in Python (same canonical form
  as the compiler); it does not run the compiler's CARD.md parser, so
  a CARD.md whose body text was edited without touching the hashed
  card fields is not detected here — the frontmatter/card agreement
  is what is proved.
