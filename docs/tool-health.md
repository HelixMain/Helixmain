# Tool health and inventory

> Takeaway: the tool list is generated from the servers and checked by a test; health is
> a tri-state where only a contacted server with schema-bearing tools counts as `ok`.

## The published list

`docs/mcp-tool-inventory.md` is **generated**, never hand-written:

```bash
node infra/gen_mcp_tool_inventory.mjs --write    # rewrite the page from tools/list
node infra/gen_mcp_tool_inventory.mjs --check    # exit 1 if the page is stale
```

The generator starts each server over stdio, sends `initialize` + `tools/list`, and
records the answer. `dna-foundry/mcp/toolInventory.test.js` regenerates and compares, so
a server that gains or loses a tool cannot leave the published page quietly wrong.

The page carries one row per tool: purpose, input keys, required keys, and
**read-only vs consequential**. Effect is assigned deny-by-default: a tool is
consequential unless the server marks it read-only (`annotations.readOnlyHint`) or the
generator's `EFFECT` map states a reason. An unclassified new tool therefore publishes
as consequential and fails the test's classification check — the safe answer by
construction, not by review.

## The health command

```bash
python3 infra/tool_health.py                          # tools only, JSON
python3 infra/tool_health.py --format text            # one line per tool
python3 infra/tool_health.py --with-providers         # models AND tools, one report
```

The report keeps the two questions `provider_health` asks, because collapsing them is
how a dashboard shows green over an unprobed stack:

| field | means |
| --- | --- |
| `ok` | nothing failed |
| `complete` | everything was actually checked (no skips, and at least one check) |
| `counts` | `{ok, fail, skip}` |

Per-tool states:

| state | when | code |
| --- | --- | --- |
| `ok` | the server answered `tools/list` and served this declared tool with an `inputSchema` | — |
| `skip` | the server could not be contacted (no node, crash, timeout): **nothing was checked** | `TOOL_UNREACHABLE` |
| `fail` | declared but not served | `TOOL_MISSING` |
| `fail` | served with no usable `inputSchema` | `TOOL_NO_SCHEMA` |
| `fail` | served but not declared on the published page (drift) | `TOOL_UNDECLARED` |

With `--with-providers`, `complete` is an **AND**: a local image model with no endpoint
to probe makes the stack incomplete, which is the honest answer — the local adapter was
not checked either.

## What this does not claim

- **It does not call the tools.** Health means the server advertises the tool with a
  schema, not that the tool's downstream (API, provider, model) works. A `voice_call`
  probe that actually spent credits to prove health would be a metered health check.
- **It does not verify behaviour.** Field names and required keys are compared as part
  of the drift check (the page is generated), but a handler that ignores an argument
  still passes.
