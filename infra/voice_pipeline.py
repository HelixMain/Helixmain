"""OMO's side of the Agent-phone telephony port.

Division of labour, fixed by Agent-phone's `InboundRouter` contract
(`agent_phone/inbound.py`, commit `fe865d0`):

- Agent-phone owns the SIP session lifecycle and the DID -> agent -> SID/CARD
  gate. A refused DID never reaches audio, never creates a pipeline handle.
- OMO supplies `VoicePipelinePort`: `start_call(session)` for an accepted,
  identity-bound session and `end_call(session)` when it is over.
- OMO also owns the one call site that tells the router its PBX restarted, so
  stale sessions close instead of hanging.

Nothing here invents a SID or CARD format: the router passes its own
`SipSession` with `sid` and `card_id` already validated, and we only carry
those public references through.

No secrets live in this module. Provider keys stay behind
`infra/provider_registry.py` credential refs.
"""
from __future__ import annotations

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
    """SID + compiled public CARD for each callable agent of one tenant.

    Produced by the OMO card compiler (public layer only) and the SID
    service; the path is per tenant so a call cannot cross tenants.
    """
    raw = os.environ.get("HELIX_SID_CARDS_DIR", "").strip()
    base = Path(raw) if raw else Path("/etc/helix/telephony/sid_cards")
    return base / f"{tenant}.json"


# -- the port ---------------------------------------------------------------


@dataclass(frozen=True)
class CallHandle:
    """What the pipeline keeps for one accepted call. Public refs only."""

    session_id: str
    did: str
    agent_pubkey_hex: str
    sid: str
    card_id: str
    tenant: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "did": self.did,
            "sid": self.sid,
            "card_id": self.card_id,
            "tenant": self.tenant,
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
        handle = CallHandle(
            session_id=getattr(session, "session_id", ""),
            did=getattr(session, "did", ""),
            agent_pubkey_hex=getattr(session, "agent_pubkey_hex", ""),
            sid=getattr(session, "sid", ""),
            card_id=getattr(session, "card_id", ""),
            tenant=self.tenant,
        )
        missing = [name for name in ("session_id", "did", "sid", "card_id") if not getattr(handle, name)]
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


def build_router(
    tenant: str,
    *,
    pipeline: CardVoicePipeline | None = None,
    did_map: str | Path | None = None,
    sid_cards: str | Path | None = None,
) -> Any:
    """One InboundRouter for a tenant: DID map + SID/CARD registry + our port."""
    phone = _agent_phone()
    return phone.InboundRouter(
        phone.load_did_mapping(did_map or did_map_path()),
        phone.load_sid_cards(sid_cards or sid_cards_path(tenant)),
        pipeline=pipeline if pipeline is not None else CardVoicePipeline(tenant=tenant),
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
        "sid": getattr(answered, "sid", ""),
        "card_id": getattr(answered, "card_id", ""),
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
