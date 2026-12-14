# OpenBot Eco: ACP custom-agent registration and the Tier-0 roster

Scope: the Contabo OpenBot instance (`vmi3841448`, `ssh contabo-vps`,
`openbot.service`) at fork commit `865fa236`. Phase 1 is private,
loopback-only. The licence block still stands: PolyForm Noncommercial 1.0.0,
no public or customer exposure (see `openbot-connection-layer.md`).

Everything below was read or run on the host, not assumed.

## 1. The registration schema this build actually uses

| Item | Where | Value on this host |
| --- | --- | --- |
| Store path | `src/main/application-services.ts:1827-1830` | `<userData>/custom-agents.json` = `/var/lib/openbot/.config/OpenBot/custom-agents.json` |
| File schema | `src/main/custom-agent-store.ts:21-33` | `{"version":1,"agents":[{id,name,command,args,envNames,usagePrompt,secret}]}` |
| Save shape (test) | `scripts/custom-acp-agent-e2e.ts:74-104` | `save({id,name,command,args:[...],env:[{name,value}],usagePrompt})` |
| Field limits | `packages/contracts/src/ipc-custom-agents.ts:7-18` | 16 agents, command ≤1024, ≤32 args, arg ≤1024, ≤16 env names, env value ≤4096 |
| Env-name rule | `packages/contracts/src/ipc-custom-agents.ts:20` | `^[A-Za-z_][A-Za-z0-9_]*$` |
| Env values | `src/main/custom-agent-store.ts:118-121`, `:148`, `:205` | Names in clear text; values in one `safeStorage` ciphertext. Without a working cipher a value cannot be stored |
| Model id | `packages/contracts/src/agent-providers.ts:632` (`CUSTOM_AGENT_DEFAULT_MODEL`) | `<agentId>/default` in the picker |
| Spawn | `src/backend/custom-acp-agents-client.ts:632-645` | process `start()`, `initialize {}`, then `session/new` |
| Command resolution | `src/backend/acp-agent-command.ts:52-93` | absolute path, `~/…`, or a bare name on the login-shell `PATH` |
| Check | `src/backend/acp-agent-check.ts:86`, `:109` | temp folder, `initialize`, one `session/new` with `mcpServers: []` to read model names |
| IPC | `docs/architecture/providers.md:2117` | `customAgents` list/add/replace/remove/check/usage; local only, hidden from peers before protocol 5 |

Consequences we design around:

1. **No remote registration over the host protocol.** `customAgents` is a
   local renderer↔main IPC group. On a headless host the only ways to add an
   agent are (a) a desktop client on the same machine, or (b) writing
   `custom-agents.json` and restarting the service. We used (b), with the
   exact schema above, and verified the store loads it (see §4).
2. **Env values need the Electron `safeStorage` cipher.** A written file with
   `secret: null` and `envNames: []` is fine. A file that needs a value
   (API key, identity key) cannot be made valid by hand; that value must be
   entered through the app, or the process must inherit it another way.
3. **An agent that wants auth at `session/new` still registers.** Cline and
   Kiro answer `-32000 Authentication required` on `session/new` and appear
   in the picker; the sign-in happens in the agent's own CLI, not in OpenBot.

## 2. Registration actually applied (live, 2026-12-14)

`/var/lib/openbot/.config/OpenBot/custom-agents.json` (0600, `openbot:openbot`):

```json
{"version":1,"agents":[
 {"id":"cline","name":"Cline","command":"cline","args":["--acp"],"envNames":[],"usagePrompt":null,"secret":null},
 {"id":"vtcode","name":"VT Code","command":"vtcode","args":["acp","standard"],"envNames":[],"usagePrompt":null,"secret":null},
 {"id":"kiro","name":"Kiro CLI","command":"kiro-cli","args":["acp"],"envNames":[],"usagePrompt":null,"secret":null},
 {"id":"helix","name":"Helix Agent","command":"/opt/helixmain/tools/bin/helix-agent-acp","args":[],
  "envNames":["HELIX_NSEC_HEX","NIPAE_NSEC","HELIX_PUBKEY_HEX","NIPAE_OWNER","HELIX_CARD","HELIX_CARD_ID","HELIX_LOG_PATH","HELIX_DEDUP_PATH"],
  "usagePrompt":null,"secret":null}]}
```

