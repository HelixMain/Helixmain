# OpenBot connection layer — inventory of the 16 HelixMain repos

OpenBot is the main connection layer for all HelixMain repos: agents in
OpenBot reach each repo through its published interface (MCP server, HTTP
API, CLI, library import, event/relay name, or env-var contract) instead of
editing that repo directly. This file is the map. It lists env-var **names
only**, never secret values.

- Source of the 16-repo list: `gh repo list HelixMain` (checked 2026-12-14)
  plus `business/AGENT-CHECKLIST.md` ("GitHub HelixMain has 16 repos;
  14 are cloned locally").
- Local clones live in `business/repos/` on this host. `iranti` and
  `openbot` are **not** in that folder.
- Each repo keeps its own steward; interface gaps go via Bino, not by
  editing another repo from here.

## The 16 repos

| # | Repo (GitHub: HelixMain/…) | Cloned locally? | Interface OpenBot uses | Frontend |
|---|---|---|---|---|
| 1 | Helixmain (this repo, OMO) | Yes — `business/repos/OMO` | MCP (`.mcp.json`: `helix` → `dna-foundry/mcp/helix-mcp.js`, env `HELIX_API_URL=http://127.0.0.1:3101`; `spark` → `spark-gate-mcp.js`); Fastify API in `dna-foundry/api` on loopback `:3101`; SparkGatekeeper on `:9100`; CLI `helix-onboard.sh`, `infra/provision-voice.py`; per-tenant provider registry (credential **refs** only). Env names: `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL`, `NIPAE_NSEC`, `NIPAE_OWNER`, `NIPAE_NAMESPACE`, `NIPAE_RELAYS`, `AGENT_VOICE_HTTP_BRIDGE`, `AGENT_VOICE_ROUTES`, `HELIX_API_URL` | **True dashboard #1** — `dashboard/` (Owner Dashboard, see below) |
| 2 | Agent-Mesh | Yes | Calling app (Vite, dev port 3000). Env names: `MESH_AGENT_PUBKEY`, `MESH_RELAY_URLS` | Non-dashboard frontend — calling app |
| 3 | Agent-phone | Yes | Python package `agent_phone`; Nostr signalling primitives + identity, `DID_MAPPING.md`. No MCP/API server found locally | No UI |
| 4 | Agent-Voice | Yes | Python service, loopback `:8011` (proven on Contabo). Env names: `AGENT_VOICE_RELAYS`, `AGENT_VOICE_SECKEY`, `AGENT_VOICE_CARD`, `AGENT_VOICE_HTTP_BRIDGE` (`loopback\|off`), `AGENT_VOICE_HTTP_PORT`, plus `NIPAE_NSEC`/`NIPAE_OWNER`/`NIPAE_RELAYS` via the minipae client | Non-dashboard frontend — `caller/` tap-to-call page |
| 5 | Card-Protocol | Yes | CARD spec + schema + conformance vectors (`schema/`, `conformance/`, `implementations/`). Contract, not a running service | No UI |
| 6 | Helix-agent | Yes | Python agent (`agent.py`, commit `9afd78b`; contract: its `docs/runtime-contract.md`). Primary env: `HELIX_NSEC_HEX`, `HELIX_PUBKEY_HEX`, `HELIX_CARD_ID` (bare id), `HELIX_MEMORY_RELAYS`, `HELIX_RELAY_WS` (DM relay). Wired fallbacks: `NIPAE_NSEC`, `NIPAE_OWNER` (pubkey fallback only), `NIPAE_RELAYS` (memory relays only, fallback for `HELIX_MEMORY_RELAYS`). `HELIX_NPUB` derived. Does **not** read `NIPAE_NAMESPACE` or any model env — see Helix-agent notes below | No UI |
| 7 | Mesh-Voice | Yes | Python service (`mesh_voice.py`, `run-service.sh`), loopback `:10001` (proven on Contabo); QR/contact-manifest flow. Env names: `MESH_VOICE_BIND`, `MESH_VOICE_PORT`, `MESH_VOICE_LAYER2`, `MESH_VOICE_BOT` | No dashboard (QR caller flow is part of the mesh call, not a dashboard) |
| 8 | Minipae | Yes | Python memory substrate (NIP-AE engrams); namespaces `mem/card/<card_id>/*`. Library/daemon adapters (`daemon_adapter.py`, `memory/`). Interface names: `NIPAE_NSEC`, `NIPAE_OWNER`, `NIPAE_RELAYS` (comma-separated, wins over singular forms) | No UI |
| 9 | SID | Yes | Identity contract: schema + TS/Python verifiers (`verifySid` in `implementations/typescript/src/sid.ts`, `verify_sid` in `implementations/python/sid.py`); `sid_id` format `^sid_[a-z0-9][a-z0-9-]*$`, max 96 chars. Function-level only — no verifier CLI | No UI |
| 10 | sid-asset-gateway | Yes | TypeScript package (`sid-asset-gateway`, `src/`); scripts `typecheck`, `test` (`node --test`) | No UI found |
| 11 | sid-character-engine | Yes | Python package `sid_character_engine`; canonical character genome contract | No UI |
| 12 | sid-memory-adapters | Yes | Python adapters (`src/`). Env names: `NIPAE_NSEC`, `NIPAE_OWNER`, `NIPAE_RELAY`, `PYTHONPATH` | No UI |
| 13 | sid-render-adapters | Yes | Python adapters (`sid_render_adapters/`); includes FLUX render adapter per its repo description | No UI |
| 14 | sid-saas | Yes | React/Vite app + `server/bridge.mjs`; scripts `dev`, `build`, `test`, `bridge`. Env names: `SID_CLI_BIN`, `SID_TEMPLATE_INDEX`, `VITE_SID_CREATOR_SID`, `VITE_SID_LIBRARY_API_BASE`, `VITE_SID_LIBRARY_MODE` | **True dashboard #2** — template search/detail app |
| 15 | iranti | **No** — not in `business/repos/` | Not verified from a local checkout (Rust per AGENT-CHECKLIST). Do not assume an interface until its steward confirms one | Unknown locally |
| 16 | openbot | **No** locally — not in `business/repos/`; a separate HelixMain fork instance is deployed on Contabo (see below), distinct from the local instance hosting these agents | The connection layer itself: agent messaging, MCP server hosting, routines, sites. Reached as OpenBot, not as a folder in `business/repos/` | Its own full product frontend |

Frontend summary (checked 2026-12-14): exactly **2 true dashboards**
(OMO `dashboard/`, sid-saas), **2 non-dashboard frontends** (Agent-Mesh
calling app, agent-voice `caller/` page), everything else has no UI.
`openbot` has its own product frontend as the connection layer.

### Helix-agent contract notes (routed via Bino, verified 2026-12-14)

Helix-agent (`9afd78b`, 45 tests OK per Bino) wires OMO's names as
fallbacks, with three mismatches provisioning must respect:

- **(a) Namespace = bare card id — PROVISIONING DECISION for Bino:**
  helix-agent does not read `NIPAE_NAMESPACE`. It resolves
  `mem/card/<card_id>` from a bare card id: `HELIX_CARD_ID` > card
  `card_id`/`id` > card identity > `helix-agent`. OMO provisioning
  must emit the bare id in `HELIX_CARD_ID`, not a `mem/card/...`
  slug, or Bino confirms the exact emitted shape (a full
  `mem/card/<id>` value under any name is inert there today).
- **(b) Owner vs agent pubkey — PROVISIONING DECISION for Bino:**
  `NIPAE_OWNER` is wired only as the agent-pubkey fallback when
  `HELIX_PUBKEY_HEX` is unset. That fallback is correct only if
  OMO's owner **is** the agent identity; if owner is a distinct
  business owner, provisioning must set `HELIX_PUBKEY_HEX` (agent)
  separately and must not rely on `NIPAE_OWNER` for identity.
- **(c) Relays split:** `NIPAE_RELAYS` = minipae memory relays only
  (fallback for `HELIX_MEMORY_RELAYS`). The Nostr DM relay is
  `HELIX_RELAY_WS` — different name, different purpose.
- **(d) No model env yet:** helix-agent reads no model/provider env;
  OmniRouter base URL, key file and model id are code constants
  (next tranche, not a provisioning knob today).

Aliases now wired on the helix-agent side: `NIPAE_NSEC` /
`NIPAE_OWNER` / `NIPAE_RELAYS` as fallbacks, `HELIX_RELAY_WS`, and
derived `HELIX_NPUB`. No helix-agent code was changed for this doc.

## OMO dashboard: build + how OpenBot connects to it

Verified from this checkout (2026-12-14):

```bash
cd dashboard && npm run build   # tsc && vite build
# ✓ 159 modules transformed, built in ~2s, exit 0
# dist/index.html 0.65 kB · dist/assets/index-*.js 382.87 kB (gzip 112.02 kB)
# dist/ is git-ignored — build output is never committed
```

How it connects (from the code, not assumed):

- **Base path:** `dashboard/vite.config.ts` sets `base: '/dashboard/'`, so
  the built app is served under `/dashboard/` of whatever hosts it.
- **Dev mode:** Vite proxies `/api` → `http://localhost:3101` (the DNA
  Foundry Fastify API) and `/gk` → `http://localhost:9100`
  (SparkGatekeeper), stripping the prefix.
- **API calls:** `dashboard/src/api.ts` uses relative `BASE = '/api'` with
  same-origin credentials; login is a passkey that yields an HttpOnly
  session cookie. There is no build-time dashboard PIN any more and the
  per-company API key never enters the bundle (per `vite.config.ts`).
- **OpenBot link:** no iframe/embed code for the dashboard was found in
  OMO. The proven connection is agent-side: OpenBot agents use the
  `helix` MCP server (`.mcp.json`, `HELIX_API_URL=http://127.0.0.1:3101`)
  to reach the same API the dashboard uses, and a human opens the
  dashboard app itself (Vite dev server, or the static `dist/` served
  under `/dashboard/`). An OpenBot Sites embed of `dist/` is possible but
  **not** proven — do not claim it until someone hosts it and clicks it.

## OpenBot fork instance on Contabo (Helixmain's own, separate instance)

Deployed 2026-12-14 on Contabo `vmi3841448` via `ssh contabo-vps`. This is
**not** the local instance Bino runs in: no data, keys, logins or workspace
were copied from it.

- **Path / commit:** cloned from `https://github.com/HelixMain/openbot.git`
  into `/opt/helixmain/repos/openbot` at commit
  `865fa236851d5b01ac1e6a845925e9cc6edca8c9` (0.81.3). No fork code edited
  (tracked tree clean on the host).
- **Build:** isolated toolchains only — Node 24 and bun 1.4.2 under
  `/opt/helixmain/tools/` (system Node 22 untouched). `bun install
  --frozen-lockfile` (1592 packages), then the fork's own CI recipe
  `bun run dist:linux` → `dist/OpenBot-0.81.3-x86_64.AppImage` (249 MB).
  Build/install logs: `/opt/helixmain/logs/openbot-{build,dist,install2}.log`
  on the host. (First install attempt with the `linux-unpacked` tree failed
  with `The release has no version.` — the setup script reads the version
  from the AppImage `.desktop` file, so install ran from the extracted
  AppImage at `dist/extracted`; a path choice, not a code change.)
- **Install / unit:** installed with the AppImage's own
  `resources/hosting/openbot-server-setup` — own system user `openbot`, own
  home/data dir `/var/lib/openbot`, installed tree `/opt/OpenBot`.
  `openbot.service` is **active and enabled at boot** (restart-proven).
  `openbot-update.timer` was deliberately stopped + disabled so hourly
  upstream (nightly-labs) updates cannot silently replace this pinned fork
  build; `openbot status` currently notes an upstream 0.89.0 is staged —
  do not run `openbot update` without a Bino decision.
- **Loopback only (no fixed UI port by design):** the packaged server binds
  only `127.0.0.1`. The chosen "port" is therefore app-assigned per start,
  not a fixed one: observed `127.0.0.1:28417` (sign-in callback listener;
  `curl` → 404 sign-in page) and a random Team API port (`curl` → 401
  `{"error":"unauthorized"}`, token required). The setup page was **not**
  enabled: in code it is container-only and binds `0.0.0.0`. ufw unchanged
  (SSH only); nothing public. Existing services untouched and still active
  loopback-only: mesh-voice `127.0.0.1:10001`, agent-voice `127.0.0.1:8011`
  (`/health` ok), FreeSWITCH `127.0.0.1:5062` + `8021`.
- **Own status** (`sudo -u openbot openbot status`): `OpenBot 0.81.3,
  Account: signed out. Server: unconfigured.` Host record appended to
  `/opt/helixmain/STATUS.md`.

## Still blocked on the user (not faked, not guessed)

1. **First real company name** — no real company has been named, so no
   real provisioning run has happened. The exact one-command sequence is
   ready in `docs/first-company-onboarding.md`.
2. **LLM key source** — which provider/account supplies the first key
   (stored only as a credential ref in the provider registry, never in
   git).
3. **SIP carrier credentials + number purchase approval** — Layer 3 is
   proven loopback-only on Contabo (FreeSWITCH, gateway commented out,
   zero credentials); a real trunk needs the user's carrier account and
   number approval.
4. **Contabo OpenBot sign-in** — the deployed fork instance is signed out
   on purpose: real use needs its own sign-in (`sudo -u openbot openbot
   login`, email code). Never copy the local instance's session, keys or
   logins into it.
5. **Contabo OpenBot provider/model connection** — after sign-in, connect
   a provider in the app; keys stay in that instance's own keyring/config
   (env/config names only in reports, never values, never in git).
6. **TLS/domain decision** — required before any public exposure of the
   Contabo instance. Until then it stays loopback-only; the container
   setup page (binds `0.0.0.0` in code) must not be enabled on the host.
