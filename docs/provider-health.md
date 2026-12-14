# Provider runtime: health checks, error codes, fallback selection

Status: **working**. `infra/provider_health.py` (probe, normalize, report) and
`infra/provider_registry.py` (`select`, `--select`, `--health`).

## What a health check is allowed to say

Three verdicts, and only three:

| Verdict | Meaning |
| --- | --- |
| `ok` | contacted the provider, got a 2xx |
| `fail` | contacted it, or could not; carries a normalized code |
| `skip` | never contacted anything: no credential, or a local adapter with no endpoint |

`skip` exists because a probe that "passes" without a network call is worse than
no probe: it puts a green light over a deployment nobody has tested. The report
therefore has two booleans, not one:

```json
{"ok": true, "complete": false, "counts": {"ok": 0, "fail": 0, "skip": 6}}
```

`ok` means nothing failed. `complete` means everything was actually checked. A
dashboard that shows only `ok` will show green on an unprobed stack, which is
exactly the bug this split prevents.

```bash
python3 infra/provider_registry.py --health                 # every role
python3 infra/provider_registry.py --health --role llm      # one role
python3 infra/provider_health.py --format text              # table
```

## Error normalization (the six codes)

Mirrored from card-protocol's `PORT_*` taxonomy, not imported: OMO must not take
a runtime dependency on another repository for six constants, and a mirror that
drifts is caught by a test that reads the other checkout when it is present.

| Code | Retried? | Comes from |
| --- | --- | --- |
| `PORT_AUTH_FAILED` | no | 401, 402, 403 |
| `PORT_RATE_LIMITED` | **yes** | 429 |
| `PORT_TIMEOUT` | **yes** | 408, socket timeout, a transport that raises TimeoutError |
| `PORT_UNSUPPORTED_CAPABILITY` | no | 404, 405, 501 |
| `PORT_INVALID_INPUT` | no | other 4xx |
| `PORT_PROVIDER_ERROR` | **yes** | 5xx, DNS failure, refused connection, anything unrecognized |

Rules that follow from the table rather than from taste:

- **Retry follows the code, never the message.** A 401 is the same answer on
  every attempt; retrying it is latency with a side of rate-limit budget.
- **Default is two attempts**, with a short capped backoff (0.25 s, 0.5 s), because
  a health check people run by hand must not take longer than the thing it checks.
- **`detail` is one scrubbed line**: no stack frames, and the credential is
  replaced with `[redacted]` if a transport ever echoes it.

## Selection: enabled, capability, fallback

`select(role, tenant, capability)` walks the candidates in order: the primary
slot, then each `fallback` entry. A candidate is usable only when it is enabled
and (if the request names a capability) either declares no capability list or
declares the one asked for.

```json
{"role": "llm", "capabilities": ["llm.chat"],
 "fallback": [{"model": "vision-model", "capabilities": ["llm.chat", "llm.vision"]}]}
```

- **A disabled provider is never selected.** `enabled: false` on the primary
  moves selection to the fallback; if every candidate is disabled the call refuses.
- **A capability miss falls back**, and if no candidate declares it, the refusal
  names it: `PORT_UNSUPPORTED_CAPABILITY`, `role llm has no enabled candidate for
  capability 'llm.vision'`, with a per-candidate `skipped` list saying which were
  disabled and which declared something else.
- **Absent `capabilities` means "no restriction"**; an empty list means "serves
  nothing", which is how a capability is switched off without switching off the
  provider.
- Fallback entries may be a model string (the common case) or an object with
  `enabled`/`capabilities`, so "the next model" and "the same model on a tier that
  still has quota" are both expressible. `normalize_fallback` gives every consumer
  one shape.

```bash
python3 infra/provider_registry.py --role llm --select --capability llm.chat
# refusal is a value, not a traceback: {"ok": false, "code": "PORT_UNSUPPORTED_CAPABILITY", ...}, exit 2
```

## Evidence

`python3 -m unittest infra.test_provider_health` — **23 tests**:

- the mirrored code set equals the six, and matches card-protocol when that
  checkout is present;
- HTTP status mapping (401/403/429/404/422/500/503);
- only rate-limit, timeout and provider errors are retryable;
- no credential → `skip` with zero attempts, nothing contacted;
- local adapter → `skip`, not a fake pass;
- success → `ok`, one attempt;
- timeout → `PORT_TIMEOUT`, retried, two attempts;
- 429 then 200 → `ok` after two attempts;
- 401, 400, 404 → each sent exactly once (`attempts == 1`), never retried;
- 500 → `PORT_PROVIDER_ERROR`, retried;
- a transport that raises with the credential and a traceback in its message →
  neither the secret nor `Traceback` appears in `detail`;
- unknown role → normalized failure, not an exception;
- summary separates `ok` from `complete`;
- selection: disabled primary skipped, all-disabled refuses with the role named,
  capability miss falls back, capability miss with no candidate refuses by name,
  no capability list serves anything, empty list serves nothing, tenants do not
  share a selection, and the CLI prints a refusal with its code and exit 2.

## Known limits

- The default transport is generic (`GET {base_url}/models`, bearer token). A
  provider with a different health path needs a per-adapter override, which is a
  small table away but not guessed here.
- `select()` decides; it does not call. Wiring retry-on-failure into each call
  site is per-role work, and the API's own gateway (`aiGateway.ts`) has its own
  retry loop today.
