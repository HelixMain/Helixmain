"""The published registry contract, tested from the reader's side.

These tests exist because "fail closed on unknown fields" is a sentence in a
document until something refuses. Each case here is a way a registry can be
wrong that would otherwise pass silently: a field we do not understand, a role
nobody serves, a memory scope that decides who sees a customer's data.
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))

import provider_health as health  # noqa: E402
import provider_registry as registry  # noqa: E402


def write(path: Path, doc: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(doc))
    return path


class RegistryContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.companies = self.root / "companies"
        self.account = self.root / "account.json"
        os.environ["HELIX_COMPANIES"] = str(self.companies)
        os.environ["HELIX_PROVIDER_REGISTRY"] = str(self.account)
        os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)

    def tearDown(self):
        self.tmp.cleanup()
        for key in ("HELIX_COMPANIES", "HELIX_PROVIDER_REGISTRY", "HELIX_PROVIDER_REGISTRY_DEFAULTS"):
            os.environ.pop(key, None)

    def tenant(self, slug: str, doc: dict) -> None:
        write(self.companies / slug / "providers.json", doc)

    def base(self, **slot):
        return {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "openai-compat", "base_url": "https://x.test/v1",
                                  "model": "m", "credential_ref": "env:KEY", **slot}},
        }

    # --- fail closed ---------------------------------------------------------

    def test_unknown_top_level_field_is_refused_not_ignored(self):
        doc = self.base()
        doc["providerz"] = {"llm": {}}
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("unknown top-level fields", str(ctx.exception))

    def test_unknown_slot_field_is_refused(self):
        self.tenant("acme", self.base(max_tokens=100))
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("unknown slot fields", str(ctx.exception))

    def test_unknown_role_is_refused_because_the_role_list_is_closed(self):
        doc = {
            "schema": "helix.provider-registry/1",
            "providers": {"speach_tts": {"adapter": "openai-compat", "model": "m"}},
        }
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.load_layers("acme")
        self.assertIn("unknown role", str(ctx.exception))

    def test_unknown_memory_field_is_refused(self):
        doc = self.base()
        doc["memory"] = {"scope": "private", "namespace": "acme", "ttl": "1d"}
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.memory_section("acme")
        self.assertIn("unknown fields", str(ctx.exception))

    # --- helix-agent's spellings are accepted --------------------------------

    def test_kind_is_accepted_as_adapter(self):
        doc = {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"kind": "anthropic", "base_url": "https://a.test",
                                  "model": "claude",
                                  "credential_ref": {"kind": "env", "name": "ANTHROPIC_KEY"}}},
        }
        self.tenant("acme", doc)
        slot = registry.resolve_role("llm", tenant="acme")
        self.assertEqual(slot["adapter"], "anthropic")
        self.assertEqual(slot["credential_ref"], "env:ANTHROPIC_KEY")

    def test_adapter_and_kind_disagreeing_is_refused(self):
        doc = {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "anthropic", "kind": "openai-compat", "model": "m"}},
        }
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("pick one", str(ctx.exception))

    def test_object_credential_refs_normalise_to_the_string_form(self):
        doc = self.base(credential_ref={"kind": "file", "path": "/run/secrets/llm"})
        self.tenant("acme", doc)
        self.assertEqual(registry.resolve_role("llm", tenant="acme")["credential_ref"], "file:/run/secrets/llm")

        doc = self.base(credential_ref={"kind": "derived", "id": "acp-session"})
        self.tenant("bet", doc)
        self.assertEqual(registry.resolve_role("llm", tenant="bet")["credential_ref"], "derived:acp-session")

    def test_a_credential_ref_object_carrying_a_value_is_refused(self):
        doc = self.base(credential_ref={"kind": "env", "name": "KEY", "value": "sk-not-a-reference"})
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError):
            registry.resolve_role("llm", tenant="acme")

    def test_unknown_credential_ref_kind_is_refused(self):
        doc = self.base(credential_ref={"kind": "vault", "name": "KEY"})
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("not env, file, or derived", str(ctx.exception))

    def test_file_ref_is_read_from_disk_and_never_printed(self):
        secret = self.root / "key.txt"
        secret.write_text("sk-live-thing\n")
        self.tenant("acme", self.base(credential_ref=f"file:{secret}"))
        slot = registry.resolve_role("llm", tenant="acme")
        self.assertEqual(registry.resolve_key(slot["credential_ref"]), "sk-live-thing")

    # --- limits --------------------------------------------------------------

    def test_limits_are_carried_and_validated(self):
        self.tenant("acme", self.base(max_output_tokens=4096, timeout_sec=12.5))
        slot = registry.resolve_role("llm", tenant="acme")
        self.assertEqual(slot["max_output_tokens"], 4096)
        self.assertEqual(slot["timeout_sec"], 12.5)

        self.tenant("bad", self.base(max_output_tokens=-1))
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="bad")
        self.assertIn("max_output_tokens", str(ctx.exception))

    # --- health block --------------------------------------------------------

    def test_a_provider_without_a_models_endpoint_declares_its_own_probe(self):
        self.tenant("acme", self.base(health={"path": "/v1/health", "expect_status": [200]},
                                      timeout_sec=2))
        spec = registry.health_spec("llm", tenant="acme")
        self.assertEqual(spec["path"], "/v1/health")
        self.assertEqual(spec["expect_status"], [200])
        self.assertEqual(spec["timeout_sec"], 2)
        self.assertEqual(spec["base_url"], "https://x.test/v1")

    def test_the_generic_probe_is_the_default_and_is_labelled_as_generic(self):
        self.tenant("acme", self.base())
        spec = registry.health_spec("llm", tenant="acme")
        self.assertEqual(spec["path"], "/models")
        self.assertEqual(spec["expect_status"], [200, 201, 204])
        self.assertEqual(spec["auth"], "bearer")

    def test_a_malformed_health_block_is_refused(self):
        for bad, needle in (
            ({"path": "health"}, "health.path"),
            ({"path": "/h", "method": "POST"}, "health.method"),
            ({"path": "/h", "expect_status": [99]}, "expect_status"),
            ({"path": "/h", "auth": "basic"}, "health.auth"),
            ({"path": "/h", "retries": 4}, "unknown fields"),
        ):
            with self.subTest(bad=bad):
                self.tenant("acme", self.base(health=bad))
                with self.assertRaises(registry.RegistryError) as ctx:
                    registry.resolve_role("llm", tenant="acme")
                self.assertIn(needle, str(ctx.exception))

    # --- memory --------------------------------------------------------------

    def test_memory_section_defaults_and_validation(self):
        doc = self.base()
        doc["memory"] = {"scope": "private", "namespace": "acme"}
        self.tenant("acme", doc)
        mem = registry.memory_section("acme")
        self.assertEqual(mem["scope"], "private")
        self.assertEqual(mem["retention"], "keep")
        self.assertEqual(mem["source"], "tenant")

    def test_memory_scope_is_required_and_closed(self):
        doc = self.base()
        doc["memory"] = {"namespace": "acme"}
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.memory_section("acme")
        self.assertIn("memory.scope", str(ctx.exception))

        doc["memory"] = {"scope": "world", "namespace": "acme"}
        self.tenant("acme", doc)
        with self.assertRaises(registry.RegistryError):
            registry.memory_section("acme")

    def test_memory_retention_grammar(self):
        for value, ok in (("keep", True), ("session", True), ("ttl:30d", True),
                          ("ttl:0d", False), ("forever", False), ("ttl:5y", False)):
            with self.subTest(value=value):
                doc = self.base()
                doc["memory"] = {"scope": "private", "namespace": "acme", "retention": value}
                self.tenant("acme", doc)
                if ok:
                    self.assertEqual(registry.memory_section("acme")["retention"], value)
                else:
                    with self.assertRaises(registry.RegistryError):
                        registry.memory_section("acme")

    def test_memory_absent_is_none_not_a_public_default(self):
        self.tenant("acme", self.base())
        self.assertIsNone(registry.memory_section("acme"))

    def test_a_tenant_memory_block_overrides_the_account_one(self):
        write(self.account, {"schema": "helix.provider-registry/1",
                             "memory": {"scope": "public", "namespace": "acct"}})
        doc = self.base()
        doc["memory"] = {"scope": "private", "namespace": "acme"}
        self.tenant("acme", doc)
        self.assertEqual(registry.memory_section("acme")["scope"], "private")
        self.assertEqual(registry.memory_section()["scope"], "public")

    # --- schema document -----------------------------------------------------

    def test_the_schema_and_the_doc_agree_on_the_new_blocks(self):
        schema = json.loads((registry.REPO_ROOT / "agent-os" / "contracts"
                             / "provider-registry.schema.json").read_text())
        props = schema["properties"]
        for key in ("memory", "providers", "subscriptions"):
            self.assertIn(key, props)
        slot = schema["$defs"]["slot"]["properties"]
        for key in ("kind", "max_output_tokens", "timeout_sec", "health",
                    "enabled", "capabilities", "fallback", "credential_ref"):
            self.assertIn(key, slot)
        self.assertFalse(schema["additionalProperties"])
        self.assertFalse(schema["$defs"]["slot"]["additionalProperties"])
        doc = (registry.REPO_ROOT / "agent-os" / "contracts" / "provider-registry.md").read_text()
        for phrase in ("Fail closed on unknown fields", "HELIX_PROVIDER_REGISTRY",
                       "HELIX_CONFIG", "memory", "health"):
            self.assertIn(phrase, doc)


if __name__ == "__main__":
    unittest.main()


class IndependentReaderFindingsTests(unittest.TestCase):
    """One test per field the first independent reader got wrong.

    Each of these was a reasonable guess from the document as it stood; the point
    of the tests is that the next guess fails loudly instead of shipping.
    """

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.companies = self.root / "companies"
        os.environ["HELIX_COMPANIES"] = str(self.companies)
        os.environ["HELIX_PROVIDER_REGISTRY"] = str(self.root / "absent.json")
        os.environ.pop("HELIX_PROVIDER_REGISTRY_DEFAULTS", None)
        os.environ.pop("HELIX_SERVED_ROLES", None)

    def tearDown(self):
        self.tmp.cleanup()
        for key in ("HELIX_COMPANIES", "HELIX_PROVIDER_REGISTRY",
                    "HELIX_PROVIDER_REGISTRY_DEFAULTS", "HELIX_SERVED_ROLES"):
            os.environ.pop(key, None)

    def tenant(self, doc, slug="acme"):
        write(self.companies / slug / "providers.json", doc)

    def slot_doc(self, **slot):
        return {
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"adapter": "openai-compat", "model": "m",
                                  "credential_ref": "env:KEY", **slot}},
        }

    # 1. schema is required
    def test_a_document_without_schema_is_refused(self):
        doc = self.slot_doc()
        del doc["schema"]
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.load_layers("acme")
        self.assertIn("missing `schema`", str(ctx.exception))

    def test_a_foreign_schema_id_is_refused(self):
        doc = self.slot_doc()
        doc["schema"] = "helix.provider-registry/2"
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError):
            registry.load_layers("acme")

    # 2. unknown fields refused, not merged
    def test_an_unknown_field_is_refused_even_when_the_rest_is_valid(self):
        self.tenant(self.slot_doc(notes_for_ops="fine"))
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("unknown slot fields", str(ctx.exception))

    # 3. slots live at providers.<role>
    def test_a_nested_model_provider_section_is_not_a_slot(self):
        self.tenant({
            "schema": "helix.provider-registry/1",
            "providers": {"llm": {"model": {"provider": "deepseek", "id": "m"}}},
        })
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        # A nested model/provider section makes `model` an object, so the document is
        # refused for that reason; the point is that it is refused, not that it is
        # understood as a slot with a sub-structure.
        self.assertIn("model must be a string", str(ctx.exception))

    # 4. tiers is an object, order significant
    def test_tiers_is_an_object_and_its_order_is_kept(self):
        self.tenant(self.slot_doc(tiers={"flash": "fast-model", "pro": "deep-model"}, tier="pro"))
        slot = registry.resolve_role("llm", tenant="acme")
        self.assertEqual(slot["model"], "deep-model")
        self.assertEqual(list(slot["tiers"]), ["flash", "pro"], "declaration order is the promotion order")

    def test_a_tier_list_is_refused(self):
        self.tenant(self.slot_doc(tiers=["fast-model"], tier="fast-model"))
        with self.assertRaises(registry.RegistryError):
            registry.resolve_role("llm", tenant="acme")

    # 5. fallback is singular
    def test_the_plural_fallbacks_key_is_refused(self):
        self.tenant(self.slot_doc(fallbacks=["other-model"]))
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("unknown slot fields", str(ctx.exception))

    # 6. retention is a string
    def test_retention_as_a_number_is_refused(self):
        doc = self.slot_doc()
        doc["memory"] = {"scope": "private", "namespace": "acme", "retention": 30}
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.memory_section("acme")
        self.assertIn("retention", str(ctx.exception))

    # 7. scopes is two levels deep
    def test_scopes_is_aspect_then_role(self):
        doc = self.slot_doc()
        doc["scopes"] = {"sales_outreach": {"llm": {"model": "sales-model"}}}
        self.tenant(doc)
        self.assertEqual(registry.resolve_role("llm", tenant="acme", aspect="sales_outreach")["model"], "sales-model")

    def test_a_one_level_role_map_in_scopes_is_refused(self):
        doc = self.slot_doc()
        doc["scopes"] = {"llm": {"adapter": "openai-compat", "model": "sales-model"}}
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.load_layers("acme")
        self.assertIn("unknown role", str(ctx.exception))

    # 8. tenant is a company id or null
    def test_a_tenant_that_names_a_layer_is_refused(self):
        doc = self.slot_doc()
        doc["tenant"] = {"layer": "account"}
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.load_layers("acme")
        self.assertIn("tenant must be", str(ctx.exception))

    # 9. derived uses id
    def test_a_derived_ref_with_name_instead_of_id_is_refused(self):
        self.tenant(self.slot_doc(credential_ref={"kind": "derived", "name": "acp-session"}))
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.resolve_role("llm", tenant="acme")
        self.assertIn("needs `id`", str(ctx.exception))

    def test_a_derived_ref_with_id_is_accepted(self):
        self.tenant(self.slot_doc(credential_ref={"kind": "derived", "id": "acp-session"}))
        self.assertEqual(registry.resolve_role("llm", tenant="acme")["credential_ref"], "derived:acp-session")

    # 10. memory scope and namespace are required
    def test_memory_without_namespace_is_refused(self):
        doc = self.slot_doc()
        doc["memory"] = {"scope": "private"}
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.memory_section("acme")
        self.assertIn("namespace", str(ctx.exception))

    def test_memory_never_defaults_its_scope(self):
        doc = self.slot_doc()
        doc["memory"] = {"namespace": "acme"}
        self.tenant(doc)
        with self.assertRaises(registry.RegistryError) as ctx:
            registry.memory_section("acme")
        self.assertIn("memory.scope", str(ctx.exception))

    # 11. secret:// stays a reference
    def test_a_secret_ref_with_no_store_does_not_become_an_env_name(self):
        os.environ["llm/deepseek#api_key"] = "sk-test-fake-key"
        try:
            self.tenant(self.slot_doc(credential_ref="secret://llm/deepseek#api_key"))
            slot = registry.resolve_role("llm", tenant="acme")
            self.assertEqual(slot["credential_ref"], "secret://llm/deepseek#api_key")
            self.assertEqual(registry.resolve_key(slot["credential_ref"]), "",
                             "no store means no credential, not a guess")
        finally:
            os.environ.pop("llm/deepseek#api_key", None)

    # the shared-file rule
    def test_a_known_role_this_runtime_does_not_serve_is_carried_then_refused_at_selection(self):
        doc = {
            "schema": "helix.provider-registry/1",
            "providers": {
                "llm": {"adapter": "openai-compat", "model": "m", "credential_ref": "env:KEY"},
                "image": {"adapter": "openai-compat", "model": "flux", "credential_ref": "env:KEY"},
            },
        }
        self.tenant(doc)
        os.environ["HELIX_SERVED_ROLES"] = "llm"
        # Loading is fine: one shared account file may name roles other runtimes serve.
        self.assertIn("image", (registry.load_layers("acme")[-1][1]["providers"]))
        with self.assertRaises(registry.SelectionError) as ctx:
            registry.select("image", tenant="acme")
        self.assertEqual(ctx.exception.code, "PORT_UNSUPPORTED_CAPABILITY")
        self.assertIn("not served", str(ctx.exception))
        # And health says skip, not fail.
        out = health.probe("image", tenant="acme")
        self.assertEqual(out["status"], "skip")
        self.assertIn("not served", out["detail"])

    def test_an_unknown_role_name_is_still_refused_at_load(self):
        self.tenant({
            "schema": "helix.provider-registry/1",
            "providers": {"telephonyy": {"adapter": "openai-compat", "model": "m"}},
        })
        with self.assertRaises(registry.RegistryError):
            registry.load_layers("acme")
