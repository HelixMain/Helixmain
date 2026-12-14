"""Connection test + health check for provider slots, with honest SKIPs.

Two rules decide the shape of this module:

1. **No credential means SKIP, never PASS.** A probe that "succeeds" because it
   never contacted anything is worse than no probe: it is a green dashboard light
   over a broken deployment.
2. **Errors are normalized to the card-protocol six-code taxonomy** (the constants
   below), because a caller deciding whether to retry must not parse English or a
   provider's private error JSON. Retry follows the code, not the message: a 401
   is not retried, a timeout is.

The attempt loop lives in provider_client: a probe and a real call must not
disagree about which codes are worth retrying. The probe is transport-injectable
so tests exercise every code without the network, and the default transport is a
plain urllib request with a timeout, built from the slot's `health` block when it
has one: a health check that can hang is a health check that takes the dashboard
down with it.

Secrets: the credential is read through the registry's `credential_ref` and is
never included in a result. `detail` is scrubbed of it before returning, because
an HTTP client that echoes the request headers into an exception message would
otherwise print the key into a log.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any, Callable

try:  # imported as a module in tests, as a script nowhere
    from . import provider_client as client
    from . import provider_registry as registry
except ImportError:  # pragma: no cover - direct script use
    import provider_client as client  # type: ignore[no-redef]
    import provider_registry as registry  # type: ignore[no-redef]

# card-protocol PORT_* taxonomy. Mirrored rather than imported: OMO must not take
# a runtime dependency on another repository for six constants, and a mirror that
# drifts is caught by test_normalized_codes_match_card_protocol when that
# checkout is present.
NORMALIZED_ERROR_CODES = (
    "PORT_AUTH_FAILED",
    "PORT_RATE_LIMITED",
    "PORT_TIMEOUT",
    "PORT_UNSUPPORTED_CAPABILITY",
    "PORT_INVALID_INPUT",
    "PORT_PROVIDER_ERROR",
)

# Only these are worth another attempt. AUTH_FAILED and INVALID_INPUT are the same
# answer on every retry, and UNSUPPORTED_CAPABILITY needs a different candidate,
# not a faster one.
RETRYABLE_CODES = frozenset({"PORT_RATE_LIMITED", "PORT_TIMEOUT", "PORT_PROVIDER_ERROR"})

# Adapters that answer locally have no endpoint to probe.
LOCAL_ADAPTERS = frozenset({"local-weights", "local", "piper", "whisper", "none"})

DEFAULT_TIMEOUT = 3.0
DEFAULT_ATTEMPTS = 2


def is_retryable(code: str | None) -> bool:
    return code in RETRYABLE_CODES


def code_for_http(status: int) -> str:
    """Map an HTTP status onto the taxonomy.

    402 and 403 are auth: the provider is refusing THIS credential, and no retry
    with the same credential changes that. 404/405/501 mean the endpoint or
    capability is not there.
    """
    if status in (401, 402, 403):
        return "PORT_AUTH_FAILED"
    if status == 429:
        return "PORT_RATE_LIMITED"
    if status in (404, 405, 501):
        return "PORT_UNSUPPORTED_CAPABILITY"
    if 400 <= status < 500:
        return "PORT_INVALID_INPUT"
    if status == 408:
        return "PORT_TIMEOUT"
    return "PORT_PROVIDER_ERROR"


def code_for_exception(exc: BaseException) -> str:
    if isinstance(exc, (TimeoutError,)) or "timeout" in type(exc).__name__.lower():
        return "PORT_TIMEOUT"
    if isinstance(exc, urllib.error.HTTPError):
        return code_for_http(int(exc.code))
    if isinstance(exc, (urllib.error.URLError, ConnectionError, OSError)):
        # DNS failure, refused connection, TLS refusal: the provider is not
        # reachable, which is a provider error and not an input problem.
        return "PORT_PROVIDER_ERROR"
    return "PORT_PROVIDER_ERROR"


def _scrub(text: str, secret: str) -> str:
    """One readable line: no frames, no secret, no leading newlines.

    A stack trace in a health report is noise at best and a leak at worst, and a
    caller reading `detail` should get a sentence, not a code path.
    """
    if secret and secret in text:
        text = text.replace(secret, "[redacted]")
    text = text.replace("Traceback (most recent call last):", " ")
    kept = [line for line in text.splitlines() if not line.strip().startswith('File "')]
    joined = " ".join(part.strip() for part in kept if part.strip())
    return joined[:200]


def _default_transport(slot: dict[str, Any], credential: str, timeout: float) -> dict[str, Any]:
    """Probe one attempt over HTTP, using the slot's own `health` block.

    The generic `GET {base_url}/models` is right for OpenAI-compatible APIs and
    wrong for everything else, so a slot may declare its own path, method,
    expected status and whether the credential goes in a bearer header. Without
    that block we keep the generic probe and SAY it is generic, rather than
    pretending a guessed endpoint is the provider's contract.
    """
    base = (slot.get("base_url") or "").rstrip("/")
    if not base:
        return {"status": "skip", "reason": "no base_url to probe"}
    spec = slot.get("health") or {"path": "/models", "method": "GET",
                                  "expect_status": [200, 201, 204], "auth": "bearer"}
    url = base + spec["path"]
    req = urllib.request.Request(url, method=spec.get("method", "GET"))
    if credential and spec.get("auth", "bearer") == "bearer":
        req.add_header("Authorization", f"Bearer {credential}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - https config
            body = resp.read(2048)
            raw_status = resp.status
    except urllib.error.HTTPError as exc:
        body = b""
        raw_status = int(exc.code)
        detail = str(exc.reason)
        if raw_status not in spec.get("expect_status", []):
            return {"status": raw_status, "detail": detail}
        return {"status": 200, "http_status": raw_status, "detail": f"expected status {raw_status}"}
    if raw_status in spec.get("expect_status", []):
        return {"status": 200, "http_status": raw_status,
                "detail": body[:200].decode("utf-8", "replace")}
    return {"status": raw_status, "detail": body[:200].decode("utf-8", "replace")}


def probe(
    role: str,
    tenant: str | None = None,
    *,
    capability: str | None = None,
    transport: Callable[[dict[str, Any], str, float], dict[str, Any]] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    attempts: int = DEFAULT_ATTEMPTS,
    sleep: Callable[[float], None] = time.sleep,
    settings_path: str | None = None,
) -> dict[str, Any]:
    """Test one role's slot and report a normalized verdict.

    Returns `status` in {ok, fail, skip}; `skip` is not a failure and not a pass.
    """
    started = time.monotonic()
    result: dict[str, Any] = {
        "role": role,
        "adapter": None,
        "model": None,
        "base_url": None,
        "capability": capability,
        "status": "skip",
        "code": None,
        "retryable": False,
        "attempts": 0,
        "latency_ms": 0,
        "detail": "",
    }

    if role in registry.ROLES and role not in registry.served_roles():
        # A role the contract knows but this runtime does not serve: a skip, not a
        # failure. Failing would make a dashboard report a problem with someone
        # else's provider. A name outside the table is a different case and falls
        # through to select(), which refuses it.
        result.update(
            status="skip",
            detail=f"role {role} is not served by this runtime: not contacted",
        )
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        return result

    try:
        slot = registry.select(role, tenant=tenant, capability=capability)
    except registry.SelectionError as exc:
        result.update(status="fail", code=exc.code, retryable=is_retryable(exc.code), detail=str(exc))
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        return result
    except registry.RegistryError as exc:
        result.update(status="fail", code="PORT_PROVIDER_ERROR", detail=_scrub(str(exc), ""))
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        return result

    result.update(adapter=slot.get("adapter"), model=slot.get("model"), base_url=slot.get("base_url"))

    credential = registry.resolve_key(slot.get("credential_ref"), settings_path) if slot.get("credential_ref") else ""
    if slot.get("adapter") in LOCAL_ADAPTERS:
        result.update(
            status="skip",
            detail="local adapter: nothing to probe over the network",
        )
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        return result
    if not credential:
        result.update(
            status="skip",
            detail=f"no credential for {slot.get('credential_ref') or 'this slot'}: not contacted",
        )
        result["latency_ms"] = int((time.monotonic() - started) * 1000)
        return result

    send = transport or _default_transport
    # The attempt loop lives in provider_client: one place decides that 429 is
    # retryable and 401 is not, for a probe and for a real call alike.
    try:
        out = client.run(
            role,
            send,
            tenant=tenant,
            capability=capability,
            credential=credential,
            slot=slot,
            timeout=timeout,
            attempts=attempts,
            sleep=sleep,
            resolve_credential=False,
        )
        if out.status == "skip":
            result.update(status="skip", detail=_scrub(str((out.payload or {}).get("reason", "not contacted")), credential))
            result["attempts"] = out.attempts
            result["latency_ms"] = int((time.monotonic() - started) * 1000)
            return result
        result.update(
            status="ok",
            code=None,
            retryable=False,
            detail=_scrub(str((out.payload or {}).get("detail", "")), credential),
        )
        result["attempts"] = out.attempts
    except client.ProviderCallError as exc:
        if exc.attempts == 0:
            # select() refused before any attempt: the role has no candidate.
            result.update(status="fail", code=exc.code, retryable=is_retryable(exc.code),
                          detail=_scrub(str(exc), credential))
        else:
            result.update(status="fail", code=exc.code, retryable=is_retryable(exc.code),
                          detail=_scrub(str(exc), credential))
            result["attempts"] = exc.attempts

    result["latency_ms"] = int((time.monotonic() - started) * 1000)
    return result


def probe_all(
    tenant: str | None = None,
    *,
    transport: Callable[[dict[str, Any], str, float], dict[str, Any]] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    attempts: int = DEFAULT_ATTEMPTS,
    sleep: Callable[[float], None] = time.sleep,
) -> list[dict[str, Any]]:
    roles = sorted((registry._load_json(registry.defaults_path(), "defaults").get("providers") or {}))
    for _name, doc in registry.load_layers(tenant):
        for role in (doc.get("providers") or {}):
            if role not in roles:
                roles.append(role)
    return [
        probe(role, tenant=tenant, transport=transport, timeout=timeout, attempts=attempts, sleep=sleep)
        for role in roles
    ]


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    counts = {"ok": 0, "fail": 0, "skip": 0}
    for item in results:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    return {
        "schema": "helix.provider-health/1",
        # ok means "nothing failed". complete means "everything was actually
        # checked": a report full of SKIPs is not evidence that providers work, and
        # collapsing the two is how a dashboard shows green over an unprobed stack.
        "ok": counts["fail"] == 0,
        "complete": counts["skip"] == 0 and counts["ok"] > 0,
        "counts": counts,
        "results": results,
    }


def main(argv: list[str]) -> int:
    tenant = None
    role = None
    fmt = "json"
    i = 0
    while i < len(argv):
        arg = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else ""
        if arg == "--tenant":
            tenant = nxt or None
            i += 2
        elif arg == "--role":
            role = nxt
            i += 2
        elif arg == "--format":
            fmt = nxt
            i += 2
        else:
            print(json.dumps({"ok": False, "error": f"unknown argument {arg}"}))
            return 2
    results = [probe(role, tenant=tenant)] if role else probe_all(tenant)
    report = summarize(results)
    if fmt == "text":
        for item in results:
            print(f"{item['role']:<12} {item['status']:<5} {item['code'] or '-':<26} {item['detail']}")
        print(f"ok={report['ok']} complete={report['complete']} counts={report['counts']}")
    else:
        print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main(__import__("sys").argv[1:]))
