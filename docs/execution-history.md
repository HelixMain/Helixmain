# Execution history: what happened to every tool call

> Takeaway: every granted, refused, held and failed call is recorded once, in order,
> with a named reason; retries belong to the caller, never to OMO silently re-running
> a consequential tool.

## Why two ledgers

A tool call crosses two judges. The gatekeeper (`POST /invoke`) decides permission and
the seven gates; the MCP servers (`helix-mcp`, `spark-gate-mcp`) are where a caller
actually reaches a tool. Each side keeps its own ledger so neither has to trust the
other's answer about what it did:

| surface | store | read it | writer |
| --- | --- | --- | --- |
| SparkGatekeeper `/invoke` | SQLite (`SPARK_HISTORY_DB`, default `./spark_history.db`) | `GET /execution-history?limit=&before=&tool=&outcome=` | the gate process only; no write route exists |
| MCP servers | JSONL (`HELIX_EXECUTION_HISTORY`, default `dna-foundry/mcp/data/execution-history.jsonl`) | the read-only `history_list` tool, or `node execution-history.js list\|verify` | the MCP process, after the reply is built |

`GET /execution-history` is GET-only. A caller cannot write, edit or delete a row
through HTTP: the only writer is the code that made the decision, in the same process.

## What a row carries

Identifiers and a reason, never content:

- **who/what**: tool, `action_id`, acting hash (`acting_hash` / tenant), session id,
  org id where present.
- **verdict**: outcome (`allowed` / `refused` / `held` / `failed`), a stable
  `reason_code`, and one human sentence built from that code.
- **proof references**: `receipt_ref` (gate or permission receipt), `hold_ref` for a
  held call, and one `dispatch_id` per `/invoke` request.
- **order**: a monotonic `seq` assigned by the store, newest-first paging with an
  exclusive `before_seq` cursor that cannot repeat or skip a row.

Argument values and Card bodies are never stored. The MCP ledger keeps only the
sorted argument **key names** and a SHA-256 of the canonical arguments, which is
enough to tell two calls apart without putting an email, a note or a card field on
disk. A test asserts fixture business name, phone and payload copy do not appear in a
serialized history page.

## Outcomes mean the same thing in both ledgers

| outcome | meaning |
| --- | --- |
| `allowed` | the call ran and produced a usable result |
| `refused` | stopped before any work: undeclared/not-granted tool, missing argument, gate denial, hold denied |
| `held` | the gates escalated it; a person must decide before anything runs |
| `failed` | attempted, and did not produce a usable result. The `reason_code` says which failure (below) |

Failure is named, never collapsed into a generic error:

| `reason_code` | meaning |
| --- | --- |
| `downstream_unreachable` | the tool bus / platform API could not be contacted, or the connection failed while reading |
| `downstream_timeout` | connect, write or read exceeded the forward deadline (default 3s, `forward_timeout`) |
| `downstream_write_failed` | the connection failed while writing the forward |
| `downstream_malformed_result` | the answer had no HTTP status line, or a 2xx body was not usable JSON data |
| `downstream_error_status` | the tool bus answered a non-2xx status (status recorded separately) |
| `downstream_error` | the platform API returned an error (MCP side) |
| `invalid_arguments` | refused before downstream work: an argument was missing or invalid |
| `handler_failed` | the local handler threw, or reported failure without an HTTP status |
| `gatekeeper_unreachable` / `gatekeeper_unavailable` / `gatekeeper_error` | `spark-gate-mcp` never got a verdict (transport, 503 no-policy, or an error answer) |
| `hold_queue_error` | the gates said escalate but the hold could not be stored; reported as a failure, never as a fake hold |

## Retries: caller-owned, by decision

OMO does not retry. One `/invoke` request gets one `dispatch_id`, one forward attempt
(`attempt: 1` in every row), and one ledger row per decision. A caller that wants a
second attempt sends a second request and gets a second dispatch id, which is how
the ledger distinguishes a replay from a retry that actually happened.

This is deliberate, not a missing feature. A timeout cannot tell "never ran" from
"ran and the answer was lost", so a silent second execution of a consequential tool
(send, charge, delete) can do the work twice. Spending a second approval or hold
decision on replay is the same problem in the approval surface: a decided hold
records exactly one approval/denial row, and a replayed decision adds nothing
(proven in `spark-gatekeeper/tests/execution_history.rs`).

If a future bounded retry is ever added, it must be explicit in the row (attempt
number, same dispatch id) and must never apply to a consequential tool without a
fresh decision. Until then: **no silent re-execution, anywhere.**

## Tamper evidence, honestly stated

- **MCP JSONL** is hash-chained: each entry's hash covers its body plus the previous
  entry's hash, and `history_list` verifies the chain on read (`chain_ok=false`
  names the broken seq). Editing or removing a line is detected.
- **Gatekeeper SQLite** relies on triggers that refuse `UPDATE` and `DELETE`
  (`execution history is append-only`) plus the absence of a write route.
- **Limit:** an attacker with write access to the underlying file can rewrite a
  whole chain (MCP) or drop the triggers (SQLite). Detection covers partial
  tampering and careless edits, which is what an operator actually hits; stopping
  a file-owning attacker needs signatures, which neither ledger has today. The
  gatekeeper ledger is the authoritative record for `/invoke`; where `spark-gate-mcp`
  got an answered verdict it records nothing, so one call never appears as two.
- **Limit:** a ledger write failure is reported on stderr and does not change the
  verdict already returned. The answer must not depend on disk health, but a lost
  row is a lost row; the stderr line is the signal.

## Proof

- `spark-gatekeeper/tests/execution_history.rs` (14 tests, real router): refused,
  denied, held, approved and failed calls each recorded once with their receipt or
  hold id; unreachable/slow/malformed/error-status bus named distinctly and contacted
  exactly once; replayed hold decisions add no row; raw SQL update/delete refused;
  the history route is read-only; no card content in a page.
- `dna-foundry/mcp/execution-history.test.js`: append order and chain verification,
  edited-line and removed-line detection, arguments hashed never stored, exact
  filters and cursor paging, and the real `helix-mcp` process recording a refused
  call once while `history_list` does not include itself.
- `spark-gatekeeper/src/execution_history.rs` unit tests: monotonic seq, paging
  without repeats, exact (non-prefix) filters, append-only triggers.
