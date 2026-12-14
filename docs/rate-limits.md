# Rate limiting and abuse friction (MASTER §13)

Config-driven, per-caller/per-company admission control on the doors that
spend, execute or approve. A refused attempt is answered with a named,
counted code **before** anything is executed, called, spent or approved:

| door | component | charged before | key |
|---|---|---|---|
| `extract` | API `POST /extract` | any provider call, card write | authenticated company |
| `call-session` | API `POST /call-session/:id` | consuming the call credential/code use | company + caller address hash |
| `bundle-promote` | API `POST /companies/:id/bundle/promote` | signing/publishing a bundle | company |
| `signup` | API `POST /auth/signup/options` + `/verify` | reserving/provisioning a company | caller address hash |
| `invoke` | gatekeeper `POST /invoke` | permission check, gates, hold queue, forwarding | acting_hash claim (else session_id, else `anonymous`) |
| `tools-call` | MCP `tools/call` dispatch | the tool handler (hence any API/provider call) | tenant argument (`companyId`/`organization_id`), else a shared `no-tenant` bucket |

Refusal shape (429; MCP: an `isError` result carrying the same fields):
`{ ok/status: "rate_limited", code: "rate_limit_exceeded", door, retry_after_seconds, limit, window_seconds }`
plus a `Retry-After` header on HTTP doors. Every refusal is counted where
the component already keeps its ledger: API refusals are audit-logged
(`rate_limit.<door>` / `rate_limit_exceeded`), gatekeeper refusals are
`refused` rows in the execution-history ledger, MCP refusals are recorded
in the dispatch ledger with reason code `rate_limited`.

## Configuration

One JSON shape everywhere; nothing about limits is hardcoded at the call
sites. Pointers: API `HELIX_RATE_LIMITS_FILE` (default
`/etc/helix/rate-limits.json`), gatekeeper `SPARK_RATE_LIMITS`, MCP
`HELIX_MCP_RATE_LIMITS` (same default file when the env var is unset).

```json
{
  "version": 1,
  "defaults": { "max_requests": 600, "window_seconds": 60 },
  "doors": {
    "extract":        { "max_requests": 10,  "window_seconds": 3600 },
    "call-session":   { "max_requests": 120, "window_seconds": 60 },
    "bundle-promote": { "max_requests": 10,  "window_seconds": 60 },
    "signup":         { "max_requests": 10,  "window_seconds": 60 },
    "invoke":         { "max_requests": 120, "window_seconds": 60 },
    "tools-call":     { "max_requests": 300, "window_seconds": 60 }
  },
  "max_keys": 10000
}
```

**These numbers are shipping defaults, not decided policy.** No owner
choice was available when they were written; they are stated here so a
human can change them in config. `extract` sits under the existing daily
credit meter; `call-session` is a volume guard above the tighter
per-code attempt limiter in `callCodes.ts` (whose `call_code_rate_limited`
refusals still own code guessing); `signup` sits in front of the older
built-in per-IP signup throttle, which still applies behind it.

A missing file (or unset pointer) means these defaults. A file that is
present but invalid — wrong version, unknown field, non-positive numbers,
unreadable JSON — **refuses to load**: the API and gatekeeper fail startup
naming the file and field; the MCP server refuses to start. Running
unlimited because the limits file is broken would defeat the door.

## Semantics and honest limits

- Fixed-window counters per (door, key). The window starts at the first
  charge in it. State is bounded: the bucket map never exceeds `max_keys`
  (expired windows are evicted first, then the oldest). No timers, no
  unbounded growth.
- **In-process, per-instance only.** A restart clears all counters, and
  N instances behind a balancer each allow the full limit. This is abuse
  friction against a runaway or hostile client of one process — **not** a
  network DDoS defence; that belongs to the host/network layer in front
  of the loopback listeners (see `docs/install-and-recovery.md`).
- Caller-address keys hash `x-real-ip` when present (the existing
  `callerKey` pattern, also used by the call-spend budget). Behind a
  proxy that does not set it, or a client that can spoof it, keys are
  only as honest as the proxy. The gatekeeper key is the acting_hash
  *claim* — flood friction per claimed caller, never authentication; the
  card policy and gates still judge every admitted call.
- The gatekeeper's internal RhythmGate rate store (gate scoring, celery
  of evidence per session) is a different mechanism and unchanged here.
- Limits count attempts, including ones later refused for other reasons
  (bad code, missing args). That is deliberate: the door cannot know a
  call is legitimate before charging it, and attempt-counting is what
  makes guessing expensive.

## Proving it

- API: `dna-foundry/api/test/rateLimit.test.mjs` — allowed control passes
  the door and fails later validation; excess refused by name; second
  company unaffected; call-session refusal precedes code consumption;
  audit entry written; unit tests for window reset, `max_keys` bound and
  config refusal.
- Gatekeeper: `spark-gatekeeper/tests/rate_limited_invoke.rs` — two
  allowed calls forward to a bus spy, the third is 429 `rate_limit_exceeded`
  reaching neither bus nor hold queue, second caller unaffected, refusal
  in execution history; unit tests in `src/rate_limit.rs`.
- MCP: `dna-foundry/mcp/rate-limit.test.js` — refused dispatch never
  reaches the stub API (call count frozen), second tenant admitted,
  1-second-window expiry readmits.
