# Install, upgrade and recovery (MASTER §14)

The thing under test is this document. `infra/install-recovery-check.py`
executes it: a fresh clone, a new venv and fresh `node_modules`, then every
suite; an upgrade from the previous head's state; and kill/corrupt/missing
failure recovery. Run it with:

```bash
python3 infra/install-recovery-check.py            # all phases
python3 infra/install-recovery-check.py --phase clean|upgrade|recover|ports
```

## Clean install (proven steps)

Prereqs: Node 24, Python 3.12 with `python3-venv`.

```bash
git clone <OMO> && cd OMO
python3 -m venv .venv
.venv/bin/pip install cryptography jsonschema   # infra tests need both; stdlib-only runs skip instead of failing
for d in dna-foundry/compiler dna-foundry/api dashboard; do (cd $d && npm ci); done
(cd dna-foundry/mcp && npm install)              # no lockfile, no dependencies (stdio MCP servers)
```

`npm ci` is strict: it refuses when the lockfile is out of sync with
`package.json`. The compiler lockfile was stale (missing `promptfoo` and its
deps) and `npm ci` failed clean in `dna-foundry/compiler` until regenerated
with `npm install`. That is now fixed at HEAD; `npm ci` passes.

Build and test, with the counts seen on this box (2026-12-14):

| suite | command | result |
|---|---|---|
| compiler | `(cd dna-foundry/compiler && npm test)` | 62 pass |
| api | `(cd dna-foundry/api && npm test)` | 115 pass |
| dashboard | `(cd dashboard && npm run build && npm test)` | 11 pass |
| mcp | `(cd dna-foundry/mcp && npm test)` | 55 pass |
| infra | `.venv/bin/python -m unittest discover -s infra -p "test_*.py"` | 220 OK (8 skipped: sibling-repo tests absent in a lone clone) |

The API test that writes `test/out/routes.generated.json` now creates the
`out/` dir itself; a clean checkout has no such dir (it existed locally for
years, hiding the bug).

## Ports and network dependencies (measured, not copied)

Measured on this box by `ss` while each process ran (`--phase ports`), plus
code defaults where a process was not started here. All listeners are
loopback; nothing binds a public interface.

| process | binds | how proven |
|---|---|---|
| API (`dna-foundry/api`) | `127.0.0.1:$HELIX_PORT` (default 3101) | measured: `ss` line `127.0.0.1:<port>` for the node pid |
| Dashboard dev (`dashboard`, vite) | `[::1]:5173` (vite default; `localhost` resolves to IPv6 loopback here) | measured: vite log line + `ss` |
| Dashboard preview (`vite preview`) | 4173 (vite default) | code default, not started in the check |
| Spark gatekeeper (`spark-gatekeeper`) | `127.0.0.1:9100` | code default (`src/sidecar.rs`), binary not started in the check |
| FreeSWITCH (host template, `infra/sip/`) | `127.0.0.1:5062` SIP, `127.0.0.1:8021` ESL | template on the Contabo host; not measured on this box |
| MCP servers (`helix-mcp`, `spark-gate-mcp`) | no listener (stdio) | code: no `listen` in either server |

Dev-only wiring: vite proxies `/api` to `http://localhost:3101` and `/gk` to
`http://localhost:9100` (both loopback). Outbound, the API and provisioning
scripts connect only to the provider/relay endpoints named in the tenant
registry / env (`base_url`, relay lists); they bind nothing for that.

## Upgrade

State that must survive: `companies/<slug>/` (`card.json`, `api-keys.json`,
`ai.json`, `providers.json`), the encrypted secret store
(`secrets.enc.json`, see `docs/secret-store.md`), plus the identity/session
key files next to the data root. The check proves the previous head
(`4aef88d`) writing all of those, then current HEAD reading them back:
company config and model preserved, tenant registry preserved, encrypted
store resolves (`hasCredential` true), card readable, and **no invented
voice default** appears for a company that never had one.

To upgrade a real install: stop the service, replace the checkout, rebuild
(`npm ci` + build per package above), reinstall the venv deps, start. No
state migration step exists or is needed at this head. One caution: the
previous head's compiler lockfile is stale, so a rollback to it installs
with `npm install`, not `npm ci`.

## Failure recovery (what the check proves)

- **Kill mid-request:** `kill -9` during a partial HTTP request, restart on
  the same data root: healthy, company config intact.
- **Corrupt `ai.json`:** boot succeeds; settings degrade to nulls (voice
  reads back empty, never a default); auth still works. The file is named
  in the load path, not silently replaced on disk.
- **Invalid voice block** (unknown field): dropped, and the settings view
  names the problem field (`voice.<field>`).
- **Missing `ai.json`:** voice reads back nulls. No default is invented.
- **Missing `HELIX_SECRETS_KEY`** with an encrypted store present: the
  server boots, `hasCredential` is false, and resolving a `secret://` ref
  fails closed naming the missing variable and the ref. No value is printed.
- **Corrupt tenant `providers.json`:** `GET /settings/<slug>` returns 500
  naming the file (`.../providers.json is not readable registry JSON`);
  `/health` stays 200. Named failure, never a silent default registry.

Owner-side recovery for secrets is in `docs/secret-store.md`: run
`infra/encrypt-secrets.py`, point the service at the master key
(`EnvironmentFile=/etc/helix/secrets.env`), verify a provider call, then
delete the plaintext `secrets.json` yourself.

## Honest limits

- The Contabo host (nginx, systemd units, FreeSWITCH itself) is not
  exercised here; those templates are proven separately (`infra/sip/README.md`).
- The gatekeeper binary was not started in this check; its port is a code
  default, and its suites run under `cargo test` in the spark-gatekeeper tree.
- `npm ci` needs registry/cache access; on a fully offline host the same
  steps need a warm npm cache or a local registry (not tested here).