Model ids in the picker: `cline/default`, `vtcode/default`, `kiro/default`,
`helix/default`.

Supporting host files, outside git:

- `/opt/helixmain/tools/bin/helix-agent-acp`: a 4-line `sh` wrapper that sets
  `PYTHONPATH=/opt/helixmain/repos/minipae` and execs
  `/opt/helixmain/tools/acpvenv/bin/python /opt/helixmain/repos/helix-agent/acp_adapter.py`.
  The wrapper exists so the adapter needs no stored env value just to import.
- `/opt/helixmain/tools/acpvenv`: Python venv with `httpx` and `websockets`
  (helix-agent imports them; the host has no venv for it).
- `/var/lib/openbot/.vtcode/vtcode.toml`: `[acp]\nenabled = true`. VTCode
  refuses ACP unless this is set, and config beats an env value here.
- `/opt/helixmain/tools/acp_probe.py`: a ~140-line stdlib ACP v1 probe
  (`initialize` → `session/new` → optional `session/prompt`, prints a JSON
  transcript). Used for every row of the matrix below.

`helix/default` is registered but **inert**: its identity env values are
absent, so the adapter fails closed with
`-32000 Authentication required: helix-agent identity not configured`. That
is the adapter's designed behaviour, not a bug (see §5).

## 3. Tier-0 install matrix (all commands run on `contabo-vps`)

| Agent | Installed | Version | Tier | In the picker | Blocker |
| --- | --- | --- | --- | --- | --- |
| Cline | yes, `npm i -g cline` | 3.0.76 | B, BYOK/free client | yes (`cline/default`) | `cline auth` (Cline account, ClinePass, or ChatGPT) or a provider key |
| VT Code | yes, GitHub release tarball into `/opt/helixmain/tools/vtcode`, symlinked to `/usr/local/bin/vtcode` | 0.190.0 | B, local/BYOK | yes (`vtcode/default`) | none for ACP; a provider key is needed for a prompt |
| Kiro CLI | yes, official installer `cli.kiro.dev/install` (needed `apt install unzip`), moved to `/usr/local/bin/kiro-cli` | 3.10.2 | A, free hosted | yes (`kiro/default`) | `kiro-cli login` (or `KIRO_API_KEY`): `session/new` returns `-32000 Not logged in` |
| Helix Agent | adapter present at `ba9f7d0` | 0.1.0 adapter | own | yes (`helix/default`) | identity env values (see §5); no model route on this host |
| Qoder CLI | yes, `npm i -g @qoder-ai/qodercli` | 1.1.111 | A, free hosted | **no** | no ACP mode: `qoder --help` has `login`, `-p`, `--remote*`, no `--acp` or `acp` subcommand, so it cannot be a custom ACP agent |
| Dirac | **no** | — | B | no | no headless-installable agent found: npm `dirac` is a Node-PG database layer, `codebuff` is shut down ("replaced by Freebuff"), and no `dirac` ACP binary exists in npm or the releases we could reach. Needs the exact source URL |

VTCode note: `npm i -g vtcode` fails (`Installation failed: Download failed
with status code: 404`) because its npm postinstall expects an asset name the
release does not ship. The release tarball
`vtcode-0.190.0-x86_64-unknown-linux-gnu.tar.gz` (28.5 MB) installs cleanly
and reports `vtcode-core 0.190.0+4187f95df298`.

## 4. Probe transcripts (ACP v1, stdio)

`python3 /opt/helixmain/tools/acp_probe.py -- <cmd>`:

```text
cline --acp
  initialize -> protocolVersion 1, agentInfo {name: cline, version: 3.0.76}
                authMethods: cline, cline-pass, openai-codex
  session/new -> error -32000 "Authentication required: Call authenticate before starting a session"

vtcode acp standard   (with [acp] enabled in vtcode.toml, as the openbot user)
  initialize -> protocolVersion 1, agentInfo {name: vtcode, version: 0.190.0}
                authMethods: oauth-openrouter, terminal-login
  session/new -> result session "vtcode-zed-session-0",
                 configOptions provider (includes openrouter, deepseek) and model lists
  session/update: available_commands_update

kiro-cli acp
  initialize -> protocolVersion 1, agentInfo {name: Kiro CLI Agent, version: 3.10.2}
                authMethods: kiro-login
  session/new -> error -32000 "Authentication required. Not logged in.
                 Set the KIRO_API_KEY environment variable or run `kiro-cli login`"

/opt/helixmain/tools/bin/helix-agent-acp   (no identity env)
  initialize  -> error -32000 "Authentication required: helix-agent identity not configured"
```

