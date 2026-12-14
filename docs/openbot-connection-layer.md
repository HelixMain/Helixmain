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

### Licence: PolyForm Noncommercial 1.0.0 (legal block, not technical)

Read from the clone itself, not from a summary: `/opt/helixmain/repos/openbot/LICENSE`
at commit `865fa236` starts `# PolyForm Noncommercial License 1.0.0`
(`polyformproject.org/licenses/noncommercial/1.0.0`). Upstream is
`nightly-labs/openbot`; the HelixMain clone is a fork of it.

Why this blocks more than publishing:

- PolyForm Noncommercial allows use **only** for a noncommercial purpose.
  A commercial purpose includes any use with an anticipated commercial
  application, so hosting this connection layer for HelixMain's paid
  business-DNA product, or for a customer's agents, is outside the grant.
- OpenBot Eco is itself a competing agent-coordination service. Competing
  use is the usual express carve-out in these terms, and the "Changes and
  New Works" / "Distribution" grants do not create a right to run a
  competing hosted service.
- Forking, modifying and re-hosting are separate grants from running the
  software; each needs to be checked against the written permission, not
  assumed from the presence of the source on GitHub.

Current standing: loopback-only private evaluation on Contabo is what we
have. It is **not** clearance to expose the instance, to serve a customer
or to ship it inside the product. Written commercial/fork/hosting rights
from the upstream licensor are required first, and that is a user/legal
decision, recorded as blocked item 7 below. Do not treat a successful
bring-up as permission.

### ACP provider integration (present in the fork, verified from source)

Bino's earlier "settings only, no ACP found" note is corrected: the fork
at `865fa236` ships a complete ACP client path, and `provider = acp` is a
first-class provider, not a setting toggle.

Search evidence (read-only study of `/opt/helixmain/repos/openbot` at
`865fa236`): `grep -ril "acp"` over `*.md/*.ts/*.json/*.rs/*.py` minus
`node_modules` returns 40+ files, including `src/backend/acp-client.ts`
(5.6k lines), `custom-acp-agents-client.ts`, `acp-agent-check.ts`,
`acp-agent-command.ts`, `acp-agent-scan.ts`, `acp-registry-install.ts`,
`acp-connection.ts`, and the contract `packages/contracts/src/ipc-custom-agents.ts`.
Docs: `docs/architecture/providers.md:1663` ("### Custom agents"),
`:2014`, `:2117`; `docs/architecture/agents.md:1147`. This is a shipped
client, not a stub.

How an ACP v1 stdio agent is registered and spawned:

