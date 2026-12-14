"""One call path for every provider request: select, then retry by code.

`select()` answers *who* serves a request. This module answers *how the request
is made*: timeout, attempt budget, and which failures deserve another attempt.
Keeping that in one place is the difference between "we handle rate limits" and
"each call site has its own `except` that treats 429 as fatal".

The rules are the taxonomy's, not ours:

- a retryable code (`RATE_LIMITED`, `TIMEOUT`, `PROVIDER_ERROR`) gets another
  attempt, up to the budget;
- everything else is final on the first attempt: a 401 is the same answer
  forever, and a capability miss needs a different candidate, not a faster one;
- when the retry budget runs out, the caller gets the LAST normalized error, not
  a bare exception, so it can decide without parsing a message.

The transport is injected, so tests exercise 429-then-200, repeated timeouts and
"401 sent exactly once" without a network.
"""
from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any, Callable

try:  # module import in tests, script import at the CLI
    from . import provider_health as health
    from . import provider_registry as registry
except ImportError:  # pragma: no cover
    import provider_health as health  # type: ignore[no-redef]
    import provider_registry as registry  # type: ignore[no-redef]

DEFAULT_TIMEOUT_SEC = 30.0
DEFAULT_ATTEMPTS = 3
MAX_BACKOFF_SEC = 4.0


class ProviderCallError(Exception):
    """A provider call that will not be attempted again.

    Carries the taxonomy code so a caller can branch on it, plus the attempt count
    and the last transport payload. `detail` is scrubbed by provider_health.
    """

    def __init__(self, code: str, message: str, *, role: str, model: str | None = None,
                 attempts: int = 0, retryable: bool = False):
        super().__init__(message)
        self.code = code
        self.role = role
        self.model = model
        self.attempts = attempts
        self.retryable = retryable

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": False,
            "code": self.code,
            "role": self.role,
            "model": self.model,
            "attempts": self.attempts,
            "retryable": self.retryable,
            "detail": str(self),
        }


@dataclass
class CallResult:
    ok: bool
    role: str
    model: str | None
    attempts: int
    code: str | None = None
    payload: Any = None
    latency_ms: int = 0
    chosen: str | None = None
    skipped: list[dict[str, Any]] = field(default_factory=list)
    # "ok", "skip" (the transport declined to contact: no endpoint) or "fail".
    status: str = "ok"

    def as_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "status": self.status,
            "role": self.role,
            "model": self.model,
            "attempts": self.attempts,
            "code": self.code,
            "chosen": self.chosen,
            "latency_ms": self.latency_ms,
            "skipped": self.skipped,
        }


def backoff_sec(attempt: int) -> float:
    """Short and capped: a caller waiting on a provider is a customer waiting."""
    return min(0.25 * (2 ** (attempt - 1)), MAX_BACKOFF_SEC)


def classify(exc: BaseException) -> str:
    """One place maps an exception onto the taxonomy."""
    return health.code_for_exception(exc)


def _status_of(payload: Any) -> int | None:
    if isinstance(payload, dict):
        status = payload.get("status")
        if isinstance(status, int) and not isinstance(status, bool):
            return status
    return None


