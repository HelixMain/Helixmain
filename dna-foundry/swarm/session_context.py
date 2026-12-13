# Session context: the one verified context every channel loads first.
#
# Blueprint (one agent, same verified identity/memory/permissions across
# messaging, phone, video, transaction): before a channel may think or act,
# it builds/loads a SessionContext that binds together
#   1. the CARD, hash-verified here (canonical_hash + acting_hash, the same
#      functions the Mentalism gate recomputes in SparkGatekeeper),
#   2. the SID identity reference (sid_id / sid_version; SID cryptographic
#      verification itself lives in the sid repo — the caller attests
#      sid_verified — set ONLY on a verifier ok, never from presence of an
#      id: TS verifySid(cert, previous?) implementations/typescript/src/sid.ts
#      (import dist/sid.js), or Python verify_sid(cert, previous=None) in
#      implementations/python/sid.py. Conformant = schema validates AND
#      verifier ok; pass previous for v>1 chain checks. Verifier ok proves
#      integrity, not liveness — gate on cert status=="live" separately if
#      sid_verified must imply a live agent. Issuance fails closed if
#      verified is claimed without a (well-formed) sid_id),
#   3. the ONE minipae memory namespace for this card: mem/card/<card_id>
#      (see REPOS.md: mem/card/<id>/* lives in minipae),
#   4. a scoped PolicyDecision grant, deny by default.
#
# This module decides nothing at action time and invents no parallel gate:
# every act/deploy/publish/send/mutate still goes through SparkGatekeeper
# POST /invoke (birth -> think -> act) with the embedded Rust-Session shape
# produced by to_gatekeeper_session(). Session loading only establishes
# *who/which card/which memory/under what grant* a channel starts from.

from __future__ import annotations

import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from canonical import acting_hash, canonical_hash

__all__ = [
    "SessionContextError",
    "memory_namespace_for",
    "verify_card",
    "build_session_context",
    "assert_session_current",
    "to_gatekeeper_session",
]

CHANNELS = ("messaging", "phone", "video", "transaction")

# SID certificate id format (sid repo schema + both verifiers, sid/0.1 and
# sid/0.2): literal "sid_" + lowercase slug, max 96 chars. Distinct from the
# cert hash / acting_hash (64-hex) and from npub; the birth-event d-tag is
# this same id. Routed by Bino from the SID steward.
SID_ID_RE = re.compile(r"^sid_[a-z0-9][a-z0-9-]*$")


class SessionContextError(ValueError):
    """Fail-closed: no verified session context exists when this is raised."""


def _bare(hexstr: str) -> str:
    return hexstr[len("sha256:"):] if hexstr.startswith("sha256:") else hexstr


