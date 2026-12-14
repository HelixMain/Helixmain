# Environments: dev / staging / prod (MASTER §14)

Definition written 2026-12-14. This page says what the three names mean
for THIS system today — one Contabo host, loopback services — and names
honestly what does not exist yet. Env entries are **names only, never
values**. Ports/bind evidence lives in `docs/install-and-recovery.md`
(the measured table); backup/restore/health in `docs/backup-and-restore.md`.

## What exists today

| Name | Host | Services | Data | Who/what runs it |
| --- | --- | --- | --- | --- |
| **dev** | Developer box (this machine class) | API `127.0.0.1:3101` (ephemeral `HELIX_PORT` under test), vite dashboard `[::1]:5173`, gatekeeper `127.0.0.1:9100` when built | Throwaway or fixture roots (`HELIX_*` dirs pointed at temp dirs by the test harness) | Developer/agent running suites; nothing here is reachable off-box |
| **staging** | **Does not exist as a separate host today.** | — | — | See definition below; the name is reserved and the API already boots as it (`HELIX_ENVIRONMENT=staging` names itself at startup) |
| **prod** | Contabo host (single VPS) | nginx HTTPS front door (`127.0.0.1:8443` vhost, repo copy `infra/nginx-helixmain.conf`) proxying to loopback API `:3101` and gatekeeper `:9100`; FreeSWITCH and OpenBot fork are host services outside this repo's listeners | The live companies root + accounts/secrets files on that host | Operator-run services on the host account; Bino syncs this repo to the host |

Everything binds loopback. The only public door is the nginx vhost on
the Contabo host. There is no `0.0.0.0` listener in OMO code and the API
host is hard-coded `127.0.0.1` in `app.listen` — making it configurable
would be a different change, reviewed as one.

## The environment knob (enforced in code)

`HELIX_ENVIRONMENT=dev|staging|prod` (`services/environment.ts`, checked
at API boot before anything listens; unset = `dev`):

- unknown name → boot refused: `unknown_environment` (a typo must never
  silently run as dev against staging/prod data, or vice versa);
- `prod` + `HELIX_INSECURE_COOKIES=1` → boot refused:
  `insecure_cookies_in_prod` (that knob drops the `Secure` cookie flag
  for http loopback dev/test; prod is only reached over HTTPS);
- every boot logs `helix api starting (environment=<name>)`.

Tests: `dna-foundry/api/test/environment.test.mjs` (unit + real boot
refusal + startup-log naming).

## Per-environment config knobs (names only)

| Concern | Knob(s) | dev | staging (when built) | prod |
| --- | --- | --- | --- | --- |
| Environment name | `HELIX_ENVIRONMENT` | unset or `dev` | `staging` | `prod` |
| API port | `HELIX_PORT` | ephemeral in tests, 3101 ad hoc | a distinct port on the host (same loopback rule) | 3101 behind nginx |
| Tenant data root | `HELIX_COMPANIES` / `HELIX_COMPANIES_DIR`, `HELIX_CARD_ROOT` | temp/fixture dirs | **its own root, never the prod root** | the live companies root |
| Accounts, admin, affiliates | `HELIX_ACCOUNTS_DIR`/`HELIX_ACCOUNTS_PATH`, `HELIX_ADMIN_FILE`, `HELIX_AFFILIATE_PATH` | temp | own files | live files |
| Secrets store | `HELIX_SECRETS_FILE`, `HELIX_SECRETS_ENC_FILE`, `HELIX_SECRETS_KEY` (reference material only — values never in repo/docs) | test values in temp | own store | host-only store |
| Session + identity keys | `HELIX_SESSION_SECRET_FILE`, `HELIX_IDENTITY_KEY_DIR`/`HELIX_IDENTITY_KEY_FILE`, `HELIX_BUNDLE_KEY` | temp | own keys — **never copy prod keys to staging** | host keys |
| Public origin | `HELIX_RP_ID`, `HELIX_RP_ORIGIN`, `HELIX_PUBLIC_SITE` | `127.0.0.1` origin | staging hostname origin | live hostname origin |
| Cookie security | `HELIX_INSECURE_COOKIES` | `1` allowed (http loopback) | `1` only if behind plain-http loopback testing | **must be unset** (boot refuses otherwise) |
| Provider registry | `HELIX_PROVIDER_REGISTRY`, `HELIX_PROVIDER_REGISTRY_DEFAULTS`, `HELIX_USAGE_FILE`, `HELIX_RATE_LIMITS_FILE` | defaults/fixtures | staging files (free-tier seeds) | live files |
| Audit log | `HELIX_AUDIT_PATH` | temp | own log | live log |

## Shared vs isolated

**Isolated per environment (never shared):** tenant roots and card
trees, accounts/admin files, secrets stores and keys, session secrets,
audit logs, usage ledgers, metering state. A staging boot pointed at
the prod companies root is the single most dangerous misconfiguration
this definition exists to prevent — the knob table above is the review
checklist for any new deploy.

**Shared by design:** the codebase (one repo, promoted by commit), the
contract schemas in `agent-os/contracts/`, the container/host *shape*
(loopback services behind one front door). Provider *credentials* are
referenced, never copied: registry entries hold `env:`/`secret://`
references, and each environment resolves its own.

**Tenant separation inside an environment** is unchanged and orthogonal:
per-company dirs under the companies root, tenant-isolated APIs
(403 `tenant_mismatch`), per-tenant registry files.

## Promotion and rollback

1. **dev → staging:** a green commit (local suites) is deployed to the
   staging root with staging knobs; smoke = health check
   (`infra/health-check.py`) + one synthetic company flow. *There is
   no step 1 today (gap E1) — this is the definition it will follow.*
2. **staging → prod:** same commit, prod knobs, after (a) backup of the
   prod tenant root (`docs/backup-and-restore.md`), (b) health check,
   (c) the install/upgrade harness (`infra/install-recovery-check.py`)
   having passed on that commit.
3. **Rollback:** redeploy the previous known-good commit and restart the
   loopback services; tenant data is untouched by code rollback
   (data migrations, when any exist, roll forward only — none exist
   today: state is files, versioned by the backup tool, not a DB).
   Restart downtime on the single host is accepted and named, not
   hidden.

## Honest gaps — BLOCKED-USER (Contabo host account)

These cannot be closed from this repo and are not guessed at:

| # | Gap | Needs |
| --- | --- | --- |
| E1 | Staging as a real place: own directory tree/ports (or second host), systemd units, daily bake-in routine | Contabo host account access + operator decision on staging hostname |
| E2 | Staging TLS/front door (its own nginx vhost + certs) | Host account; hostname decision |
| E3 | Off-host backup storage + rotation (today: per-host backup tool only) | User decision (where, retention) |
| E4 | Centralised log shipping/metrics/alerting (MASTER §14 later lines) | Host account + user decision |
| E5 | Distinct staging provider credentials (free-tier keys for staging tenant only) | User/operator to mint; refs only in repo |
| E6 | Who may set `prod` / run promotion (named operator role) | User decision |

Until E1 exists, "staging" in this repo means exactly one thing: the
boot-time environment name and knob discipline above, usable on either
box with staging-pointed roots for a rehearsal. It is not a deployed
service, and nothing in this repo claims otherwise.