After the file write and `systemctl restart openbot`: service `active`,
`custom-agents:list` in `logs/trace.ndjson` returns `outcome: ok` (109 ms,
the store resolving four commands), listeners still loopback-only on
`127.0.0.1:28417` plus two app-assigned ports.

## 5. helix-agent adapter proof (real ACP turn, stubbed model)

The adapter's own ACP suite runs on the host and exercises the real adapter
process — handshake, session, streamed prompt, cancel, fail-closed identity,
card handling — with a stubbed LLM wrapper (documented in the test's
docstring; no OmniRouter key or network is touched):

```text
cd /opt/helixmain/repos/helix-agent
PYTHONPATH=/opt/helixmain/repos/minipae /opt/helixmain/tools/acpvenv/bin/python \
  -m unittest tests.test_acp -v
```

Result: `Ran 5 tests ... OK` (5 passed, 0 failed, 0 skipped):
`test_initialize_new_session_and_streamed_prompt`,
`test_session_cancel_returns_cancelled_without_chunk`,
`test_unknown_method_and_unknown_session_errors`,
`test_bad_identity_fails_closed`, `test_bad_card_fails_startup`.

Why the model is stubbed: `helix-agent/agent.py:29-31` hardcodes
`http://127.0.0.1:8300/v1`, model `free-pool`, key file
`/opt/ares/.omniroute_key_swarm_orchestrator`. Nothing listens on 8300 on
this host and that key file does not exist, so a live model call is
impossible until a router/key exists. That is a config gap in helix-agent,
not something OMO can fix without editing another repo.

## 6. Blocked on the user (exact items)

1. **Cline sign-in**: `cline auth` in a terminal on the host, or a provider
   API key. No OpenBot step can do this headlessly.
2. **Kiro sign-in**: `kiro-cli login` (device/browser flow) or a
   `KIRO_API_KEY`.
3. **One LLM/OpenRouter credential for the Eco tenant**: needed before any
   agent can answer a prompt. The instance has no provider connected and the
   VPS has no key material.
4. **helix-agent identity**: whether the Eco tenant mints its own Nostr
   identity (and where its `HELIX_*` values live) is a user/Bino decision.
   Until then `helix/default` stays inert.
5. **Qoder CLI**: no ACP mode in 1.1.111. If Qoder must be in the picker,
   someone has to confirm a newer build or an ACP-capable wrapper.
6. **Dirac**: needs the exact upstream source; nothing installable was found
   under that name.

## 7. Registry seeds: free route + premium route for every role (2026-12-14)

