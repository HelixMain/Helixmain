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

## Ports and network dependencies (single authoritative table)

Every listener OMO code or provisioning can bind, plus the deployed
front door. Env entries are **names only**, never values. Evidence
column says how each row was proven on 2026-12-14 on this box:
measured live (`ss` while the process ran), code/provisioning default,
or host-template only. This table replaces the earlier partial one;
where code and running state disagree, the disagreement is named
under the table instead of smoothed over.

| Port | Process | Bind address | Protocol | Env names that configure it | Evidence on this box |
|---|---|---|---|---|---|
| 3101 (default) | DNA API (`dna-foundry/api`, Fastify) | `127.0.0.1` (hardcoded host in `app.listen`) | TCP / HTTP | `HELIX_PORT` | Measured: `--phase ports` booted it on an ephemeral `HELIX_PORT`, `ss` showed `127.0.0.1:<port>` only. Code default 3101 (`index.ts`). nginx `/api/` proxies here. |
| 9100 | Spark gatekeeper (`spark-gatekeeper/src/bin/server.rs`, axum) | `127.0.0.1` (default) | TCP / HTTP | `BIND_ADDR` (host+port), `RP_ID`, `RP_ORIGIN`, `TOOL_BUS_URL` (outbound tool bus) | Measured 2026-12-14: prebuilt `target/debug/server` booted with a temp DB, `ss` showed `127.0.0.1:9100`, `GET /held` answered 200. Default also in `src/sidecar.rs`. |
| 5173 | Dashboard dev (`dashboard`, vite `dev`) | `[::1]` here (`localhost`; vite default) | TCP / HTTP | none in config (vite `--port`/`--host` CLI flags only) | Measured: `--phase ports` vite log + `ss` `[::1]:5173`. Dev only; proxies `/api`→`localhost:3101`, `/gk`→`localhost:9100` (hardcoded in `vite.config.ts`). |
| 4173 | Dashboard preview (`vite preview`) | `localhost` (vite default) | TCP / HTTP | none in config (CLI flags only) | Code default only (vite 5), not booted in the 2026-12-14 check. Dev/preview only: production dashboard is static files served by nginx, no listener. |
| 8443 | nginx helixmain vhost (HTTPS) | `127.0.0.1` (`listen 127.0.0.1:8443 ssl`) | TCP / HTTPS | none (config file `infra/nginx-helixmain.conf`; cert paths in the file) | Repo copy is synced-from-live per its header (`infra/verify-nginx-sync.sh` proves it against the Contabo host). **Not listening on this box** (`ss` 2026-12-14: no 8443). Proxies `/api/`→3101, `/gk/`→9100, with deliberate 404 guards on `/gk/setup` and `/gk/invoke`. |
| 80 | nginx redirect vhost | `0.0.0.0` (bare `listen 80;`, all interfaces) | TCP / HTTP | none | Repo conf only. Public by design: 301 to https / 404. See disagreement 1. |
| 443 | nginx stream SNI module (front door) | public, all interfaces | TCP / TLS SNI routing | none named in repo | Conf comment only: "the nginx stream module owns public port 443" and routes by SNI to `127.0.0.1:8443`. `stream-sni.conf` is **not in this repo**; not verifiable from here. |
| 5062 | FreeSWITCH Sofia internal profile (SIP) | `127.0.0.1` on the proven Contabo host | UDP+TCP / SIP | template vars `$${layer3_sip_port}`, `$${local_ip_v4}` (host `vars.xml`/env file names) | Template + host evidence: `infra/sip/README.md` records the Contabo-proven loopback bind (host-adapted config, 2026-12-14). Not measured on this box (no FreeSWITCH here). See disagreement 2. |
| 8021 | FreeSWITCH event socket (ESL) | `127.0.0.1` | TCP / ESL | `FREESWITCH_ESL_PASSWORD` (name only; consumed as `FREESWITCH_ESL_PASSWORD` by `infra/freeswitch_supervisor.py`) | Host-proven per `infra/sip/README.md`. Here: `freeswitch_supervisor.py --probe` answered "down", exit 1 — expected, no FreeSWITCH on this box. |
| 5060 (default) | `infra/sip_endpoint.py` local proof endpoint | `127.0.0.1` (non-loopback bind refused in code) | UDP / SIP | CLI flags `--host`, `--port`, `--route` (no env) | Tests: `infra.test_sip_endpoint` 6 OK. This is the proof endpoint, **not** FreeSWITCH and not run by `helix-sip-gateway.service`. |
| — (no listener) | `helix-mcp`, `spark-gate-mcp` (stdio MCP servers) | n/a (stdio) | stdio JSON-RPC; outbound HTTP only | `HELIX_API_URL` (default `http://127.0.0.1:3101`), `SPARK_INVOKE_URL` (default `http://127.0.0.1:9100/invoke`) | Code: no `listen` in either server. They dial the rows above. |
| — (no listener) | `helix-watcher` (`infra/helix-watcher.sh`, inotify) | n/a | filesystem watcher | none | Unit `infra/helix-watcher.service`; watches the companies dir, binds nothing. |
| 8011 / 10001 / 8880 (external) | Sibling-repo Contabo services named in OMO docs: agent-voice `:8011`, mesh-voice `127.0.0.1:10001`, Kokoro TTS `:8880` (TODO note) — bound by those repos, **not by OMO code** | loopback per `docs/openbot-connection-layer.md` | TCP / HTTP | (their repos' env; OMO only passes `AGENT_VOICE_HTTP_BRIDGE`) | Named in `docs/openbot-connection-layer.md` as proven on Contabo; not verified from this box. Listed so nobody mistakes them for OMO listeners. |
| 8090 (external) | PocketBase (zeroclaw stack, **not an OMO process**) | `127.0.0.1` per `ws5-boot.sh` | TCP / HTTP | `OPEN_SHELL_POCKETBASE_HOST`, `OPEN_SHELL_POCKETBASE_PORT` (compiler egress policy only) | Referenced only: health-checked by `ws5-boot.sh`, allowed egress in the OpenShell policy when configured. OMO binds nothing on 8090. |
| host-set (external) | Agent-voice HTTP bridge (loopback dial-out from FreeSWITCH dialplan) | `127.0.0.1:$${layer3_bridge_port}` | TCP / HTTP | `AGENT_VOICE_HTTP_BRIDGE`; FreeSWITCH var name `layer3_bridge_port` | Template dialplan only (`infra/sip/freeswitch/dialplan-layer3.xml`); the bridge service itself is another repo's process. No default port in OMO. |

Outbound only (no listener anywhere above): provider/relay endpoints
from the tenant registry (`base_url`, relay lists) and env-named
provider slots; the gatekeeper's `TOOL_BUS_URL`; MCP servers dialling
3101/9100. Nothing in OMO binds a port for those.

### Disagreements found (named, not smoothed over)

1. **"All loopback" was wrong for the deployed shape.** The earlier
   version of this section said nothing binds a public interface.
   The repo nginx conf binds `listen 80;` on all interfaces and puts
   public 443 on the stream SNI module — by design (redirect + SNI
   front door), with every application service still loopback behind
   it. The blanket claim is corrected here.
2. **FreeSWITCH template ≠ proven bind.** `sofia-internal.xml` pins
   no numbers: it uses `$${layer3_sip_port}` and `$${local_ip_v4}`
   for `sip-ip`/`bind-server-ip`/`rtp-ip`, and `ext-sip-ip`/
   `ext-rtp-ip` are `auto-nat`. The proven `127.0.0.1:5062` is the
   Contabo host-adapted config recorded in `infra/sip/README.md`,
   not the template alone. RTP media port ranges are not set in the
   template at all (host/FreeSWITCH defaults, unverified here).
3. **Gatekeeper port is only half-configurable.** `BIND_ADDR` moves
   the gatekeeper, but the API's hold calls hardcode
   `http://localhost:9100/hold` in `channelGrants.ts`,
   `contentPipeline.ts` and `salesPipeline.ts`, and the vite dev
   proxies hardcode 3101/9100. Changing `BIND_ADDR`/`HELIX_PORT`
   alone would strand those callers. (Reported only; docs slice.)
4. **5060 vs 5062.** `sip_endpoint.py` defaults to UDP 5060
   (loopback-enforced proof endpoint); FreeSWITCH on Contabo is
   5062. Different processes, easy to confuse in a firewall rule.
5. **Stale harness line.** `install-recovery-check.py --phase ports`
   still prints the gatekeeper/FreeSWITCH rows as "INFO … not
   started here". The gatekeeper half is superseded by the live
   boot measurement above; the harness line was not rewritten in
   this docs-only slice.

### Honest limits

- This box is not the Contabo host: no `helix-api`, gatekeeper,
  helixmain nginx vhost or FreeSWITCH unit is installed here
  (`systemctl` finds none; `ss` showed no 3101/9100/8443/5062
  listener before the temporary measured boots above). Live
  Contabo state (8443/80/443, 5062, 8021) was **not** re-verified
  from here; it needs host access (`infra/verify-nginx-sync.sh`
  with `HELIX_NGINX_HOST`, or Bino's host check).
- `stream-sni.conf` (public 443) is not in this repo, so its exact
  upstream list is stated from the conf comment, not read.
- Dashboard preview (4173) and the FreeSWITCH RTP ranges were not
  booted/measured in this pass; they are labelled code/host
  defaults above.
- Ports are per-host. Another host (or a container) can bind
  differently; re-run `ss -tlnp` on the target host before trusting
  this table there.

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
