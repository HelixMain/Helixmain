# Universal plug-and-play audit — tranche 1 (OMO, report only)

Rule (user blueprint §2-3,5): lock interfaces, not vendors. HelixMain owns
company DNA / CARD.md; every external service is a replaceable provider
behind a port+adapter, chosen via a tenant provider registry;
credentials live only in a secret store. This tranche changes no
behaviour — it classifies what exists and drafts the smallest port +
registry shape for the next tranche.

## Classification

| Piece | Verdict | File refs |
| --- | --- | --- |
| LLM gateway + per-business/per-aspect resolution | **Reuse** the pattern; **adapt** its closure | `dna-foundry/api/src/services/aiGateway.ts`, `.../services/settings.ts` |
| Agent provider sync (settings → agent config) | **Reuse** pattern, **adapt** endpoint table | `infra/sync-agent-provider.py` |
| Voice provisioning LLM wiring | **Replace** hardcodes | `infra/provision-voice.py:236-243`, `helix-onboard.sh:565-572` |
| Memory provider env (per-company minipae) | **Reuse** (landed Round 4), **adapt** relay default | `infra/provision-voice.py` NIPAE_* block, `helix-onboard.sh` |
| Speech (STT/TTS/voices) | **Missing** port; scattered provider calls | `infra/call_e2e.py`, `dna-foundry/api/src/index.ts` `/voices*` |
| Telephony port (register/dial/answer/hold/transfer/hangup/DTMF/record) | **Missing** | only `infra/sip/` (72c381b) exists |
| FreeSWITCH | **One adapter** of the future port (scaffold) | `infra/sip/freeswitch/*.xml` |
| Kamailio | **Evaluate-candidate** adapter (registration/routing complement, not a hard-coded path) | absent today |
| Tenant provider registry + integration manager | **Missing** as one layer (three partial resolvers instead) | see below |
| Credential store | **Adapt**: 0600-file discipline reused, plaintext-keys file must become ref-only | `/etc/helix/settings.json` via `settings.ts` |

## What already is registry-shaped (reuse)

`settings.ts` is a genuine proto-registry: closed `PROVIDERS` union,
`PROVIDER_ENV` (provider→secret env name), `PROVIDER_MODELS`,
`keyForProvider()` (business→account→env), and `resolveModel()`
(aspect→business→account→built-in) with a `modelSource` audit string.
`aiGateway.ts` adds a fallback chain (primary→openrouter→deepseek) and
cost logging. `sync-agent-provider.py` mirrors the same precedence into
agent config and already refuses non-OpenAI-compatible providers
honestly (`NOT_OPENAI_COMPAT = {"anthropic"}`) instead of silently
404ing. Memory identity is now per-company and card-scoped
(`NIPAE_NSEC` derived from the company's own seckey,
`NIPAE_NAMESPACE=mem/card/<card_id>`), never a shared platform key.

## Provider lock-ins (named, with refs)

1. **Voice env hardcodes DeepSeek regardless of settings.**
   `provision-voice.py:237-238` and `helix-onboard.sh:566-567` always
   write `LLM_BASE_URL=https://api.deepseek.com/v1` +
   `LLM_MODEL=deepseek-chat`, while `llm_key()` (provision-voice.py:156-163)
   picks the key by the *settings* provider. Key from provider A, endpoint
   of provider B — the exact silent-mismatch class
   `infra/provision-agent.py:47` warns about for chat agents.
2. **Closed provider unions/tables in code.** `Provider` union
   (aiGateway.ts:22, settings.ts), per-provider `fetch` switch with
   literal URLs (aiGateway.ts:350-385), hardcoded `COST_TABLE`,
   `OPENAI_COMPAT` URL map (sync-agent-provider.py:41-51). Adding or
   swapping a vendor is a code change in 3 places.
3. **Default vendor baked in.** `DEFAULT_PROVIDER="deepseek"` /
   model `deepseek-chat` (aiGateway.ts:570-571, settings.ts:98-211).
4. **Credentials in a 0600 plaintext JSON file.** `/etc/helix/settings.json`
   holds raw keys (`settings.ts:46-66`, `keys.<provider>`), plus env
   fallback, plus per-company copies in voice `env` files. Discipline
   (0600, never printed, hints only) is good; the store is a file, not a
   secret-store interface, and there is no per-credential rotation
   abstraction (rotation is vendor-specific scripts:
   `infra/rotate-deepseek-key.sh`, `infra/rotate-llm-key.sh`).
