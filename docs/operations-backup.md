# Backup, restore, migrations, health (MASTER §14, OMO slice)

Code: `infra/company_backup.py` (backup/restore/verify/migrate),
`infra/health-check.py` (tri-state health). Tests:
`infra/test_company_backup.py`, `infra/test_operations_backup.py`.
The cross-repo/host central contract is at the bottom; other repos are
not read or edited by this slice.

```bash
python3 infra/company_backup.py backup --all --out ARCHIVE.tar.gz \
  [--companies-dir DIR] [--secrets-file PATH] [--sid-cards-dir DIR] \
  [--accounts-dir DIR] [--audit-path PATH] [--settings-file PATH] \
  [--metering-file PATH] [--provider-registry-file PATH]
python3 infra/company_backup.py restore --archive ARCHIVE.tar.gz --target-root DIR \
  [--company SLUG] [--overwrite] [--bindings-dir DIR] [--platform-dir DIR]
python3 infra/company_backup.py verify --archive ARCHIVE.tar.gz
python3 infra/company_backup.py migrate --archive OLD.tar.gz --out NEW.tar.gz
python3 infra/health-check.py [--company SLUG|--all] [--platform] [--format json|text]
```

## What a full-state archive holds (allow-list, nothing else)

| Section | Members | Notes |
| --- | --- | --- |
| Per company | `CARD.md`, `card.json`, `providers.json`, `ai.json`, `agent-bindings/*.json`, `usage/*.jsonl`, `economic-receipts.jsonl`, `call-budget/*.json`, `identity-bindings.json` (signed, when present) | Required: `CARD.md` + `card.json` per company |
| Secrets envelope | `secrets.enc.json` (only when a store existed) | Copied as-is; **the master key is never in any archive.** Decrypted in memory only, at restore/verify time |
| Platform (layout 2) | `accounts/*.json` (auth accounts), `audit/audit.jsonl[.N]` (all retained segments), `settings.json`, `metering-accounts.json`, `provider-registry.json` | Each member passes the plaintext-secret scan |
| **Never** | `operator-keys`, `session-secret`, master key, `api-keys.json`, any file not allow-listed | Recorded in every manifest under `platform.excluded` with reason `literal_credential_never_archived` |

A `settings.json` carrying a literal secret is **excluded by name**
(`literal_secret_refused` in the manifest and restore report) rather
than failing the whole backup or — worse — being archived. Fix the
settings file to reference-only, then re-backup.

## Restore safety

`read_archive` validates **before anything is written**: unsafe member
names (absolute/traversal/link) → `BACKUP_ARCHIVE_UNSAFE`; manifest
absence/invalid → `BACKUP_MANIFEST_MISSING`/`BACKUP_MANIFEST_INVALID`;
member missing vs manifest → `BACKUP_MEMBER_MISSING`; unlisted member →
`BACKUP_MEMBER_UNLISTED`; size/sha mismatch → `BACKUP_HASH_MISMATCH`.
Secrets must decrypt with the caller's key before staging; each company
tree is verified (card hash, bindings, registry, ledger) in a temp dir
and moved into place only on success. Non-empty targets refuse
(`RESTORE_TARGET_NONEMPTY`) unless `--overwrite`, which replaces only
the named company/platform members. Platform members land in
`--platform-dir` (default `<target-root>/../platform`) at mode `0600`.

## Layout versions and migration

Manifest `layout_version`: absent = **1** (legacy per-company archives,
still restorable), **2** = current (adds the platform section).
Refusals: newer-than-tool → `BACKUP_VERSION_UNSUPPORTED`; anything else
unrecognised (incl. wrong schema) → `BACKUP_LAYOUT_UNKNOWN`.
`migrate` rewrites a layout-1 archive as layout 2 with member bytes
unchanged (records `migrated_from_layout`); migrating a current archive
refuses `BACKUP_ALREADY_CURRENT`. There is no database in OMO state —
files are the state — so "migration" is exactly this archive-layout
step plus the API's own tenant-file loaders refusing unknown shapes.

## Retention/rotation

- Archive files themselves: retention is the operator's/collector's
  policy (see gaps). Suggested floor: keep the last **7 daily + 4 weekly**
  per environment on the host until off-host copies exist (gap B1).
- Inside the live tree, the audit ledger rotates by size
  (`HELIX_AUDIT_MAX_BYTES`, default 10MB; `HELIX_AUDIT_SEGMENTS`, default
  4) with the hash chain continuing across segments — backup includes
  every retained segment, so a restore re-verifies the whole kept chain.
- Restores never delete other companies or files outside the named
  company/platform members.

## Health check (tri-state, honest)

`infra/health-check.py` exits `0` all-ok / `1` any fail / `3` any skip
but no fail / `2` usage error. Per-company items (default run): data dir
readable, card hash recomputes, secrets store loadable (refs counted,
never valued), usage ledger self-consistent, bindings verified,
registry resolvable, disk headroom. With `--platform`: `api_reachable`
(`HELIX_HEALTH_API_URL`, default loopback `:3101/health`),
`gatekeeper_reachable` (`HELIX_HEALTH_GATEKEEPER_URL`, default
`:9100/held`), `audit_ledger_chain` (segmented chain recomputed).
Unreachable services are **`skip`** in dev/staging and **`fail`** when
`HELIX_ENVIRONMENT=prod` — absence is never reported as ok. A skip is
incomplete, never a pass (this is the §14 health contract the deploy
runbook's health proof relies on).

## Gaps — BLOCKED-USER / central (Bino/Contabo)

| # | Gap | Who unblocks |
| --- | --- | --- |
| B1 | Off-host archive storage + retention enforcement (today archives are host-local) | User decision (where) + host account |
| B2 | Scheduled backup + restore drills on the live host, alerting on health exit 1 | Host account (cron/systemd) — command contract above is what it calls |
| B3 | Cross-repo central manifest/catalogue of every repo's backup + health surface | Bino (reads no other repo from here, by design) |
| B4 | Encrypted-at-rest archive wrapping beyond the secret-store envelope (archives are `0600` gzip tar; contents are refs + encrypted envelope, but card/company data inside is plaintext-readable by whoever holds the file) | User decision if threat model requires; treating archives as secrets until then |
| B5 | Staging-environment backup target (own root per operations-environments.md) | Host account (gap E1) |

## Central contract (what each repo must satisfy to join)

1. **Allow-list archive**: enumerate state files explicitly; secrets and
   key material are referenced or envelope-copied, never literal; the
   master key never archives. Exclusions are recorded by name.
2. **Manifest with hashes**: every member listed with sha256+size;
   restore verifies all hashes and member shapes *before* writing,
   staging in temp dirs, refusing by named code on mismatch.
3. **Layout versioning**: archives carry a layout version; readers
   refuse unknown/future layouts by name; a `migrate` step rewrites old
   layouts with member bytes unchanged; current-layout migration
   refuses rather than no-ops silently.
4. **Tri-state health**: ok / failing-named / skip; skip is never a
   pass; exit codes distinguish fail (1) from incomplete (3); no secret
   values in output, refs and counts only.
5. **Restore proof**: a restore that re-verifies with the same loaders
   the running system uses, into a non-live target, is the only
   accepted evidence a backup works.
