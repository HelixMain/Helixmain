"""OMO's side of the Agent-phone telephony port.

Division of labour, fixed by Agent-phone's `InboundRouter` contract
(`agent_phone/inbound.py`; the binding-registry interface arrived in `fc5b5c7`):

- Agent-phone owns the SIP session lifecycle and the DID -> agent -> binding
  gate. A refused DID never reaches audio, never creates a pipeline handle.
- The tenant file is an array of `helix.agent-identity-binding/1` records
  (`agent-os/contracts/agent-identity-binding.json`). Agent-phone validates the
  STRUCTURE only, so the signature check lives here (`_verify_binding_signatures`)
  and fails closed.
- OMO supplies `VoicePipelinePort`: `start_call(session)` for an accepted,
  identity-bound session and `end_call(session)` when it is over.
- OMO also owns the one call site that tells the router its PBX restarted, so
  stale sessions close instead of hanging.

Nothing here invents a SID or CARD format: the router passes its own
`SipSession` with `sid_id`, `card_id` and `acting_hash` already validated, and we
only carry those public references through.

No secrets live in this module. Provider keys stay behind
`infra/provider_registry.py` credential refs.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

__all__ = [
    "CallHandle",
    "CardVoicePipeline",
    "DidRefused",
    "PipelineUnavailable",
    "PbxRestartWatcher",
    "accept_call",
    "build_router",
    "did_map_path",
    "pbx_restarted",
    "sid_cards_path",
    "bindings_path",
]


class PipelineUnavailable(RuntimeError):
    """agent-phone is not installed in this environment."""


class DidRefused(RuntimeError):
    """The router refused the DID before audio; no pipeline handle exists."""

    def __init__(self, code: str, reason: str):
        super().__init__(f"{code}: {reason}")
        self.code = code
        self.reason = reason


# -- where the production mappings live -------------------------------------


def did_map_path() -> Path:
    """DID -> agent-pubkey map. Config, root-owned, never in git."""
    raw = os.environ.get("HELIX_DID_MAP", "").strip()
    return Path(raw) if raw else Path("/etc/helix/telephony/did_routes.json")


def sid_cards_path(tenant: str) -> Path:
    """Where one tenant's callable agents live. Kept under its old name and path.

    The FILE CONTENT changed with agent-phone `fc5b5c7`: it used to be a SID/CARD
    registry (`{agent_pubkey_hex, sid, card_md}`, card id and hash parsed out of
    the CARD text); it is now an array of `helix.agent-identity-binding/1`
    records. The path stayed so existing deployments keep their file; `bindings_path`
    is the name to use in new code.
    """
    raw = os.environ.get("HELIX_SID_CARDS_DIR", "").strip()
    base = Path(raw) if raw else Path("/etc/helix/telephony/sid_cards")
    return base / f"{tenant}.json"


def bindings_path(tenant: str) -> Path:
    """The same file as `sid_cards_path`, named for what it now holds."""
    return sid_cards_path(tenant)


# -- the port ---------------------------------------------------------------


@dataclass(frozen=True)
class CallHandle:
    """What the pipeline keeps for one accepted call. Public refs only.

    `sid_id` is the canonical id (agent-phone aliases `session.sid` to it). The
    acting hash is carried because it is what the card-grounding check compares
    against: a call bound to a card that has since been edited must reload, not
    keep quoting the old one.
    """

    session_id: str
    did: str
    agent_pubkey_hex: str
    sid_id: str
    card_id: str
    acting_hash: str = ""
    tenant: str | None = None
    # False when no Ed25519 verifier is installed here (the record still parsed
    # and the door's own structural validation passed). Never silently "true".
    binding_signature_verified: bool = False

    @property
    def sid(self) -> str:
        """Back-compat for callers written against `sid`."""
        return self.sid_id

    def as_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "did": self.did,
            "sid_id": self.sid_id,
            "card_id": self.card_id,
            "acting_hash": self.acting_hash,
            "tenant": self.tenant,
            "binding_signature_verified": self.binding_signature_verified,
        }


@dataclass
class CardVoicePipeline:
    """STT -> card-grounded agent -> TTS, as the router's pipeline port.

    The three stages are injected so tests and future providers swap without
    touching the router. When a stage is omitted, its provider slot is read
    from the tenant registry (`speech_stt`, `llm`, `speech_tts`) so a missing
    configuration fails here, loudly, rather than mid-sentence.
    """

    stt: Callable[[CallHandle], Any] | None = None
    agent: Callable[[CallHandle, str], str] | None = None
    tts: Callable[[CallHandle, str], Any] | None = None
    on_start: Callable[[CallHandle], None] | None = None
    tenant: str | None = None
    handles: dict[str, CallHandle] = field(default_factory=dict)

    def _stage_or_registry(self, role: str, stage: Any, adapter_role: str) -> Any:
        if stage is not None:
            return stage
        from . import provider_registry  # local import: no import cost until a call

        slot = provider_registry.resolve_role(role, tenant=self.tenant)
        if not slot.get("adapter"):
            raise PipelineUnavailable(f"provider slot {adapter_role} has no adapter")
        return slot

    def start_call(self, session: Any) -> CallHandle:
        # `session.pubkey` is a PubkeyRef(alg, encoding, value) since fc5b5c7; older
        # sessions carried `agent_pubkey_hex`. Read both so a mixed rollout works.
        pubkey = getattr(session, "pubkey", None)
        pubkey_value = getattr(pubkey, "value", "") if pubkey is not None else ""
        handle = CallHandle(
            session_id=getattr(session, "session_id", ""),
            did=getattr(session, "did", ""),
            agent_pubkey_hex=pubkey_value or getattr(session, "agent_pubkey_hex", ""),
            sid_id=getattr(session, "sid_id", "") or getattr(session, "sid", ""),
            card_id=getattr(session, "card_id", ""),
            acting_hash=getattr(session, "acting_hash", ""),
            tenant=self.tenant,
            binding_signature_verified=bool(getattr(session, "binding_signature_verified", False)),
        )
        missing = [name for name in ("session_id", "did", "sid_id", "card_id") if not getattr(handle, name)]
        if missing:
            raise PipelineUnavailable(f"accepted session is missing {', '.join(missing)}")
        # Resolve what is not injected, so a misconfigured tenant fails now.
        self._stage_or_registry("speech_stt", self.stt, "speech_stt")
        self._stage_or_registry("llm", self.agent, "llm")
        self._stage_or_registry("speech_tts", self.tts, "speech_tts")
        self.handles[handle.session_id] = handle
        if self.on_start is not None:
            self.on_start(handle)
        return handle

    def end_call(self, session: Any) -> None:
        self.handles.pop(getattr(session, "session_id", ""), None)

    def live_calls(self) -> Iterable[CallHandle]:
        return tuple(self.handles.values())


# -- router construction and the accept path --------------------------------


def _agent_phone() -> Any:
    try:
        import agent_phone  # type: ignore[import-not-found]
    except ImportError as exc:  # pragma: no cover - depends on the host
        raise PipelineUnavailable(
            "agent_phone is not installed; install the Agent-phone package to take calls"
        ) from exc
    return agent_phone


def _verify_binding_signatures(phone: Any, records: list[dict[str, Any]]) -> None:
    """Check every signed binding here, at the door.

    agent-phone validates a record's STRUCTURE but has no Ed25519 verifier, so a
    forged-but-well-formed binding would pass its loader. This is the check that
    makes the signature mean something, and it fails closed: a binding that
    carries a signature we cannot verify is refused rather than downgraded.

    A record with no signature at all is accepted (the registry is root-owned and
    the doors are mid-migration) but is reported as unverified on the handle, so
    an operator can see the weaker state instead of assuming parity.
    """
    signed = [r for r in records if isinstance(r, dict) and r.get("signature")]
    if not signed:
        return
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as exc:  # pragma: no cover - host dependent
        raise PipelineUnavailable(
            "binding records are signed but no Ed25519 verifier is installed "
            "(pip install cryptography), refusing to answer calls unverified"
        ) from exc

    def canonical(record: dict[str, Any]) -> bytes:
        body = {k: v for k, v in record.items() if k not in ("signature", "carrier")}
        return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")

    for record in signed:
        signer = record.get("signer_pubkey")
        # A key is always {alg, encoding, value}; a bare hex signer is refused
        # rather than coerced, because coercion is how two shapes start drifting.
        value = signer.get("value") if isinstance(signer, dict) else None
        if not isinstance(value, str) or len(value) != 64:
            raise phone.IdentityBindingError(
                f"binding for {record.get('sid_id')} is signed but names no signer_pubkey.value"
            )
        try:
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(value))
            key.verify(bytes.fromhex(str(record["signature"])), canonical(record))
        except Exception as exc:
            raise phone.IdentityBindingError(
                f"binding signature failed for {record.get('sid_id')}: {type(exc).__name__}"
            ) from exc


def _for_agent_phone(record: dict[str, Any]) -> dict[str, Any]:
    """Adapt one canonical record to what agent-phone's loader accepts today.

    CONTRACT DIFF D8: `AgentBinding.from_record` refuses any field outside its own
    allow-list, and that list omits `schema`. The discriminator is required by
    `agent-os/contracts/agent-identity-binding.json`, so the record keeps it on the
    wire and this shim drops it at the one boundary that cannot read it.

    Order matters: the signature is verified on the ORIGINAL bytes, because
    removing a field changes the canonical body and would invalidate it. A door
    that receives an already-stripped record therefore cannot verify it, which is
    why D8 is a real diff and not a style preference.
    """
    out: dict[str, Any] = {}
    for key, value in record.items():
        if key == "schema":
            # They call the discriminator `type`; same value, same meaning.
            out["type"] = value
        elif key == "card_id":
            # CONTRACT DIFF D9: agent-phone requires card_id to be a 64-hex card
            # HASH, while the contract keeps card_id as the id (dna_...) and carries
            # the hash in card_hash. Send the hash in their slot and keep the real
            # id out of their loader rather than passing a value that fails its
            # grammar. When they accept card_id+card_hash, drop this branch.
            continue
        elif key == "card_hash":
            out["card_id"] = value
        else:
            out[key] = value
    return out


def build_router(
    tenant: str,
    *,
    pipeline: CardVoicePipeline | None = None,
    did_map: str | Path | None = None,
    bindings: str | Path | None = None,
    sid_cards: str | Path | None = None,
) -> Any:
    """One InboundRouter for a tenant: DID map + binding registry + our port.

    `sid_cards` is accepted as an alias of `bindings` for existing callers; both
    point at the tenant's `helix.agent-identity-binding/1` array.
    """
    phone = _agent_phone()
    path = Path(bindings or sid_cards or bindings_path(tenant))
    try:
        text = path.read_text()
    except FileNotFoundError:
        # No bindings is not an exception to route around: the router refuses
        # every DID as unbound, which is exactly right for an unprovisioned tenant.
        text = "[]"
    records = json.loads(text)
    if not isinstance(records, list):
        raise PipelineUnavailable(f"{path} must hold an array of binding records")
    _verify_binding_signatures(phone, records)
    records = [_for_agent_phone(r) if isinstance(r, dict) else r for r in records]

    pipe = pipeline if pipeline is not None else CardVoicePipeline(tenant=tenant)
    return phone.InboundRouter(
        phone.load_did_mapping(did_map or did_map_path()),
        phone.AgentBindingRegistry.from_records(records),
        pipeline=pipe,
    )


def accept_call(router: Any, did: str) -> dict[str, Any]:
    """Route, answer, and report. A refusal is a value, never an exception here."""
    try:
        session = router.route(did)
    except Exception as exc:  # UnmappedDidError / UnboundIdentityError / config
        code = type(exc).__name__
        return {"accepted": False, "code": code, "reason": str(exc), "did": did}
    answered = router.answer(session)
    return {
        "accepted": True,
        "did": getattr(answered, "did", did),
        "session_id": getattr(answered, "session_id", ""),
        "sid_id": getattr(answered, "sid_id", "") or getattr(answered, "sid", ""),
        "card_id": getattr(answered, "card_id", ""),
        "acting_hash": getattr(answered, "acting_hash", ""),
        "state": getattr(getattr(answered, "state", None), "value", None),
    }


# -- PBX restart ------------------------------------------------------------


def pbx_restarted(router: Any, reason: str = "pbx_restart") -> int:
    """Close every active session after a PBX restart. Returns how many.

    Synchronous and idempotent on Agent-phone's side: it never waits on the
    PBX and a second call is a no-op.
    """
    closed = router.pbx_restarted(reason=reason)
    return len(closed) if closed is not None else 0


@dataclass
class PbxRestartWatcher:
    """Turns a PBX liveness signal into the router's restart hook.

    The owner of the router (the process that built it) calls `poll()` from
    its supervisor loop. A down -> up transition is a restart; the router is
    told once. Wire `poll()` into whichever supervisor owns the router, never
    into a different process than the one holding the sessions.
    """

    router: Any
    is_running: Callable[[], bool]
    reason: str = "pbx_restart"
    _was_running: bool | None = None
    last_closed: int = 0

    def poll(self) -> int:
        running = bool(self.is_running())
        previous = self._was_running
        self._was_running = running
        if previous is False and running:
            self.last_closed = pbx_restarted(self.router, self.reason)
            return self.last_closed
        return 0
