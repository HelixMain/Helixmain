"""Pick the first usable provider. Ollama is the local fallback.

This does not call a provider and does not read or return a key. A provider
with a null base, or one that still needs a key, is skipped.
"""
from __future__ import annotations

import json
from pathlib import Path

CONFIG_PATH = Path(__file__).with_name("provider_router.json")


def load_config(path: Path = CONFIG_PATH) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("order") != ["kilo", "ovh", "nemotron", "ollama"]:
        raise ValueError("provider order is fixed")
    return data


def route(config: dict, probes: dict[str, str] | None = None) -> dict:
    """probes maps a name to up, down, or unconfigured. Missing means up."""
    state = probes or {}
    trace = []
    chosen = None
    for name in config["order"]:
        item = (config.get("providers") or {}).get(name) or {}
        base = item.get("api_base")
        needs_key = bool(item.get("requires_key"))
        probe = state.get(name, "up")
        if needs_key or not isinstance(base, str) or not base.startswith("http://127.0.0.1"):
            trace.append({"name": name, "used": False, "reason": "unconfigured"})
            continue
        if probe != "up":
            trace.append({"name": name, "used": False, "reason": probe})
            continue
        trace.append({"name": name, "used": True, "reason": "selected"})
        chosen = {"name": name, "model": item.get("model"), "api_base": base}
        break
    return {
        "chosen": chosen,
        "trace": trace,
        "spend_usd": 0,
        "key_material": False,
    }