| Piece | Where (line refs) | Meaning |
| --- | --- | --- |
| Provider id | `docs/architecture/providers.md:1665-1668` | `acp` is a provider. Model id names the agent: `<agentId>/<model>`, or `<agentId>/default` when it lists no models; agent id pattern has no `_` |
| Saved agent record | `src/main/custom-agent-store.ts:19-33` (schema), `:118-121`, `:148`, `:205` | `custom-agents.json`: `id`, `name`, `command`, `args`, `envNames`, `usagePrompt`, `secret`. Env **names** plain, env **values** sealed once with `safeStorage` (`:148`, read back `:205`) |
| Field limits / env-name rule | `packages/contracts/src/ipc-custom-agents.ts:7-20`, `:20` | 16 agents, command ≤1024, ≤32 args, ≤16 env entries, env value ≤4096. Env names must match `/^[A-Za-z_][A-Za-z0-9_]*$/` |
| Command validation | `src/backend/acp-agent-command.ts:16` (form), `:36-44` (`assertAgentArgs`), `:52-93` (`resolveAgentCommand`) | Accepted forms: absolute path, `~/…` home path, or bare name resolved on the login-shell `PATH` (`loginSearchPath`); NUL/newline and untrimmed values refused; Windows `.cmd/.bat` args restricted |
| Spawn | `src/backend/custom-acp-agents-client.ts:563-607`, `:632-645` | `#startChild` resolves command, builds `AgentClient`, `start()`, then `initialize {}` with `ACP_SESSION_PROCESS_START_TIMEOUT_MS`; a failed initialize stops the process group |
| Sessions | `src/backend/custom-acp-agents-client.ts:127`, `:597` | One `AcpAgentClient` per agent **and** working folder; session id prefix `<agentId>:<folderTag>:` (12 hex of folder SHA-256) |
| Add / check | `src/backend/acp-agent-check.ts:86`, `:109`; `src/backend/acp-agent-scan.ts` | Check starts the program in a temp folder, `initialize`, then one `session/new` with `mcpServers: []` to read model names; scan only looks names up on `PATH` and never starts a file |
| Registry | `src/backend/acp-registry-install.ts` (via `docs/architecture/providers.md:1686`, `:1706`) | Preset registry install sends `initialize` only; records are separate from saved custom agents |
| Wire transport | `src/backend/acp-connection.ts:5`, `:34-46` | `@agentclientprotocol/sdk` `ClientSideConnection` over `ndJsonStream`; child spawned by `spawn`/`execFile`, env passed in `AcpConnectionOptions` |
| IPC / protocol surface | `packages/contracts/src/ipc-custom-agents.ts`; `docs/architecture/providers.md:2117` | `customAgents` group (`list`/`add`/`replace`/`remove`/`check`/`usage`), `custom-agents-v1`, `acp-registry-v1`. Local only: hidden from peers before protocol 5 |

So the exact registration route for a HelixMain agent is: Settings → Agents
→ add a custom agent (or the `customAgents.add` IPC) with the interpreter as
`command`, the adapter path as `args`, and the identity env **names** only;
the values are sealed on the host. Nothing in the fork's ACP path needs a
code change to accept `helix-agent`.

### Auth handling for an agent that advertises `authMethods: []`

Two different paths, and this matters for helix-agent:

- **Built-in ACP providers** (Gemini, Mistral, OpenCode…) go through
  `src/backend/acp-sign-in.ts`, which reads `result.authMethods` at
  `initialize` (`:216`) and refuses a method the agent did not list
  (`error.provider.acpSignInMethodMissing`), checking
  `agentCapabilities.auth.logout` for sign-out (`:222-228`).
- **Custom/user-added agents** never call `authenticate`. The start path is
  `initialize {}` then straight to `session/new`
  (`custom-acp-agents-client.ts:638`, `acp-agent-check.ts:86,109`). An empty
  or missing `authMethods` is therefore fine: there is no sign-in step to
  satisfy, and no `auth/*` request is sent. `acp-agent-check.ts` is also
  tolerant of a `session/new` that fails because the agent wants a sign-in
  first: it reports no models instead of failing the check
  (`docs/architecture/providers.md:1686`).
- Consequence for `helix-agent` (`ba9f7d0`): it advertises
  `authMethods: []` and fail-closed identity from env, so the identity env
  must be present at spawn. Nothing else is needed; there is no interactive
  auth exchange to implement.

### `session/prompt` and streaming

- Prompt is sent as `session/prompt` through the SDK connection:
  `acp-client.ts:3238` (`#trackedPrompt` → `connection.prompt({ sessionId, prompt })`),
  `:3252` (`#sendPrompt`). A prompt that produces no update within
  `ACP_FIRST_UPDATE_MS` is cancelled, resumed once, and then failed as a
  stalled turn (`:3261-3300`).
- Streaming is real, not faked: the update kinds that count as prompt
  activity are listed at `acp-client.ts:193-199`, and `session/update`
  notifications become incremental assistant text at `:2416-2419`,
  `:2434-2454`, `:2471`, `:2486`, with the same handling on the later paths
  at `:3547`, `:3649`, `:3771`, `:3900` (`agent_message_chunk`,
  `agent_thought_chunk`, `tool_call`, `tool_call_update`).