def run(
    role: str,
    transport: Callable[[dict[str, Any], str, float], Any],
    *,
    tenant: str | None = None,
    capability: str | None = None,
    aspect: str | None = None,
    credential: str | None = None,
    slot: dict[str, Any] | None = None,
    timeout: float | None = None,
    attempts: int = DEFAULT_ATTEMPTS,
    sleep: Callable[[float], None] = time.sleep,
    settings_path: str | None = None,
    resolve_credential: bool = True,
) -> CallResult:
    """Select a candidate for `role`, then call it with retry by code.

    `transport(slot, credential, timeout)` performs one attempt and either returns
    a payload or raises. An HTTP transport should return `{"status": 429,
    "detail": ...}` for a non-2xx response: this module turns the status into a
    code, which is why a call site never has to know that 429 is retryable.
    """
    started = time.monotonic()
    if slot is None:
        try:
            slot = registry.select(role, tenant=tenant, capability=capability, aspect=aspect)
        except registry.SelectionError as exc:
            raise ProviderCallError(exc.code, str(exc), role=role, attempts=0) from exc

    if credential is None and resolve_credential:
        credential = registry.resolve_key(slot.get("credential_ref"), settings_path) or ""
    credential = credential or ""
    if resolve_credential and slot.get("credential_ref") and not credential:
        # Calling with an empty key spends an attempt to learn a 401 we already know.
        raise ProviderCallError(
            "PORT_AUTH_FAILED",
            f"{role} credential_ref {slot.get('credential_ref')} did not resolve; not contacted",
            role=role,
            model=slot.get("model"),
            attempts=0,
            retryable=False,
        )

    per_attempt = timeout or _coerce_float(slot.get("timeout_sec")) or DEFAULT_TIMEOUT_SEC
    attempt = 0
    overhead = 0.0
    last_code: str | None = None
    last_detail = ""

    while attempt < max(1, attempts):
        attempt += 1
        if overhead:
            sleep(overhead)
            overhead = 0.0
        try:
            payload = transport(slot, credential, per_attempt)
        except BaseException as exc:  # noqa: BLE001 - normalized below
            code = classify(exc)
            last_code = code
            last_detail = health._scrub(f"{type(exc).__name__}: {exc}", credential)
            if not health.is_retryable(code):
                break
            overhead = backoff_sec(attempt)
            continue

        if isinstance(payload, dict) and payload.get("status") == "skip":
            # The transport decided there is nothing to contact (no endpoint for
            # this adapter). That is a skip, not a pass and not a failure.
            return CallResult(
                ok=False,
                status="skip",
                role=role,
                model=slot.get("model"),
                attempts=attempt,
                payload=payload,
                latency_ms=int((time.monotonic() - started) * 1000),
                chosen=slot.get("chosen"),
            )
        status = _status_of(payload)
        detail = health._scrub(str((payload or {}).get("detail", "")), credential) if isinstance(payload, dict) else ""
        if status is not None and not 200 <= status < 300:
            code = health.code_for_http(status)
            last_code = code
            last_detail = detail or f"HTTP {status}"
            if not health.is_retryable(code):
                break
            overhead = backoff_sec(attempt)
            continue

        return CallResult(
            ok=True,
            role=role,
            model=slot.get("model"),
            attempts=attempt,
            payload=payload,
            latency_ms=int((time.monotonic() - started) * 1000),
            chosen=slot.get("chosen"),
        )

    code = last_code or "PORT_PROVIDER_ERROR"
    raise ProviderCallError(
        code,
        last_detail or f"{role} call failed with {code} after {attempt} attempt(s)",
        role=role,
        model=slot.get("model"),
        attempts=attempt,
        retryable=health.is_retryable(code),
    )


def _coerce_float(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if value > 0 else None


def main(argv: list[str]) -> None:
    """`provider_client.py --role llm [--tenant SLUG]` — one real call, reported."""
    import json
    import sys

    role = "llm"
    tenant = None
    capability = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else ""
        if arg == "--role":
            role = nxt
            i += 2
        elif arg == "--tenant":
            tenant = nxt or None
            i += 2
        elif arg == "--capability":
            capability = nxt or None
            i += 2
        else:
            raise SystemExit(f"unknown argument {arg}")

    spec = registry.health_spec(role, tenant=tenant)
    try:
        out = run(role, health._default_transport, tenant=tenant, capability=capability)
    except ProviderCallError as exc:
        print(json.dumps({"health": spec, **exc.as_dict()}, indent=2))
        raise SystemExit(2)
    print(json.dumps({"health": spec, **out.as_dict(), "payload": out.payload}, indent=2))


if __name__ == "__main__":  # pragma: no cover
    import sys

    main(sys.argv[1:])
