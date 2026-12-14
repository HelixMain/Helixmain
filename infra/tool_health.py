"""Tool health: one honest verdict per declared MCP tool.

Same shape as `provider_health`, on purpose: `ok` means "nothing failed", `complete`
means "everything was actually checked", and a SKIP is neither. A report full of
SKIPs is not evidence that tools work.

Three states, and the rule for each:

  ok    the server answered `tools/list` AND served this declared tool with a usable
        input schema. Only then is anything known.
  fail  the server answered, but the tool is missing, has no schema, or the server
        serves a tool the published inventory does not declare. All three are drift,
        and drift is a failure rather than a footnote.
  skip  the server could not be contacted (missing node, crash, timeout). Nothing was
        checked, so nothing is claimed. A probe that reports `ok` here would be a green
        light over an unprobed server, which is worse than no probe.

The declaration is `docs/mcp-tool-inventory.md`, the page the drift test keeps equal to
the servers. That makes this probe a check of DEPLOYMENT rather than of the repo: the
page is the contract, the running server is what an agent actually meets.

Nothing here resolves a secret or calls a provider: probing a tool list needs no
credential, so no credential is read.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

REPO_ROOT = Path(__file__).resolve().parents[1]
INVENTORY = REPO_ROOT / "docs" / "mcp-tool-inventory.md"

# server label in the inventory page → the file that serves it
COMMANDS: dict[str, list[str]] = {
    "helix-mcp": ["node", str(REPO_ROOT / "dna-foundry" / "mcp" / "helix-mcp.js")],
    "spark-gate-mcp": ["node", str(REPO_ROOT / "dna-foundry" / "mcp" / "spark-gate-mcp.js")],
}

DEFAULT_TIMEOUT = 10.0


class ToolHealthError(RuntimeError):
    """A declaration or a launch command is unusable. Never a verdict about a tool."""


# ── the declaration ─────────────────────────────────────────────────────────


def parse_inventory(path: Path = INVENTORY) -> dict[str, list[str]]:
    """Read the declared tools per server from the generated page.

    Parsing the published page is deliberate: it is the artefact a reviewer reads, so a
    probe that passes must be a probe of the thing that was published. The drift test
    guarantees the page equals the servers in this repo.
    """
    try:
        lines = Path(path).read_text().splitlines()
    except OSError as exc:
        raise ToolHealthError(f"cannot read the inventory at {path}: {exc}") from exc

    declared: dict[str, list[str]] = {}
    current: str | None = None
    for line in lines:
        if line.startswith("## "):
            current = None
            for label in COMMANDS:
                if line.startswith(f"## `{label}`"):
                    current = label
                    declared[label] = []
                    break
            continue
        if current and line.startswith("| `"):
            name = line.split("`")[1]
            declared[current].append(name)
    if not declared:
        raise ToolHealthError(
            f"{path} declares no MCP tools; regenerate it with "
            "node infra/gen_mcp_tool_inventory.mjs --write"
        )
    return declared


# ── the probe ───────────────────────────────────────────────────────────────


def _default_transport(command: list[str], timeout: float) -> list[dict[str, Any]]:
    """Start a server, ask `tools/list`, stop it.

    The API URL points at a discard port: a startup bug must not reach a real API.
    """
    if not command or shutil.which(command[0]) is None:
        raise ToolHealthError(f"{command[0] if command else 'server'} is not installed here")

    proc = subprocess.Popen(  # noqa: S603 - fixed argv, no shell, paths from this file
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "HELIX_API_URL": "http://127.0.0.1:9", "SPARK_CARD": ""},
    )
    assert proc.stdin and proc.stdout

    def send(msg: dict[str, Any]) -> None:
        proc.stdin.write(json.dumps(msg) + "\n")
        proc.stdin.flush()

    send(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "tool_health", "version": "1"},
            },
        }
    )
    send({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}})
    send({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})

    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            line = proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("id") == 2:
                if "error" in msg:
                    raise ToolHealthError(f"tools/list failed: {msg['error'].get('message')}")
                return list((msg.get("result") or {}).get("tools") or [])
        raise ToolHealthError(f"no tools/list answer within {timeout:g}s")
    finally:
        try:
            proc.stdin.close()
        except OSError:
            pass
        proc.kill()
        proc.wait(timeout=5)


def _served_schema_ok(tool: dict[str, Any]) -> bool:
    """A tool needs an object inputSchema. An EMPTY properties map is fine — a tool
    that takes no arguments still has a schema; a tool with no schema does not."""
    schema = tool.get("inputSchema")
    return isinstance(schema, dict) and schema.get("type") == "object"


def probe_server(
    label: str,
    declared: list[str],
    *,
    transport: Callable[[list[str], float], list[dict[str, Any]]] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
) -> list[dict[str, Any]]:
    """One verdict per declared tool for one server."""
    started = time.monotonic()
    send = transport or _default_transport
    base = {"server": label, "latency_ms": 0}
    try:
        tools = send(COMMANDS.get(label) or [], timeout)
    except Exception as exc:  # any transport failure means nothing was checked
        reason = str(exc) if isinstance(exc, ToolHealthError) else f"{type(exc).__name__}: {exc}"
        results = [
            {
                **base,
                "tool": name,
                "status": "skip",
                "code": "TOOL_UNREACHABLE",
                "detail": f"{label}: {reason} — nothing was checked",
                "latency_ms": int((time.monotonic() - started) * 1000),
            }
            for name in declared
        ]
        return results or [
            {
                **base,
                "tool": f"{label} (no declared tools)",
                "status": "skip",
                "code": "TOOL_UNREACHABLE",
                "detail": f"{label}: {reason} — nothing was checked",
                "latency_ms": int((time.monotonic() - started) * 1000),
            }
        ]

    by_name = {t.get("name"): t for t in tools if isinstance(t, dict)}
    results: list[dict[str, Any]] = []
    latency = int((time.monotonic() - started) * 1000)
    for name in declared:
        if name not in by_name:
            results.append(
                {
                    **base,
                    "tool": name,
                    "status": "fail",
                    "code": "TOOL_MISSING",
                    "detail": f"{label} answered tools/list but does not serve '{name}'",
                    "latency_ms": latency,
                }
            )
        elif not _served_schema_ok(by_name[name]):
            results.append(
                {
                    **base,
                    "tool": name,
                    "status": "fail",
                    "code": "TOOL_NO_SCHEMA",
                    "detail": f"{label} serves '{name}' with no usable inputSchema",
                    "latency_ms": latency,
                }
            )
        else:
            results.append(
                {
                    **base,
                    "tool": name,
                    "status": "ok",
                    "code": None,
                    "detail": f"{label} serves '{name}' with an inputSchema",
                    "latency_ms": latency,
                }
            )
    for name in sorted(set(by_name) - set(declared)):
        results.append(
            {
                **base,
                "tool": name,
                "status": "fail",
                "code": "TOOL_UNDECLARED",
                "detail": (
                    f"{label} serves '{name}', which docs/mcp-tool-inventory.md does not "
                    "declare — regenerate the page or redeploy the documented server"
                ),
                "latency_ms": latency,
            }
        )
    return results


def probe_all(
    *,
    transport: Callable[[list[str], float], list[dict[str, Any]]] | None = None,
    timeout: float = DEFAULT_TIMEOUT,
    inventory_path: Path = INVENTORY,
) -> list[dict[str, Any]]:
    declared = parse_inventory(inventory_path)
    results: list[dict[str, Any]] = []
    for label in declared:
        results.extend(
            probe_server(label, declared[label], transport=transport, timeout=timeout)
        )
    return results


def summarize(results: list[dict[str, Any]], schema: str = "helix.tool-health/1") -> dict[str, Any]:
    counts = {"ok": 0, "fail": 0, "skip": 0}
    for item in results:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
    return {
        "schema": schema,
        # Same two questions as provider health, kept separate on purpose.
        "ok": counts["fail"] == 0,
        "complete": counts["skip"] == 0 and counts["ok"] > 0,
        "counts": counts,
        "results": results,
    }


# ── one command for models + tools ──────────────────────────────────────────


def stack_report(
    *,
    with_providers: bool,
    tool_transport: Callable[[list[str], float], list[dict[str, Any]]] | None = None,
    provider_transport: Callable[..., dict[str, Any]] | None = None,
    tenant: str | None = None,
) -> dict[str, Any]:
    """The combined report. Each half keeps its own ok/complete; the pair is AND.

    A combined "ok" must not hide a skip in either half, which is why `complete` is the
    AND and not the OR: a report is complete only when both sides were actually checked.
    """
    tools = summarize(probe_all(transport=tool_transport))
    report: dict[str, Any] = {"schema": "helix.stack-health/1", "tools": tools}
    if with_providers:
        try:
            from . import provider_health as providers  # type: ignore
        except ImportError:  # direct script use
            import provider_health as providers  # type: ignore
        try:
            providers_report = providers.summarize(
                providers.probe_all(tenant=tenant, transport=provider_transport)
            )
        except Exception as exc:  # registry missing/unreadable: a fail, never a pass
            providers_report = {
                "schema": "helix.provider-health/1",
                "ok": False,
                "complete": False,
                "counts": {"ok": 0, "fail": 1, "skip": 0},
                "results": [
                    {
                        "role": "(registry)",
                        "status": "fail",
                        "code": "PORT_PROVIDER_ERROR",
                        "detail": f"could not check providers: {type(exc).__name__}: {exc}",
                    }
                ],
            }
        report["providers"] = providers_report
        report["ok"] = bool(tools["ok"] and providers_report["ok"])
        report["complete"] = bool(tools["complete"] and providers_report["complete"])
        # A combined report needs combined counts, or the summary line describes half
        # the stack while reading like all of it.
        report["counts"] = {
            key: tools["counts"].get(key, 0) + providers_report["counts"].get(key, 0)
            for key in ("ok", "fail", "skip")
        }
    else:
        report["ok"] = tools["ok"]
        report["complete"] = tools["complete"]
        report["counts"] = tools["counts"]
    return report


def main(argv: list[str]) -> int:
    fmt = "json"
    with_providers = False
    tenant = None
    i = 0
    while i < len(argv):
        arg = argv[i]
        nxt = argv[i + 1] if i + 1 < len(argv) else ""
        if arg == "--format":
            fmt = nxt
            i += 2
        elif arg == "--with-providers":
            with_providers = True
            i += 1
        elif arg == "--tenant":
            tenant = nxt or None
            i += 2
        elif arg in ("-h", "--help"):
            print(__doc__)
            return 0
        else:
            print(json.dumps({"ok": False, "error": f"unknown argument {arg}"}))
            return 2

    try:
        report = stack_report(with_providers=with_providers, tenant=tenant)
    except ToolHealthError as exc:
        print(json.dumps({"schema": "helix.tool-health/1", "ok": False, "error": str(exc)}))
        return 1

    if fmt == "text":
        for item in report["tools"]["results"]:
            print(
                f"{item['server']:<14} {item['tool']:<22} {item['status']:<5} "
                f"{item['code'] or '-':<20} {item['detail']}"
            )
        if with_providers:
            for item in report["providers"]["results"]:
                print(
                    f"{'provider':<14} {item.get('role', '-'):<22} {item['status']:<5} "
                    f"{item.get('code') or '-':<20} {item.get('detail', '')}"
                )
            t, p = report["tools"], report["providers"]
            print(
                f"tools: ok={t['ok']} complete={t['complete']} counts={t['counts']}  "
                f"providers: ok={p['ok']} complete={p['complete']} counts={p['counts']}"
            )
        print(
            f"ok={report['ok']} complete={report['complete']} counts={report['counts']}"
        )
    else:
        print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main(sys.argv[1:]))
