# Deployment, rollback, restart (MASTER §14, OMO-side)

One command each, fail-closed, from `infra/deploy_omo.py`. The Contabo
host half (systemd units, the actual supervisor restart call) is
**BLOCKED-USER** — this runbook names it exactly instead of faking it.

```bash
HELIX_ENVIRONMENT=dev python3 infra/deploy_omo.py deploy <commit>
HELIX_ENVIRONMENT=dev python3 infra/deploy_omo.py rollback
HELIX_ENVIRONMENT=dev python3 infra/deploy_omo.py restart
```

## What a deploy does, in order

1. **Preflight, each refusal named (`REFUSED code=…`, exit 3, nothing touched):**
   `target_missing` (not a git checkout) · `environment_missing`
   (`HELIX_ENVIRONMENT` unset — a deploy must always name its
   environment; unlike the API boot default there is no silent dev) ·
   `unknown_environment` · `prod_not_confirmed` (prod needs the explicit
   `--confirm-prod` flag) · `dirty_tree` (uncommitted changes; the state
   file `.omo-deploy-state.json` is gitignored and excluded) ·
   `unknown_commit` (rev does not resolve).
2. Record current HEAD as *previous*, check out the chosen commit
   (detached — the branch pointer is never moved by a deploy).
3. **Build** (`OMO_DEPLOY_BUILD_CMD`, default API build + dashboard build
   when its `node_modules` exist). Failure → `build_failed`: previous
   commit restored, state not written.
4. **Restart** (`OMO_DEPLOY_RESTART_CMD`) when configured; unset prints a
   named skip (`restart: no OMO_DEPLOY_RESTART_CMD configured …`) and
   continues to the health proof. Failure → `restart_failed` + restore.
5. **Health proof** (`OMO_DEPLOY_HEALTH_CMD`, default: boot the built API
   on an ephemeral loopback port with throwaway data dirs under the
   named environment and poll `GET /health` for 200, then kill it).
   Failure → `health_check_failed` + restore (checkout + rebuild +
   restart + health of the previous commit, best effort, reported).
6. Write state `{previous, current, environment, deployed_at}` and print
   `DEPLOYED commit=… previous=… environment=…`.

**Rollback note:** at commits older than this script's introduction the
file does not exist in-tree; run it from a copy extracted from the
previous commit (`git show <previous>:infra/deploy_omo.py > /tmp/deploy_omo.py`,
then `OMO_DEPLOY_TARGET=<checkout> python3 /tmp/deploy_omo.py rollback`),
exactly as the 2026-12-14 live proof below did. From this commit onward
the in-tree path works.

**Rollback** reads the state file (`no_previous_deploy` if absent),
checks out `previous`, rebuilds, restarts, health-proves, then *swaps*
state — so a rollback of a rollback works. A failed rollback restores
the commit it was leaving.

**Restart** refuses `restart_not_configured` when no restart command is
set (on the host that command is the supervisor call, BLOCKED-USER);
otherwise runs it and then the same health proof, printing
`RESTARTED+HEALTHY`.

## Configuration (env names only)

| Knob | Meaning |
| --- | --- |
| `HELIX_ENVIRONMENT` | required: `dev\|staging\|prod`; prod additionally needs `--confirm-prod` |
| `OMO_DEPLOY_TARGET` | repo to operate on (default: this repo) |
| `OMO_DEPLOY_STATE` | state file path (default `<target>/.omo-deploy-state.json`) |
| `OMO_DEPLOY_BUILD_CMD` | build shell command (default: API + dashboard builds) |
| `OMO_DEPLOY_RESTART_CMD` | supervisor restart shell command (host: systemctl — BLOCKED-USER) |
| `OMO_DEPLOY_HEALTH_CMD` | health proof shell command (default: internal API boot) |

The script never reads or copies secret files; the state file holds only
SHAs, the environment name and a timestamp. Environments themselves are
defined in `docs/operations-environments.md` (knob discipline: staging
never points at the prod tenant root).

## Honest limits

- **Single host.** Deploy/rollback/restart happen in place on one
  checkout; there is no second instance to fail over to.
- **Downtime on restart.** The restart step stops and starts the loopback
  services; in-flight requests are dropped. Accepted, not hidden.
- **Code-only rollback.** Rolling back moves code, not data. Tenant data
  written by the newer commit stays; data recovery is the backup tool
  (`docs/backup-and-restore.md`), and any future schema change must roll
  forward.
- **No blue/green, no canary.** The health proof is one boot + `/health`
  200 on loopback (or the configured command); it proves the API serves,
  not that every door works — the suites in `docs/install-and-recovery.md`
  remain the pre-deploy gate.
- **Detached HEAD on target.** A deploy leaves the target checkout at the
  deployed commit; the next `git checkout <branch>` on that host is a
  human action, and the dirty-tree refusal will catch surprises first.

## BLOCKED-USER (Contabo host account)

| # | Needed | Why it cannot be done from this repo |
| --- | --- | --- |
| D1 | `OMO_DEPLOY_RESTART_CMD` on prod = the real supervisor call (`systemctl restart …` for the API/gatekeeper units) | Host account owns the units; which units exist is a host fact |
| D2 | Prod deploy run under `HELIX_ENVIRONMENT=prod --confirm-prod` by the named operator | Operator role/names are a user decision (gap E6, operations-environments.md) |
| D3 | Staging target (its own checkout + roots per D1/E1) to deploy to before prod | Host account (gap E1) |
| D4 | Timer/CI automation that runs deploy + health on a schedule | Host/CI decision; the command above is the contract it would call |

## Proof (run 2026-12-14)

- Automated: `infra/test_deploy_omo.py` — 10 tests over a throwaway repo:
  every refusal above (HEAD unmoved, no state), happy deploy, rollback,
  rollback-of-rollback swap, build/health/restart failure restore,
  restart-not-configured, prod confirm flag.
- Live: deploy of the previous real commit in this checkout (real API +
  dashboard builds, real API health boot on loopback), then rollback to
  the starting commit — output in the §14 commit report to Bino.