def _now(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    return now if now.tzinfo else now.replace(tzinfo=timezone.utc)


def memory_namespace_for(card_id: str) -> str:
    """The single minipae namespace for a card (REPOS.md convention)."""
    if not card_id or "/" in card_id or card_id.startswith("."):
        raise SessionContextError(f"invalid card_id for memory namespace: {card_id!r}")
    return f"mem/card/{card_id}"


def verify_card(card: dict) -> dict:
    """Recompute card hash, acting_hash and the structural hash chain.

    Mirrors SparkGatekeeper's Mentalism gate (verify_card_hash /
    verify_hash_chain / verify_acting_hash). Raises SessionContextError on
    any mismatch — callers must not catch-and-continue.
    """
    for field in ("id", "version", "hash", "acting_hash", "organization_id", "status"):
        if field not in card:
            raise SessionContextError(f"card missing required field: {field}")
    if _bare(str(card["hash"])) != canonical_hash(card):
        raise SessionContextError("card hash mismatch: computed != stored hash")
    if _bare(str(card["acting_hash"])) != acting_hash(card):
        raise SessionContextError("acting_hash mismatch: computed != stored acting_hash")
    version = int(card["version"])
    prev = card.get("previous_hash")
    if version == 1 and prev:
        raise SessionContextError("v1 card must not have previous_hash")
    if version > 1 and not prev:
        raise SessionContextError(f"v{version} card missing previous_hash")
    return {
        "card_hash_verified": True,
        "acting_hash_verified": True,
        "hash_chain_verified": True,
        "card_id": card["id"],
        "card_version": version,
        "organization_id": card["organization_id"],
        "status": card["status"],
    }


def _scoped_grant(card: dict, verification: dict, requested_tools, tool_allowlist, policy_seed) -> dict:
    """Deny by default. A scoped allow exists only when every condition holds:
    card hash-verified (verify_card already ran), card not draft, caller asked
    for specific tools, and each granted tool is in the compiler allowlist.
    Topics carry the policy-seed verdicts (escalate collapses to deny here;
    the hold queue at /invoke time remains the escalation path)."""
    base = {
        "decision": "deny",
        "matched_rule": "session-default-deny",
        "reason": "no scoped grant requested or conditions not met; deny by default",
        "scope": {"tools": [], "topics": [], "channels": []},
    }
    if not requested_tools:
        return base
    if card.get("status") == "draft":
        base["reason"] = "draft card: session may load for review but grants nothing"
        return base
    allowed = {t["tool"] for t in (tool_allowlist or {}).get("tools", [])}
    tools = sorted({t for t in requested_tools if t in allowed})
    if not tools:
        base["matched_rule"] = "session-tool-not-allowlisted"
        base["reason"] = "requested tools are not in the card tool allowlist"
        return base
    topics = []
    for rule in (policy_seed or {}).get("rules", []):
        verdict = rule.get("verdict")
        topics.append({
            "topic": rule.get("topic"),
            "decision": {"allow": "allow", "approval_required": "approval_required"}.get(verdict, "deny"),
        })
    return {
        "decision": "allow",
        "matched_rule": "session-scoped-grant",
        "reason": "hash-verified card; grant limited to allowlisted tools (mutations still go through SparkGatekeeper /invoke)",
        "scope": {"tools": tools, "topics": topics, "channels": []},
    }


def build_session_context(
    card: dict,
    *,
    sid_id: str | None = None,
    sid_version: str = "sid/0.1",
    sid_verified: bool = False,
    channels: tuple[str, ...] = CHANNELS,
    requested_tools: tuple[str, ...] = (),
    tool_allowlist: dict | None = None,
    policy_seed: dict | None = None,
    ttl_seconds: int = 3600,
    now: datetime | None = None,
    session_id: str | None = None,
    birth_receipt_id: str | None = None,
) -> dict:
    """Build the session context every channel loads first. Fail-closed:
    raises SessionContextError if the card hashes do not verify, or if SID
    verification is claimed without a sid_id."""
    verification = verify_card(card)
    if sid_id is not None and not (len(sid_id) <= 96 and SID_ID_RE.match(sid_id)):
        raise SessionContextError(f"malformed sid_id (want ^sid_[a-z0-9][a-z0-9-]*$, max 96 chars): {sid_id!r}")
    if sid_verified and not sid_id:
        raise SessionContextError("sid_verified claimed without sid_id: refusing to issue session context")
    unknown = [c for c in channels if c not in CHANNELS]
    if unknown:
        raise SessionContextError(f"unknown channel(s): {unknown}")
    issued = _now(now)
    expires = issued + timedelta(seconds=ttl_seconds)
    grant = _scoped_grant(card, verification, requested_tools, tool_allowlist, policy_seed)
    grant["scope"]["channels"] = list(channels)
    return {
        "id": session_id or f"sess_{secrets.token_hex(6)}",
        "organization_id": card["organization_id"],
        "card_id": card["id"],
        "card_version": int(card["version"]),
        "card_hash": _bare(str(card["hash"])),
        "acting_hash": _bare(str(card["acting_hash"])),
        "sid": {"id": sid_id, "version": sid_version, "verified": bool(sid_verified)},
        "memory_namespace": memory_namespace_for(str(card["id"])),
        "channels": list(channels),
        "grant": {
            "decision": grant["decision"],
            "matched_rule": grant["matched_rule"],
            "reason": grant["reason"],
            "scope": grant["scope"],
        },
        "verification": {
            "card_hash_verified": True,
            "acting_hash_verified": True,
            "hash_chain_verified": True,
            "checker": "omo.session_context.verify_card (canonical parity with spark-gatekeeper mentalism gate)",
        },
        "birth_receipt_id": birth_receipt_id,
        "issued_at": issued.isoformat(),
        "expires_at": expires.isoformat(),
    }


def assert_session_current(ctx: dict, card: dict, *, now: datetime | None = None) -> None:
    """Re-check a loaded context against a (possibly newer) card: expiry,
    verified hashes, and card/acting_hash binding. Raises on any drift —
    the mentalism gate in SparkGatekeeper applies the same checks again at
    /invoke time; this is the channel-side early fail."""
    verify_card(card)
    if ctx.get("card_id") != card["id"]:
        raise SessionContextError("session bound to different card")
    if int(ctx.get("card_version", -1)) != int(card["version"]):
        raise SessionContextError("session bound to older card version; re-issue required")
    if _bare(str(ctx.get("acting_hash", ""))) != _bare(str(card["acting_hash"])):
        raise SessionContextError("session acting_hash stale; re-issue required")
    if _bare(str(ctx.get("card_hash", ""))) != _bare(str(card["hash"])):
        raise SessionContextError("session card_hash stale; re-issue required")
    expires = datetime.fromisoformat(ctx["expires_at"])
    if _now(now) > expires:
        raise SessionContextError("session expired")


def to_gatekeeper_session(ctx: dict) -> dict[str, Any]:
    """The SessionContext embedded as the SparkGatekeeper Rust `Session`
    (types.rs) for ActionRequest.session — unchanged field names, so a
    channel passes this straight into POST /invoke."""
    return {
        "id": ctx["id"],
        "card_id": ctx["card_id"],
        "card_version": int(ctx["card_version"]),
        "acting_hash": ctx["acting_hash"],
        "birth_receipt_id": ctx.get("birth_receipt_id") or "",
        "created_at": ctx["issued_at"],
        "expires_at": ctx["expires_at"],
    }