5. **Single hardcoded relay default.**
   `wss://omokoda.duckdns.org:3443` as `RELAY` fallback in both
   provisioners (provision-voice.py:36, helix-onboard.sh) supplies both
   signalling (`AGENT_VOICE_RELAYS`) and, by default, memory
   (`NIPAE_RELAYS`).
6. **Host-path vendor coupling.** `/opt/minipae` import paths
   (provision-voice.py:58-62, helix-onboard.sh), ZeroClaw config paths
   (sync-agent-provider.py), `/root/rebuild_fake_mic.py` Whisper/Piper
   wiring (call_e2e.py).
7. **Speech has no selection point.** ElevenLabs called directly from
   API routes (`ELEVENLABS_API_KEY`, index.ts `/voices/elevenlabs`),
   Kokoro listed first in the catalog, Whisper→Piper hardwired in the
   e2e script. No registry entry chooses STT/TTS per tenant.
8. **Telephony absent as a port.** Layer 3 today = FreeSWITCH templates +
   loopback proof endpoint (72c381b). No register/dial/answer/hold/
   transfer/DTMF/record operations exist anywhere; the only bridge
   selection is the loopback-or-off env decision (Round 4).

## Smallest next-tranche shape (draft, not implemented)

One registry file per tenant key (card_id), consumed by both the API
(TS) and provisioning (Python); credentials referenced, never embedded:

```json
{
  "tenant": "dna_c1640d90",
  "providers": {
    "llm":       { "adapter": "openai-compat", "base_url": "https://…",
                   "model": "…", "credential_ref": "secret://helix/llm/dna_c1640d90",
                   "fallback": ["openrouter"] },
    "speech_stt": { "adapter": "whisper-local", "credential_ref": null },
    "speech_tts": { "adapter": "kokoro", "fallback": ["elevenlabs"],
                    "credential_ref": "secret://helix/tts" },
    "memory":    { "adapter": "minipae", "relays": "env:HELIX_NIPAE_RELAYS",
                   "credential_ref": "derived:company-seckey" },
    "telephony": { "adapter": "freeswitch", "bridge": "loopback",
                   "credential_ref": "secret://helix/sip/trunk" }
  }
}
```

Resolution order stays what `resolveModel()` already proves:
tenant-aspect → tenant → account → built-in default. `credential_ref`
resolves against the host secret store (env/0600 file today,
vault tomorrow) behind one `get_secret(ref)` — registry files and
`--check` output carry refs and `hasCredential` booleans only.

### Telephony port (ops)

```python
class TelephonyPort(Protocol):
    def register(self) -> None: ...
    def unregister(self) -> None: ...
    def dial(self, did: str, card_id: str) -> str: ...        # -> call_id
    def answer(self, call_id: str) -> None: ...
    def hold(self, call_id: str, on: bool) -> None: ...
    def transfer(self, call_id: str, target: str) -> None: ...
    def hangup(self, call_id: str) -> None: ...
    def send_dtmf(self, call_id: str, digits: str) -> None: ...
    def start_recording(self, call_id: str) -> str: ...       # -> recording ref
    def stop_recording(self, call_id: str) -> str: ...
    def on_event(self, cb) -> None: ...  # incoming(did,card_id) answered dtmf ended error
```

Adapters: `freeswitch` (72c381b templates + ESL, media owner),
`kamailio` (evaluate-candidate: registration + routing front-end,
handing media to FreeSWITCH — a complement, never a hard-coded path),
`proof` (existing `infra/sip/sip_endpoint.py`, local tests),
`off` (explicit no-telephony, cf. `AGENT_VOICE_HTTP_BRIDGE=off`).
DID→card_id mapping stays provisioning data; identity downstream is
unchanged (SID + CARD acting_hash + `mem/card/<card_id>` + policy gate).

## Tranche-2 implementation order (proposed)

1. `provider_registry` (Python) + settings.ts reading the same JSON;
   provision-voice/onboard take `LLM_BASE_URL`/`LLM_MODEL` from it
   (fixes lock-in #1) — behaviour-preserving for current DeepSeek tenants.
2. `TelephonyPort` protocol + `proof` adapter wrapping sip_endpoint.py;
   FreeSWITCH adapter stays scaffold until the user unblock (carrier
   credentials + number approval, infra/sip/README.md).
3. Speech selection points behind the same registry (`speech_stt/tts`).
4. Credential refs: migrate `keys.*` reads behind `get_secret(ref)`;
   settings.json keeps 0600 discipline meanwhile.