- What this means for `helix-agent`: the fork can consume chunks, but the
  adapter sends the whole reply as one `agent_message_chunk` before the
  `session/prompt` response, because its model call is non-streaming. So the
  UI shows the answer arrive whole, not word by word, and that is an agent
  behaviour, not an OpenBot limitation.
- Cancellation maps to ACP cancel (`acp-client.ts:3271`), and a stop returns
  `stopReason: "cancelled"` (`:3281`), which the adapter's
  `session/cancel` handling already answers.

Helix-agent side, read from its own checkout on the host (`ba9f7d0`, the
commit the blueprint names):

- Spawn: `<venv-python> /absolute/path/to/helix-agent/acp_adapter.py`.
  Transport is stdio, newline-delimited JSON-RPC 2.0, ACP `protocolVersion: 1`
  implemented directly against the spec (no Python SDK needed). Put the
  script's directory on `sys.path`; run from the repo root.
- Contract env names the spawner must emit before launch: `HELIX_NSEC_HEX`
  or `NIPAE_NSEC`, `HELIX_PUBKEY_HEX` or `NIPAE_OWNER`, `HELIX_CARD`
  and/or `HELIX_CARD_ID` (bare card id), plus writable `HELIX_LOG_PATH`
  and `HELIX_DEDUP_PATH`.
- Advertises `loadSession: false`, no `fs/*`, no `terminal/*`, no image or
  embedded-context content, `authMethods: []`. Unsupported methods return
  JSON-RPC `-32601`. A `session/prompt` writes through the existing OMO card
  namespace `mem/card/<card_id>/conversations/<agent_pubkey>`.
- OmniRouter base URL, key file and model are still code constants in
  `agent.py`; there is no model env override yet.

Not yet done, and not claimed: the agent is **not** registered on the
Contabo instance. That instance is signed out (blocked item 4), so the
Settings/`customAgents` path cannot be driven yet. Registration is a
5-minute UI step once sign-in exists.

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
7. **OpenBot licence (legal, user decision)** — upstream
   `nightly-labs/openbot` is PolyForm Noncommercial 1.0.0, and OpenBot Eco
   is a competing coordination service. Written commercial / fork /
   hosting permission from the licensor is needed before any commercial or
   customer use. Loopback evaluation only until then. This is the one item
   no amount of engineering work can clear.

### Helix-agent identity contract answer (2026-12-14)

Answering helix-agent `ce84b40` (`docs/runtime-contract.md` § Identity
continuity), recorded in `agent-os/contracts/session-context.md`:

1. **SID env name is `HELIX_SID_ID`**, exactly as helix-agent reads it.
   Provisioning now exports `HELIX_CARD_ID` (bare card id), `HELIX_CARD`
   (card path) and `HELIX_SID_ID` (only when the card declares a SID) from
   both `infra/provision-voice.py::write_env` and `helix-onboard.sh`. No
   `SID_ID`/`HELIX_SID` alias is emitted. `helix-onboard.sh` also stopped
   writing the slug into `NIPAE_NAMESPACE`; it now uses the card id, matching
   `provision-voice`.
2. **`acting_hash` is the value to mix in, not `hash`.** `hash` covers
   provenance, insights, changelog and appendix, so it moves on bookkeeping
   edits and would mint a new identity for them. `acting_hash` covers the
   seven acting keys: that is the behaviour a caller talks to. The full hash
   stays the record integrity value and ledger chain input.
3. **No env copy of `acting_hash`.** The runtime reads it from the verified
   card; an env duplicate is a second source of truth that can drift.
4. Card-Protocol's false-fail concern is closed on the OMO side: the compiler
   emits `business-card/0.2` with plural `**Channels:**` and plain anchors,
   and the parser accepts 0.1 and 0.2, so a strict reader gets the same
   `operations.channels` and the same acting hash.

Evidence: `infra/test_provision_voice.py` 12/12 (new tests assert
`HELIX_CARD_ID`/`HELIX_CARD`/`HELIX_SID_ID`, namespace from card id, and the
absence of any acting-hash env var); `dna-foundry/compiler` 53/53.