`agent-os/contracts/provider-registry.eco-seed.json` is the Eco tenant seed.
Shape rule (schema `helix.provider-registry/1`): `providers.<role>` is the
free/local default route; the premium paid adapter for the same role is an
aspect-scoped override under `scopes.<aspect>.<role>`, shipped with
`enabled: false`. Turning premium on is a config flip (`enabled: true` on
along the registry's existing loading layers) — no code change, no identity
recreation. Premium slots carry `secret://helix/...` credential REFERENCES
only; no literal key material exists in the seed, and `resolve_role` returns
the reference, never a value. The role list is closed by the schema, so
aspects with no role (below) are named gaps, not silent omissions.

| Capability (spec) | Role | Free/local default (Tier 0) | Premium option (`enabled: false`) |
| --- | --- | --- | --- |
| Brain / reasoning | `llm` | OpenRouter `deepseek/deepseek-chat:free` (`env:OPENROUTER_API_KEY` ref) | scope `brain`: DeepSeek Pro (`deepseek-reasoner`, `secret://helix/providers/deepseek`) |
| Company extraction LLM | `llm` | same free route | scope `extraction`: DeepSeek Pro, same vault ref |
| Avatar / mascot image | `image` | FLUX.2 Klein 4B (local weights) | scope `avatar`: Nano Banana Pro (`secret://helix/providers/google-ai-pro`) |
| Video | `video` | Wan 2.2 (local weights) | scope `video`: HeyGen talking avatar (`secret://helix/providers/heygen`) |
| Jingle / sonic logo | `jingle` | ACE-Step 1.5 (local weights) | scope `jingle`: ElevenLabs Music (`secret://helix/providers/elevenlabs`) |
| Voice TTS (realtime) | `speech_tts` | Kokoro (local), fallback Qwen3-TTS | scope `voice`: Cartesia Sonic (`secret://helix/providers/cartesia`) |
| Transcription STT | `speech_stt` | faster-whisper (local) | scope `transcription`: Deepgram Flux (`secret://helix/providers/deepgram`) |
| Embeddings / memory search | `embeddings` | BGE-M3 (local weights) | scope `embeddings`: Voyage (`secret://helix/providers/voyage`) |
| Telephony door | `telephony` | FreeSWITCH loopback profile (no credential) | scope `carrier`: Telnyx trunk via FreeSWITCH (`secret://helix/telephony/telnyx`) |
| Memory boundary | top-level `memory` | `private` scope, namespace `eco`, retention `keep`, sqlite adapter | n/a (policy block, not a provider) |
| Coding agents (ACP) | not a registry role | VTCode (local/BYOK), Kiro CLI free hosted — registered in `custom-agents.json` (§2–4) | Devin/Codex-class agents join the same ACP picker the same way; sign-ins are §6 named skips |

Defaults are starting defaults from the user specs on file (Free tier map +
model-lockdown-matrix, 2026-12-13, incl. the approval clarification:
DeepSeek brain, FLUX.2 Klein, Wan 2.2, ACE-Step, Kokoro, BGE-M3, Google AI
Pro Tier 1 first). The account-level Tier 1 subscription entry
(`secret://helix/subscriptions/tier1`, $19.99) already lives in
`provider-registry.defaults.json`; the Eco seed keeps `subscriptions: []`
(Phase 1 spends nothing). Every pick swaps by editing this JSON only.

Schema gaps closed by Card-Protocol provider-ports-0.2 amendment 1
(`d892549`, 2026-12-14; consumed in OMO, Card-Protocol schema files
untouched): the five capabilities below now seed exactly like the table
above — free default in `providers`, disabled premium override in
`scopes`, `secret://` refs only. OMO's closed role list (python + TS
readers, schema) accepts the new `web` role; unknown roles are still
refused at load.

| Capability (amendment 1) | Role(s) | Free/local default | Premium option (`enabled: false`) |
| --- | --- | --- | --- |
| `web.fetch` (port `web`) | `web` (new) | Crawl4AI local fetch (no credential) | scope `scrape`: Firecrawl hosted (`secret://helix/providers/firecrawl`) |
| `model.vision` (port `model`) | `llm` | free llm route declares it (local Qwen-VL/Gemma class per specs) | scope `vision`: Gemini vision (`secret://helix/providers/google-ai-pro`) |
| `model.ocr` (port `model`) | `llm` | free llm route declares it (Docling/PaddleOCR class per specs) | scope `ocr`: LlamaParse (`secret://helix/providers/llamaparse`) |
| `avatar_render.upscale` (port `avatar_render`) | `video` | free video route declares it (ffmpeg/Kaggle upscale chain) | scope `upscale`: Topaz (`secret://helix/providers/topaz`) |
| `avatar_render.lip_sync` (port `avatar_render`) | `video` | free video route declares it (MuseTalk/EchoMimic batch) | scope `lip_sync`: HeyGen (`secret://helix/providers/heygen`) |

## 8. Reproduce

```bash
ssh contabo-vps
sudo cat /var/lib/openbot/.config/OpenBot/custom-agents.json
sudo systemctl restart openbot && systemctl is-active openbot
python3 /opt/helixmain/tools/acp_probe.py --timeout 20 -- cline --acp
python3 /opt/helixmain/tools/acp_probe.py --timeout 20 -- env HOME=/var/lib/openbot vtcode acp standard
python3 /opt/helixmain/tools/acp_probe.py --timeout 20 -- kiro-cli acp
PYTHONPATH=/opt/helixmain/repos/minipae /opt/helixmain/tools/acpvenv/bin/python -m unittest tests.test_acp -v
```
