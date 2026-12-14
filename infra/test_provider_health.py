"""Provider runtime hardening: error normalization, retry policy, honest SKIPs,
and fallback selection that respects enabled/capabilities.

Every test uses an injected transport, so the six-code taxonomy is exercised
without a network and without a real credential. That is the point: the taxonomy
is a decision table, and a decision table should be tested as one.
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REG_PATH = ROOT / "infra" / "provider_registry.py"
HEALTH_PATH = ROOT / "infra" / "provider_health.py"

TAXONOMY = {
    "PORT_AUTH_FAILED",
    "PORT_RATE_LIMITED",
    "PORT_TIMEOUT",
    "PORT_UNSUPPORTED_CAPABILITY",
    "PORT_INVALID_INPUT",
    "PORT_PROVIDER_ERROR",
}


def load_modules(companies: str, registry_file: str | None = None):
    """Load provider_registry and provider_health against a throwaway tenant."""
    os.environ["HELIX_COMPANIES"] = companies
    if registry_file is None:
        os.environ["HELIX_PROVIDER_REGISTRY"] = ""
    else:
        os.environ["HELIX_PROVIDER_REGISTRY"] = registry_file
    os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
    os.environ.pop("HELIX_SECRETS_FILE", None)
    os.environ.pop("LLM_API_KEY", None)
    spec = importlib.util.spec_from_file_location("provider_registry_h", REG_PATH)
    reg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reg)
    import sys

    # provider_health imports the registry by module name; register ours first so
    # the two under test are the two this fixture built, not a second copy.
    sys.modules["provider_registry"] = reg
    spec2 = importlib.util.spec_from_file_location("provider_health_h", HEALTH_PATH)
    health = importlib.util.module_from_spec(spec2)
    spec2.loader.exec_module(health)
    health.registry = reg
    return reg, health


def write_tenant(companies: str, slug: str, doc: dict) -> Path:
    d = Path(companies) / slug
    d.mkdir(parents=True, exist_ok=True)
    p = d / "providers.json"
    p.write_text(json.dumps(doc))
    return p


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.companies = os.path.join(self.tmp.name, "companies")
        os.makedirs(self.companies)
        os.environ["TEST_LLM_KEY"] = "test-credential-value"
        self.reg, self.health = load_modules(self.companies)

    def tearDown(self):
        for name in ("HELIX_COMPANIES", "HELIX_PROVIDER_REGISTRY", "TEST_LLM_KEY"):
            os.environ.pop(name, None)
        self.tmp.cleanup()


class TaxonomyTests(Base):
    def test_mirrored_codes_are_the_card_protocol_six(self):
        self.assertEqual(set(self.health.NORMALIZED_ERROR_CODES), TAXONOMY)
        # Kept in sync with card-protocol when that checkout is present.
        cases = ROOT.parent / "card-protocol" / "implementations" / "python" / "provider_ports.py"
        if not cases.is_file():
            self.skipTest("card-protocol checkout not available")
        text = cases.read_text()
        for code in TAXONOMY:
            self.assertIn(f'"{code}"', text)

    def test_http_status_mapping(self):
        f = self.health.code_for_http
        self.assertEqual(f(401), "PORT_AUTH_FAILED")
        self.assertEqual(f(403), "PORT_AUTH_FAILED")
        self.assertEqual(f(429), "PORT_RATE_LIMITED")
        self.assertEqual(f(404), "PORT_UNSUPPORTED_CAPABILITY")
        self.assertEqual(f(422), "PORT_INVALID_INPUT")
        self.assertEqual(f(500), "PORT_PROVIDER_ERROR")
        self.assertEqual(f(503), "PORT_PROVIDER_ERROR")

    def test_only_rate_limit_timeout_and_provider_errors_are_retryable(self):
        self.assertEqual(
            set(self.health.RETRYABLE_CODES),
            {"PORT_RATE_LIMITED", "PORT_TIMEOUT", "PORT_PROVIDER_ERROR"},
        )
        self.assertFalse(self.health.is_retryable("PORT_AUTH_FAILED"))
        self.assertFalse(self.health.is_retryable("PORT_INVALID_INPUT"))
        self.assertFalse(self.health.is_retryable("PORT_UNSUPPORTED_CAPABILITY"))


class ProbeTests(Base):
    def _doc(self, **slot):
        return {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "openai-compat", "base_url": "https://provider.test/v1",
                                  "model": "m1", "credential_ref": "env:TEST_LLM_KEY", **slot}},
        }

    def test_no_credential_is_a_skip_not_a_pass(self):
        doc = self._doc(credential_ref="env:MISSING_KEY")
        write_tenant(self.companies, "acme", doc)
        out = self.health.probe("llm", tenant="acme")
        self.assertEqual(out["status"], "skip")
        self.assertIsNone(out["code"])
        self.assertEqual(out["attempts"], 0, "a skipped probe must not contact anything")
        self.assertIn("no credential", out["detail"])

    def test_local_adapter_is_a_skip(self):
        write_tenant(self.companies, "acme", {
            "schema": "helix.provider-registry/1",
            "providers": {"speech_tts": {"adapter": "local-weights", "model": "Kokoro"}},
        })
        out = self.health.probe("speech_tts", tenant="acme")
        self.assertEqual(out["status"], "skip")
        self.assertIn("local adapter", out["detail"])

    def test_success_reports_ok(self):
        write_tenant(self.companies, "acme", self._doc())
        out = self.health.probe("llm", tenant="acme", transport=lambda *a: {"status": 200, "detail": "{}"})
        self.assertEqual(out["status"], "ok")
        self.assertIsNone(out["code"])
        self.assertEqual(out["attempts"], 1)
        self.assertFalse(out["retryable"])

    def test_timeout_is_normalized_and_retried(self):
        write_tenant(self.companies, "acme", self._doc())
        calls = []

        def transport(slot, cred, timeout):
            calls.append(timeout)
            raise TimeoutError("read timed out")

        out = self.health.probe("llm", tenant="acme", transport=transport, attempts=2, sleep=lambda s: None)
        self.assertEqual(out["status"], "fail")
        self.assertEqual(out["code"], "PORT_TIMEOUT")
        self.assertTrue(out["retryable"])
        self.assertEqual(out["attempts"], 2)
        self.assertEqual(len(calls), 2)

    def test_rate_limit_then_success_stops_retrying(self):
        write_tenant(self.companies, "acme", self._doc())
        seq = [{"status": 429, "detail": "slow down"}, {"status": 200, "detail": "ok"}]
        out = self.health.probe("llm", tenant="acme", transport=lambda *a: seq.pop(0), attempts=3, sleep=lambda s: None)
        self.assertEqual(out["status"], "ok")
        self.assertEqual(out["attempts"], 2)

    def test_auth_failure_is_not_retried(self):
        write_tenant(self.companies, "acme", self._doc())
        seen = []

        def transport(*a):
            seen.append(1)
            return {"status": 401, "detail": "invalid api key"}

        out = self.health.probe("llm", tenant="acme", transport=transport, attempts=3, sleep=lambda s: None)
        self.assertEqual(out["code"], "PORT_AUTH_FAILED")
        self.assertFalse(out["retryable"])
        self.assertEqual(out["attempts"], 1)
        self.assertEqual(len(seen), 1, "a non-retryable code must be sent once")

    def test_invalid_input_is_not_retried(self):
        write_tenant(self.companies, "acme", self._doc())
        out = self.health.probe("llm", tenant="acme", transport=lambda *a: {"status": 400, "detail": "bad"}, attempts=3, sleep=lambda s: None)
        self.assertEqual(out["code"], "PORT_INVALID_INPUT")
        self.assertEqual(out["attempts"], 1)

    def test_unsupported_capability_is_not_retried(self):
        write_tenant(self.companies, "acme", self._doc())
        out = self.health.probe("llm", tenant="acme", transport=lambda *a: {"status": 404, "detail": "no such route"}, attempts=3, sleep=lambda s: None)
        self.assertEqual(out["code"], "PORT_UNSUPPORTED_CAPABILITY")
        self.assertEqual(out["attempts"], 1)

    def test_5xx_is_retried_and_reported_as_provider_error(self):
        write_tenant(self.companies, "acme", self._doc())
        out = self.health.probe("llm", tenant="acme", transport=lambda *a: {"status": 500, "detail": "boom"}, attempts=2, sleep=lambda s: None)
        self.assertEqual(out["code"], "PORT_PROVIDER_ERROR")
        self.assertEqual(out["attempts"], 2)

    def test_detail_never_contains_the_credential_or_a_traceback(self):
        write_tenant(self.companies, "acme", self._doc())
        secret = os.environ["TEST_LLM_KEY"]

        def transport(*a):
            raise RuntimeError(f"Traceback (most recent call last):\\n  boom with {secret}")

        out = self.health.probe("llm", tenant="acme", transport=transport, attempts=1)
        self.assertNotIn(secret, out["detail"])
        self.assertNotIn("Traceback", out["detail"])

    def test_unknown_role_is_a_normalized_failure_not_an_exception(self):
        out = self.health.probe("nope", tenant="acme")
        self.assertEqual(out["status"], "fail")
        self.assertIn(out["code"], TAXONOMY)

    def test_summary_separates_ok_from_complete(self):
        write_tenant(self.companies, "acme", self._doc(credential_ref="env:MISSING_KEY"))
        report = self.health.summarize([self.health.probe("llm", tenant="acme")])
        self.assertTrue(report["ok"], "a skip is not a failure")
        self.assertFalse(report["complete"], "skips must not read as verified")


class SelectionTests(Base):
    def _tenant(self, providers: dict):
        write_tenant(self.companies, "acme", {"schema": "helix.provider-registry/1", "providers": providers})

    def test_disabled_primary_is_never_selected(self):
        self._tenant({"llm": {
            "adapter": "openai-compat", "base_url": "https://a.test", "model": "primary",
            "enabled": False, "credential_ref": "env:TEST_LLM_KEY",
            "fallback": ["backup-model"],
        }})
        chosen = self.reg.select("llm", tenant="acme")
        self.assertEqual(chosen["model"], "backup-model")
        self.assertEqual(chosen["chosen"], "fallback")

    def test_every_candidate_disabled_refuses_by_name(self):
        self._tenant({"llm": {
            "adapter": "openai-compat", "base_url": "https://a.test", "model": "primary",
            "enabled": False, "fallback": [{"model": "backup", "enabled": False}],
        }})
        with self.assertRaises(self.reg.SelectionError) as ctx:
            self.reg.select("llm", tenant="acme")
        self.assertEqual(ctx.exception.code, "PORT_PROVIDER_ERROR")
        self.assertEqual([s["reason"] for s in ctx.exception.skipped], ["disabled", "disabled"])
        self.assertIn("llm", str(ctx.exception))

    def test_capability_miss_falls_back_to_a_candidate_that_has_it(self):
        self._tenant({"llm": {
            "adapter": "openai-compat", "base_url": "https://a.test", "model": "chat-only",
            "capabilities": ["llm.chat"],
            "fallback": [{"model": "vision-model", "capabilities": ["llm.chat", "llm.vision"]}],
        }})
        self.assertEqual(self.reg.select("llm", tenant="acme", capability="llm.chat")["model"], "chat-only")
        vision = self.reg.select("llm", tenant="acme", capability="llm.vision")
        self.assertEqual(vision["model"], "vision-model")

    def test_capability_miss_without_any_candidate_refuses_by_name(self):
        self._tenant({"llm": {
            "adapter": "openai-compat", "base_url": "https://a.test", "model": "chat-only",
            "capabilities": ["llm.chat"],
        }})
        with self.assertRaises(self.reg.SelectionError) as ctx:
            self.reg.select("llm", tenant="acme", capability="llm.vision")
        self.assertEqual(ctx.exception.code, "PORT_UNSUPPORTED_CAPABILITY")
        self.assertIn("llm.vision", str(ctx.exception))
        self.assertEqual(ctx.exception.skipped[0]["reason"], "capability_missing")

    def test_a_slot_without_capabilities_serves_any_capability(self):
        self._tenant({"llm": {"adapter": "openai-compat", "model": "m", "base_url": "https://a.test"}})
        self.assertEqual(self.reg.select("llm", tenant="acme", capability="llm.vision")["model"], "m")

    def test_empty_capability_list_serves_nothing(self):
        self._tenant({"llm": {"adapter": "openai-compat", "model": "m", "base_url": "https://a.test", "capabilities": []}})
        with self.assertRaises(self.reg.SelectionError):
            self.reg.select("llm", tenant="acme", capability="llm.chat")

    def test_tenants_do_not_share_a_selection(self):
        write_tenant(self.companies, "acme", {"schema": "helix.provider-registry/1", "providers": {
            "llm": {"adapter": "openai-compat", "base_url": "https://a.test", "model": "acme-model"}
        }})
        write_tenant(self.companies, "other", {"schema": "helix.provider-registry/1", "providers": {
            "llm": {"adapter": "openai-compat", "base_url": "https://b.test", "model": "other-model",
                    "enabled": False, "fallback": ["other-backup"]}
        }})
        self.assertEqual(self.reg.select("llm", tenant="acme")["model"], "acme-model")
        self.assertEqual(self.reg.select("llm", tenant="other")["model"], "other-backup")

    def test_cli_select_refusal_is_a_value_with_a_code(self):
        self._tenant({"llm": {
            "adapter": "openai-compat", "base_url": "https://a.test", "model": "chat-only",
            "capabilities": ["llm.chat"],
        }})
        buf = io.StringIO()
        with redirect_stdout(buf):
            with self.assertRaises(SystemExit) as ctx:
                self.reg.main(["--role", "llm", "--tenant", "acme", "--select", "--capability", "llm.vision"])
        self.assertEqual(ctx.exception.code, 2)
        payload = json.loads(buf.getvalue())
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["code"], "PORT_UNSUPPORTED_CAPABILITY")


if __name__ == "__main__":
    unittest.main()
