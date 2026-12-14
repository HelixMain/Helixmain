# OpenBot Eco foundation (Phase 1, private, loopback only)

One private tenant, no customers, no public exposure. This note records the
shape that exists on `contabo-vps` today and the parts that are blocked.

Licence boundary (unchanged, not negotiable here): upstream OpenBot is
PolyForm Noncommercial 1.0.0 and OpenBot Eco is a competing coordination
service. No public listener, no TLS front, no customer deployment until the
user obtains written commercial/fork/hosting rights.

## Tenant

| Field | Value |
| --- | --- |
| Tenant id | `eco` (single private tenant, Phase 1) |
| OpenBot instance | `openbot.service`, fork `865fa236`, host `vmi3841448` |
| Data dir | `/var/lib/openbot` (own user `openbot`, own config tree) |
| Listeners | `127.0.0.1` only: `28417` (sign-in callback) plus app-assigned ports. No `0.0.0.0` |
| Licence gate | private evaluation only |

## Authority pointers (who owns what)

| Authority | Loopback endpoint on the host | Owns |
| --- | --- | --- |
| HelixMain OMO | `http://127.0.0.1:3102` (`/dashboard/`, "HelixMain — Owner Dashboard") | company DNA: CARD.md, compiled cards, provider registry |
| SID SaaS | `http://127.0.0.1:3103` | character DNA: SID records, SID cards |
| Agent-Mesh | `http://127.0.0.1:3104` | Layer 2 calling front end |
| OpenBot Eco | app-assigned loopback port | the client shell: chats, agents, routines, MCP |

The Eco instance does **not** hold DNA. It reaches the OMO API
(`HELIX_API_URL=http://127.0.0.1:3101`) and, in Phase 2, the same card
namespace the other agents use. No DNA is copied into `/var/lib/openbot`.

Caddy on this host serves `dashboard.iadooh.duckdns.org` → 3102,
`sid.…` → 3103, `mesh.…` → 3104. Those are the HelixMain apps, not OpenBot.
OpenBot itself stays off Caddy and off 80/443. That was true before this
work and is unchanged; keep it that way.

## First real company (2026-12-14, created by Bino)

`helix-admin` exists at `/opt/helixmain/companies/helix-admin` with its own
`seckey`, `api-keys.json`, `account.json` and a 24h enroll token; it is
designated admin through `make-admin.py`. Not created or touched by this
slice. Two consequences:

- The provisioning scripts default to `/etc/helix/companies`, which on this
  host does not exist. Any run must set
  `HELIX_COMPANIES=/opt/helixmain/companies`. Recorded in the onboarding
  runbook; a defaults change would affect other hosts, so it is a Bino call.
- Passkeys are bound to `HELIX_RP_ID=dashboard.iadooh.duckdns.org` via a
  helix-api drop-in. If the Eco dashboard ever moves host, users re-enroll.
- Still no LLM credential on the host: no `provider-registry.json`, no
  `LLM_API_KEY`/`OPENROUTER_API_KEY` in any unit env. That remains the one
  blocker for a prompt turn.

## Provider registry seed (config only, no secrets)

`agent-os/contracts/provider-registry.eco-seed.json` is the tenant overlay
for the Eco tenant. Install it as a tenant fragment:

```bash
install -d /etc/helix/companies/eco
install -m 600 agent-os/contracts/provider-registry.eco-seed.json \
  /etc/helix/companies/eco/providers.json
python3 infra/provider_registry.py --role llm --tenant eco --format json
```

What it seeds (all swappable by editing that one file):

| Role | Adapter | Value | Note |
| --- | --- | --- | --- |
| `llm` (brain) | `openai-compat` | `https://openrouter.ai/api/v1`, `deepseek/deepseek-chat:free` | interim free route; `credential_ref: env:OPENROUTER_API_KEY`. Swap to DeepSeek by editing the file when its key exists |
| `embeddings` | `local-weights` | `BGE-M3` | |
| `image` | `local-weights` | `FLUX.2 Klein 4B` | |
| `video` | `local-weights` | `Wan 2.2` | |
| `jingle` | `local-weights` | `ACE-Step 1.5` | |
| `speech_tts` | `local-weights` | `Kokoro`, fallback `Qwen3-TTS` | |
| `subscriptions` | — | `[]` | Google AI Pro stays off until Phase 2 |

The model string is the real OpenRouter free-tier id. Bino's shorthand
"openrouter/free" is not a model id, so it is written as
`deepseek/deepseek-chat:free`; change it in that one file if another free
route is wanted.

Proof it is config, not code: `infra/test_provider_registry.py::EcoSeedTests`
installs the overlay in a temp tenant dir, resolves `llm` to OpenRouter,
fails loudly with no key, then resolves a different provider with a fake key
and confirms the public view never contains it. No source change between the
two resolutions.

## Agent layer

Registered custom ACP agents and their install matrix live in
`docs/openbot-eco-acp.md`. In short: Cline 3.0.76, VT Code 0.190.0 and
Kiro CLI 3.10.2 are installed and listed; Qoder has no ACP mode; Dirac has no
installable source; helix-agent's adapter registers but stays inert without
identity values.

Agent profile and instructions (persona, remit) are set through the app's own
agent settings, which is a local renderer path. On a headless host there is
no config-only way to write them, so Phase 1 ships without a custom persona.
Setting one requires either a desktop client on the host or a protocol
extension. That is a known gap, not a hidden hack.

## What is proven vs blocked

Proven: instance active and enabled, loopback-only listeners, four ACP agent
entries loaded by the store, VTCode and Cline and Kiro answering ACP
`initialize`, helix-agent passing 5/5 real ACP adapter tests, registry seed
resolving through the loader.

Blocked on the user: Cline sign-in, Kiro sign-in, one OpenRouter/LLM
credential for the tenant, the helix-agent identity decision, Qoder's ACP
support, Dirac's source. None of these can be cleared from inside OMO.
