"""Tool health probes: the tri-state must not flatter a tool into existence.

The rules being pinned here are the ones a dashboard depends on:

  - a tool that answered with a schema is `ok`;
  - a server that could not be contacted makes every declared tool `skip`, with the
    reason named, and the report is NOT complete;
  - a declared tool the server does not serve, a tool with no schema, and a tool served
    but not declared are all `fail` — each names the tool;
  - `ok` (nothing failed) and `complete` (everything was checked) stay separate, the
    same two questions provider health asks, so one command can answer both.
"""
from __future__ import annotations

import json
import shutil
import unittest
from pathlib import Path

import tool_health


def tool(name: str, schema: dict | None = None) -> dict:
    return {
        "name": name,
        "description": f"{name} does a thing.",
        "inputSchema": schema if schema is not None else {"type": "object", "properties": {"q": {"type": "string"}}},
    }


class InventoryParsingTests(unittest.TestCase):
    def test_the_page_in_this_repo_parses_into_the_two_servers(self):
        declared = tool_health.parse_inventory()
        self.assertEqual(sorted(declared), ["helix-mcp", "spark-gate-mcp"])
        self.assertIn("directory_search", declared["helix-mcp"])
        self.assertEqual(declared["spark-gate-mcp"], ["invoke"])
        self.assertGreater(len(declared["helix-mcp"]), 0)

    def test_a_page_without_tables_is_refused_rather_than_read_as_empty(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "inventory.md"
            p.write_text("# nothing here\n")
            with self.assertRaises(tool_health.ToolHealthError):
                tool_health.parse_inventory(p)


class ProbeTests(unittest.TestCase):
    def declared(self, *names: str) -> list[str]:
        return list(names)

    def test_a_served_tool_with_a_schema_is_ok(self):
        results = tool_health.probe_server(
            "helix-mcp", ["a", "b"], transport=lambda cmd, t: [tool("a"), tool("b")]
        )
        self.assertEqual([r["status"] for r in results], ["ok", "ok"])
        report = tool_health.summarize(results)
        self.assertTrue(report["ok"])
        self.assertTrue(report["complete"])
        self.assertEqual(report["counts"], {"ok": 2, "fail": 0, "skip": 0})

    def test_an_unreachable_server_is_a_skip_for_every_tool_and_never_a_pass(self):
        def boom(cmd, t):
            raise TimeoutError("no answer in 10s")

        results = tool_health.probe_server("helix-mcp", ["a", "b"], transport=boom)
        self.assertEqual([r["status"] for r in results], ["skip", "skip"])
        self.assertEqual({r["code"] for r in results}, {"TOOL_UNREACHABLE"})
        self.assertIn("TimeoutError", results[0]["detail"])
        self.assertIn("nothing was checked", results[0]["detail"])
        report = tool_health.summarize(results)
        self.assertTrue(report["ok"], "a skip is not a failure")
        self.assertFalse(report["complete"], "a report full of skips is not evidence")

    def test_a_declared_tool_the_server_does_not_serve_fails_and_names_it(self):
        results = tool_health.probe_server(
            "helix-mcp", ["a", "ghost"], transport=lambda cmd, t: [tool("a")]
        )
        ghost = [r for r in results if r["tool"] == "ghost"][0]
        self.assertEqual(ghost["status"], "fail")
        self.assertEqual(ghost["code"], "TOOL_MISSING")
        self.assertIn("ghost", ghost["detail"])
        report = tool_health.summarize(results)
        self.assertFalse(report["ok"])
        # It WAS checked, and it failed: "complete" means every tool was looked at,
        # not that every tool is healthy. Collapsing those is the same bug as a skip
        # counted as a pass.
        self.assertTrue(report["complete"])

    def test_a_served_tool_with_no_schema_fails(self):
        results = tool_health.probe_server(
            "helix-mcp", ["a"], transport=lambda cmd, t: [{"name": "a", "description": "x"}]
        )
        self.assertEqual(results[0]["status"], "fail")
        self.assertEqual(results[0]["code"], "TOOL_NO_SCHEMA")
        self.assertIn("inputSchema", results[0]["detail"])

    def test_a_tool_served_but_not_declared_fails(self):
        results = tool_health.probe_server(
            "helix-mcp", ["a"], transport=lambda cmd, t: [tool("a"), tool("surprise")]
        )
        surprise = [r for r in results if r["tool"] == "surprise"][0]
        self.assertEqual(surprise["status"], "fail")
        self.assertEqual(surprise["code"], "TOOL_UNDECLARED")
        self.assertIn("regenerate", surprise["detail"])
        self.assertFalse(tool_health.summarize(results)["ok"])

    def test_a_tool_with_an_empty_properties_schema_is_still_ok(self):
        # "takes no arguments" is not "has no schema".
        results = tool_health.probe_server(
            "spark-gate-mcp", ["invoke"], transport=lambda cmd, t: [
                {"name": "invoke", "inputSchema": {"type": "object", "properties": {}}}
            ]
        )
        self.assertEqual(results[0]["status"], "ok")


def serving_everything(declared=None):
    declared = declared or tool_health.parse_inventory()

    def transport(cmd, timeout):
        label = "spark-gate-mcp" if "spark" in " ".join(cmd) else "helix-mcp"
        return [tool(name) for name in declared[label]]

    return transport


class StackReportTests(unittest.TestCase):
    def test_the_combined_command_reports_models_and_tools_in_one_shape(self):
        providers = [
            {"role": "llm", "status": "ok", "code": None, "detail": "200"},
            {"role": "speech_stt", "status": "skip", "code": None, "detail": "not served"},
        ]
        report = tool_health.stack_report(
            with_providers=True,
            tool_transport=serving_everything(),
            provider_transport=lambda *a, **k: {"status": "ok", "payload": {"detail": "200"}},
        )
        self.assertEqual(report["schema"], "helix.stack-health/1")
        self.assertTrue(report["ok"])
        self.assertIn("tools", report)
        self.assertIn("providers", report)
        self.assertEqual(report["tools"]["counts"]["ok"], 16)
        self.assertTrue(report["providers"]["ok"])
        self.assertTrue(report["tools"]["complete"])
        # The default registry's local adapters (e.g. a local image model) have no
        # endpoint to probe, so the provider half is honestly incomplete. The combined
        # report must say so instead of averaging it away: complete is an AND.
        self.assertFalse(report["providers"]["complete"])
        self.assertFalse(report["complete"], json.dumps(report, indent=2))

    def test_a_failing_tool_half_fails_the_combined_report(self):
        def missing_one(cmd, timeout):
            return serving_everything()(cmd, timeout)[1:]  # drop a declared tool

        report = tool_health.stack_report(
            with_providers=False,
            tool_transport=missing_one,
        )
        self.assertFalse(report["ok"], "declared tools are missing, so the stack is not ok")
        self.assertIn("TOOL_MISSING", {r["code"] for r in report["tools"]["results"]})

    def test_tools_alone_can_be_ok_and_complete_without_a_provider_credential(self):
        # Providers are opt-in; without them the report is a tools report, not a
        # stack report pretending the models were checked.
        report = tool_health.stack_report(
            with_providers=False,
            tool_transport=serving_everything(),
        )
        self.assertTrue(report["ok"])
        self.assertTrue(report["complete"])
        self.assertNotIn("providers", report)


@unittest.skipIf(shutil.which("node") is None, "node is not installed here")
class RealServerTests(unittest.TestCase):
    """The real transport, against the real servers: 16 tools, all ok."""

    def test_the_servers_answer_and_every_declared_tool_is_ok(self):
        results = tool_health.probe_all()
        report = tool_health.summarize(results)
        bad = [r for r in results if r["status"] != "ok"]
        self.assertEqual(bad, [], f"unhealthy tools: {bad}")
        self.assertTrue(report["ok"])
        self.assertTrue(report["complete"])
        self.assertEqual(report["counts"]["ok"], 16)


if __name__ == "__main__":
    unittest.main()
