# Permission-scoped tools

> Takeaway: a tool runs only when a policy is loaded, the tool is declared, and this
> card was granted it — and every refusal is a receipt that names the tool, before any
> handler or bus forward happens.

## Why the card allowlist is not enough

`tool-allowlist.json` says what a card MAY use. On its own it says nothing about
whether a name exists. A typo, an old name after a rename, or a name injected through
a proposal would all pass a gate that only asks "is this in the list?", and the failure
would arrive later as a 404 from the tool bus — after the action had already been
judged allowed.

So the gate learned the difference between **declared** and **granted**.

## The rule

| policy | declared | granted | result |
| --- | --- | --- | --- |
| none loaded | — | — | **deny** `TOOL_NO_POLICY` |
| loaded | no | — | **deny** `TOOL_UNDECLARED` |
| loaded | yes | no | **deny** `TOOL_NOT_GRANTED` |
| loaded | yes | yes | allow; the 7 gates then decide the action |

"None loaded" is a first-class state, not a crash and not an allow: a gate started
without a policy must say so per call. It is also why an empty catalogue is loud: it
declares nothing, so it denies every tool.

## Where it is enforced

- `spark-gatekeeper/src/permissions.rs` — `check()` (the decision) and `execute()`
  (runs a handler only on allow; the handler is moved into the allowed branch, so the
  compiler prevents "check afterwards").
- `POST /invoke` in `spark-gatekeeper/src/api.rs` — the permission check runs **before**
  the 7 gates and before any forward to the tool bus. A denial returns `403` with
  `{"status":"denied","reason":"permission","permission_receipt":{…}}` and no gate
  trail, because there was no action to judge.
- `SPARK_TOOL_CATALOGUE` in `spark-gatekeeper/src/bin/server.rs` — the declared list.
  Unset means every tool call is denied. A catalogue that does not parse disables
  `/invoke` rather than falling back to the allowlist alone.

## Hostile requests: what the suite actually drives

`spark-gatekeeper/tests/hostile_invoke.rs` (14 tests) posts real bodies to
`POST /invoke` through the real router. Every refusal case asserts three things, not
one: the answer is a refusal with a code, **nothing reached the tool bus** (a local TCP
spy counts and captures every connection the handler would make), and **nothing was
queued** for approval. A refusal that still forwarded, or still queued itself, would be
a refusal in the response body only.

| case | expected |
| --- | --- |
| undeclared tool | 403 `TOOL_UNDECLARED` + permission receipt, no gate trail |
| declared but not granted | 403 `TOOL_NOT_GRANTED` |
| empty catalogue | 403 `TOOL_UNDECLARED` (a grant with no declaration has no object) |
| no policy loaded | 503: it cannot judge, and unavailable is not allow |
| tool-name lookalikes (leading/trailing space, newline, case, fullwidth dot, zero-width space, `..`, `;`, NUL, query string) | 403 `TOOL_UNDECLARED`; never trimmed, folded or path-resolved into a granted name |
| duplicate `tool` key, tool as array, non-JSON, missing/typed `kind`, typed `tool` | 400/422 parse refusal, nothing forwarded |
| second tool hidden in `payload` | judged on the top-level name only; the forward carries the status envelope, and the payload's words never appear on the wire |
| wrong / absent `acting_hash` | 403 gate denial with trail |
| `act` with no session | 403 naming the missing session |
| replayed hold decision | second `/held/:id/deny` is 404; a replay cannot re-decide |
| control: granted `birth` | 200 and exactly one forward (so the suite cannot pass by forwarding nothing) |

Two deliberate mutations were run against this suite while writing it: making
`permissions::check` allow everything, and removing the call from the route. Each
killed four tests. A library-only test would have missed the second.

### The honest limits of this suite

- **No bearer "approval token" exists on `/invoke`.** Authorization is the loaded card
  policy plus the session; the nearest real controls are the `acting_hash` binding, the
  session binding, and the hold-queue decision, and those are what the token cases
  drive.
- **WebAuthn assertion replay** is refused by the authenticator's signature counter,
  which needs a real authenticator: covered by the TypeScript browser suite, not here.
- **Downstream behaviour is out of scope.** The spy answers and hangs up; whether the
  bus then does something dangerous is not observable from this process.
- **Network-level authorization is out of scope.** That `/invoke` is loopback-only and
  reachable by one binary is the host's network policy, which no in-process test can
  exercise.
- **Argument schemas are not enforced here.** The MCP server validates required keys;
  this layer decides existence and grant.

## The receipt

```json
{
  "schema": "helix.tool-permission/1",
  "receipt_id": "…",
  "tool": "email.bulk_send",
  "code": "TOOL_NOT_GRANTED",
  "reason": "tool 'email.bulk_send' is declared but not granted to card 'dna_c1640d90'",
  "policy": "loaded",
  "card_id": "dna_c1640d90",
  "at": "…"
}
```

A receipt is a refusal someone can show a customer. A refusal that cannot be shown is a
rumour, which is the same reason the gate mints one per verdict.

## What this deliberately does not do

- **It does not escalate.** `consequential` is recorded on each declaration and shown
  in the inventory, but escalation stays with the gates and the hold queue. A
  permission check that starts deciding risk becomes a second policy engine, and two
  policy engines disagree.
- **It does not check arguments.** Schema conformance is the MCP server's job; this
  layer decides existence and grant only.
