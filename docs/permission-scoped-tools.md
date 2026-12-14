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
