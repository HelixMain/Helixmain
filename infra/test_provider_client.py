"""The retry call path: selection first, then retry by code, never by message.

The point of these tests is not that a loop exists. It is that a call site cannot
get the policy wrong: a 429 is retried, a 401 is sent exactly once, a timeout is
retried and then reported as PORT_TIMEOUT, and a skip stays a skip instead of
becoming a pass.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import provider_client as client  # noqa: E402
import provider_health as health  # noqa: E402
import provider_registry as registry  # noqa: E402


def write(path: Path, doc: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc))
    return path


class CallPathTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.companies = self.root / "companies"
        self.account = self.root / "account.json"
        os.environ["HELIX_COMPANIES"] = str(self.companies)
        os.environ["HELIX_PROVIDER_REGISTRY"] = str(self.account)
        os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
        os.environ["TEST_LLM_KEY"] = "sk-test-secret-value"
        self.tenant_doc = {
            "schema": "helix.provider-registry/1",
            "providers": {
                "llm": {
                    "adapter": "openai-compat",
                    "base_url": "https://llm.example.test/v1",
                    "model": "primary-model",
                    "credential_ref": "env:TEST_LLM_KEY",
                    "timeout_sec": 1.5,
                    "fallback": ["backup-model"],
                }
            },
        }
        write(self.companies / "acme" / "providers.json", self.tenant_doc)

    def tearDown(self):
        self.tmp.cleanup()
        for key in ("HELIX_COMPANIES", "HELIX_PROVIDER_REGISTRY", "HELIX_PROVIDER_REGISTRY_DEFAULTS",
                    "TEST_LLM_KEY"):
            os.environ.pop(key, None)

    def run_call(self, script, **kwargs):
        """`script` is a list of payloads or exceptions, one per attempt."""
        calls = []

        def transport(slot, credential, timeout):
            index = len(calls)
            calls.append({"slot": slot["model"], "credential": credential, "timeout": timeout})
            step = script[min(index, len(script) - 1)]
            if isinstance(step, BaseException):
                raise step
            return step

        result = client.run(
            "llm",
            transport,
            tenant="acme",
            sleep=lambda _s: None,
            **kwargs,
        )
        return result, calls

    # --- the happy path uses selection and the slot's own timeout ------------

    def test_a_call_uses_the_selected_model_and_the_slot_timeout(self):
        out, calls = self.run_call([{"status": 200, "detail": "hello"}])
        self.assertTrue(out.ok)
        self.assertEqual(out.model, "primary-model")
        self.assertEqual(out.attempts, 1)
        self.assertEqual(calls[0]["timeout"], 1.5, "the slot's timeout_sec is the per-attempt budget")
        self.assertEqual(calls[0]["credential"], "sk-test-secret-value")

    def test_a_disabled_primary_is_never_called(self):
        self.tenant_doc["providers"]["llm"]["enabled"] = False
        write(self.companies / "acme" / "providers.json", self.tenant_doc)
        out, calls = self.run_call([{"status": 200}])
        self.assertEqual(out.model, "backup-model")
        self.assertEqual([c["slot"] for c in calls], ["backup-model"])

    def test_all_candidates_disabled_is_a_refusal_before_any_attempt(self):
        self.tenant_doc["providers"]["llm"]["enabled"] = False
        self.tenant_doc["providers"]["llm"]["fallback"] = [{"model": "backup-model", "enabled": False}]
        write(self.companies / "acme" / "providers.json", self.tenant_doc)
        calls = []

        def transport(slot, credential, timeout):  # pragma: no cover - must not run
            calls.append(slot)
            return {"status": 200}

        with self.assertRaises(client.ProviderCallError) as ctx:
            client.run("llm", transport, tenant="acme")
        self.assertEqual(ctx.exception.code, "PORT_PROVIDER_ERROR")
        self.assertEqual(ctx.exception.attempts, 0)
        self.assertEqual(calls, [], "a refusal must not reach the network")

    # --- retry by code -------------------------------------------------------

    def test_rate_limit_is_retried_then_succeeds(self):
        out, calls = self.run_call([{"status": 429, "detail": "slow down"}, {"status": 200}])
        self.assertTrue(out.ok)
        self.assertEqual(out.attempts, 2)
        self.assertEqual(len(calls), 2)

    def test_a_server_error_is_retried(self):
        out, calls = self.run_call([{"status": 503}, {"status": 500}, {"status": 200}])
        self.assertTrue(out.ok)
        self.assertEqual(out.attempts, 3)

    def test_auth_failure_is_sent_exactly_once(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 401, "detail": "bad key"}])
        self.assertEqual(ctx.exception.code, "PORT_AUTH_FAILED")
        self.assertEqual(ctx.exception.attempts, 1)
        self.assertFalse(ctx.exception.retryable)

    def test_invalid_input_is_not_retried(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 422, "detail": "bad body"}])
        self.assertEqual(ctx.exception.code, "PORT_INVALID_INPUT")
        self.assertEqual(ctx.exception.attempts, 1)

    def test_unsupported_capability_is_not_retried(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 404}])
        self.assertEqual(ctx.exception.code, "PORT_UNSUPPORTED_CAPABILITY")
        self.assertEqual(ctx.exception.attempts, 1)

    def test_exhausted_retries_report_the_last_code_and_the_attempt_count(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 429}], attempts=3)
        self.assertEqual(ctx.exception.code, "PORT_RATE_LIMITED")
        self.assertEqual(ctx.exception.attempts, 3)
        self.assertTrue(ctx.exception.retryable)

    def test_a_timeout_is_retried_and_then_reported_as_a_timeout(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([TimeoutError("timed out")], attempts=2)
        self.assertEqual(ctx.exception.code, "PORT_TIMEOUT")
        self.assertEqual(ctx.exception.attempts, 2)

    def test_a_transport_that_echoes_the_credential_is_scrubbed(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 401, "detail": "rejected Bearer sk-test-secret-value"}])
        self.assertNotIn("sk-test-secret-value", str(ctx.exception))
        self.assertIn("[redacted]", str(ctx.exception))

    def test_backoff_is_short_and_capped(self):
        self.assertEqual(client.backoff_sec(1), 0.25)
        self.assertEqual(client.backoff_sec(2), 0.5)
        self.assertEqual(client.backoff_sec(9), client.MAX_BACKOFF_SEC)

    def test_a_slot_with_no_resolving_credential_is_not_contacted(self):
        os.environ.pop("TEST_LLM_KEY", None)
        calls = []

        def transport(slot, credential, timeout):  # pragma: no cover - must not run
            calls.append(1)
            return {"status": 200}

        with self.assertRaises(client.ProviderCallError) as ctx:
            client.run("llm", transport, tenant="acme", sleep=lambda _s: None)
        self.assertEqual(ctx.exception.code, "PORT_AUTH_FAILED")
        self.assertEqual(ctx.exception.attempts, 0)
        self.assertEqual(calls, [])

    def test_a_skip_from_the_transport_stays_a_skip(self):
        out, calls = self.run_call([{"status": "skip", "reason": "no endpoint"}])
        self.assertFalse(out.ok)
        self.assertEqual(out.status, "skip")
        self.assertEqual(out.code, None)
        self.assertEqual(len(calls), 1)

    def test_the_error_dictionary_is_json_safe(self):
        with self.assertRaises(client.ProviderCallError) as ctx:
            self.run_call([{"status": 401}])
        payload = json.loads(json.dumps(ctx.exception.as_dict()))
        self.assertEqual(payload["code"], "PORT_AUTH_FAILED")
        self.assertEqual(payload["role"], "llm")


class ProbeUsesTheSharedPathTests(unittest.TestCase):
    """A probe and a real call must not disagree about what 429 means."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.companies = self.root / "companies"
        os.environ["HELIX_COMPANIES"] = str(self.companies)
        os.environ["HELIX_PROVIDER_REGISTRY"] = str(self.root / "absent.json")
        os.environ["PROBE_KEY"] = "sk-probe-secret"
        write(self.companies / "acme" / "providers.json", {
            "schema": "helix.provider-registry/1",
            "providers": {
                "llm": {
                    "adapter": "anthropic",
                    "base_url": "https://anthropic.example.test",
                    "model": "claude-x",
                    "credential_ref": "env:PROBE_KEY",
                    "health": {"path": "/v1/healthz", "method": "GET",
                               "expect_status": [200], "auth": "bearer"},
                }
            },
        })

    def tearDown(self):
        self.tmp.cleanup()
        for key in ("HELIX_COMPANIES", "HELIX_PROVIDER_REGISTRY", "PROBE_KEY"):
            os.environ.pop(key, None)

    def test_the_probe_uses_the_declared_health_path_not_a_guess(self):
        seen = {}

        def transport(slot, credential, timeout):
            seen["health"] = slot.get("health")
            return {"status": 200, "detail": "ok"}

        out = health.probe("llm", tenant="acme", transport=transport, sleep=lambda _s: None)
        self.assertEqual(out["status"], "ok")
        self.assertEqual(seen["health"]["path"], "/v1/healthz")

    def test_the_probe_retries_a_rate_limit_by_code(self):
        script = [{"status": 429}, {"status": 200}]

        def transport(slot, credential, timeout):
            return script.pop(0)

        out = health.probe("llm", tenant="acme", transport=transport, sleep=lambda _s: None)
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["attempts"], 2)

    def test_the_probe_reports_an_auth_failure_after_one_attempt(self):
        calls = []

        def transport(slot, credential, timeout):
            calls.append(1)
            return {"status": 403, "detail": "nope"}

        out = health.probe("llm", tenant="acme", transport=transport, sleep=lambda _s: None)
        self.assertEqual(out["status"], "fail")
        self.assertEqual(out["code"], "PORT_AUTH_FAILED")
        self.assertEqual(out["attempts"], 1)
        self.assertEqual(len(calls), 1)

    def test_the_probe_never_prints_the_credential(self):
        def transport(slot, credential, timeout):
            return {"status": 401, "detail": f"Authorization: Bearer {credential}"}

        out = health.probe("llm", tenant="acme", transport=transport, sleep=lambda _s: None)
        self.assertNotIn("sk-probe-secret", json.dumps(out))

    def test_an_expect_status_beyond_2xx_is_honoured_by_the_http_transport(self):
        # 304 Not Modified is a healthy answer for some gateways; the transport
        # coerces an expected status to "reachable" and keeps the raw status in detail.
        self.tenant_doc = None
        write(self.companies / "acme" / "providers.json", {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "openai-compat", "base_url": "https://x.test",
                                  "model": "m", "credential_ref": "env:PROBE_KEY",
                                  "health": {"path": "/h", "expect_status": [304]}}},
        })

        class FakeResponse:
            status = 304

            def read(self, _n):  # pragma: no cover - value unused
                return b""

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

        original = health.urllib.request.urlopen
        health.urllib.request.urlopen = lambda req, timeout: FakeResponse()
        try:
            slot = registry.select("llm", tenant="acme")
            payload = health._default_transport(slot, "sk-probe-secret", 1.0)
        finally:
            health.urllib.request.urlopen = original
        self.assertEqual(payload["status"], 200)
        self.assertEqual(payload["http_status"], 304)


if __name__ == "__main__":
    unittest.main()
