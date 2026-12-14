# OMO telephony port (Agent-phone `InboundRouter`)

Agent-phone owns the SIP call lifecycle, the DID route table and the
SID/CARD identity gate. OMO supplies what it cannot own: the shared
STT -> agent -> TTS pipeline and the one call site that tells the router its
PBX restarted. Their commit: `fe865d0` (`agent_phone/inbound.py`).

## What OMO implements

| Contract | OMO class / function | File |
| --- | --- | --- |
| `VoicePipelinePort.start_call(session)` / `end_call(session)` | `CardVoicePipeline` | `infra/voice_pipeline.py` |
| Router construction (DID map + binding registry + port) | `build_router(tenant, ...)` | `infra/voice_pipeline.py` |
| Accept path, refusal as a value | `accept_call(router, did)` | `infra/voice_pipeline.py` |
| PBX restart hook | `pbx_restarted(router)` and `PbxRestartWatcher` | `infra/voice_pipeline.py` |

`CardVoicePipeline` carries only public references forward: `session_id`,
`did`, `agent_pubkey_hex` (from `session.pubkey.value`), `sid_id` (`.sid` is a
back-compat property), `card_id`, `acting_hash`, tenant, and
`binding_signature_verified`. Agent-phone has already validated the binding's
structure, so OMO never re-invents the format. When a
stage (STT / agent / TTS) is not injected, its slot is read from the tenant
provider registry (`speech_stt`, `llm`, `speech_tts`), so a misconfigured
tenant fails before audio instead of mid-sentence.

## Where the production data lives

| Data | Path / source | Notes |
| --- | --- | --- |
| DID -> agent map | `/etc/helix/telephony/did_routes.json` (`HELIX_DID_MAP` overrides) | root-owned config, never in git; the Agent-phone fixtures are fictional |
| Callable agents of one tenant | `/etc/helix/telephony/sid_cards/<tenant>.json` (`HELIX_SID_CARDS_DIR` overrides) | one file per tenant, an array of `helix.agent-identity-binding/1` records (`agent-os/contracts/agent-identity-binding.json`). The path kept its historical name; `bindings_path()` is the alias for new code |
| Binding signature check | `_verify_binding_signatures` in `infra/voice_pipeline.py` | agent-phone validates structure only, so the Ed25519 check over the canonical body happens at the door and fails closed |
| Provider slots | `infra/provider_registry.py` tenant overlay | credential refs only |

The tenant argument keeps a call inside one company: there is no global
binding file to fall through to.

No field mapping happens at the boundary: the record is verified and handed to
`AgentBindingRegistry.from_records` byte for byte. Diffs D8 (the `schema`/`type`
discriminator) and D9 (`card_id` vs `card_hash`) were both settled at agent-phone
`c05de82`, which removed the `type` alias and restored `card_id` to the card id;
the shim that used to bridge them is gone, because any renaming breaks the
signature it is supposed to preserve.

## Call sites

1. **Accepting a call**: whoever owns the SIP gateway loop calls
   `accept_call(router, did)` after FreeSWITCH reports an inbound INVITE on a
   DID. An unmapped DID returns `{"accepted": false, "code":
   "UnmappedDidError"}` and never reaches the pipeline; a mapped DID without a
   SID/CARD binding returns `UnboundIdentityError`.
2. **PBX restart**: `PbxRestartWatcher.poll()` from the supervisor loop of the
   process that built the router. A down -> up transition calls
   `router.pbx_restarted(reason="pbx_restart")` once and returns how many live
   calls were closed. It must run in the same process as the router, because
   sessions live in memory.

Today no OMO process owns a router: the SIP gateway on Contabo is bare
FreeSWITCH (`helix-sip-gateway.service`), so the watcher has no live call site
yet. Wiring it belongs with the Agent-voice/Agent-phone gateway integration
(Bino's routing call), not with a code change in this slice.

## Evidence

`python3 -m unittest infra.test_voice_pipeline -v` — 9 tests, 9 pass:

- real `InboundRouter` from the Agent-phone checkout:
  mapped DID accepted and reaches `start_call`; unmapped DID refused with
  `UnmappedDidError`; mapped DID without a binding refused with
  `UnboundIdentityError`; hangup calls `end_call`; `pbx_restarted` closes live
  calls and is idempotent.
- our own layer: incomplete session refused, refusal returned as a value,
  watcher fires exactly once per restart.

The integration class uses OMO's own fixtures
(`infra/fixtures/telephony/`), not Agent-phone's, so the fictional DIDs stay
in one place.
