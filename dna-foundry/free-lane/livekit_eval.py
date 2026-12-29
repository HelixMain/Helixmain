"""Local LiveKit spike eval. It does not sign up, spend, or open a socket."""
from __future__ import annotations

PASSING = {
    "mode": "spec-only",
    "signup": False,
    "spend_usd": 0,
    "cloud_url": None,
    "api_key": None,
    "join": False,
    "language": "en-US",
}


def evaluate(config: dict) -> dict:
    reasons: list[str] = []
    if config.get("signup") is True:
        reasons.append("signup")
    if config.get("spend_usd") not in (0, 0.0, None):
        reasons.append("spend")
    cloud = config.get("cloud_url")
    if isinstance(cloud, str) and cloud.strip():
        reasons.append("cloud_url")
    key = config.get("api_key")
    if isinstance(key, str) and key.strip():
        reasons.append("api_key")
    if config.get("join") is True:
        reasons.append("join")
    if config.get("language") not in (None, "en-US"):
        reasons.append("language")
    return {"ok": not reasons, "reasons": reasons, "spend_usd": 0 if not reasons else config.get("spend_usd")}
