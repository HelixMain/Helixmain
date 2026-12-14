import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const registry = require("../dist/services/providerRegistry.js");
const settings = require("../dist/services/settings.js");

test("dashboard reader matches the shipped registry and a second provider", () => {
  process.env.HELIX_PROVIDER_REGISTRY = "";
  delete process.env.HELIX_PROVIDER_REGISTRY_DEFAULTS;
  const companies = mkdtempSync(join(tmpdir(), "helix-reg-"));
  process.env.HELIX_COMPANIES = companies;
  process.env.HELIX_COMPANIES_DIR = companies;

  const llm = registry.resolveSlot("llm");
  assert.equal(llm.base_url, "https://api.deepseek.com/v1");
  assert.equal(llm.model, "deepseek-chat");
  assert.equal(llm.credential_ref, "env:LLM_API_KEY");
  assert.equal(llm.source, "defaults");

  const view = registry.publicRegistry();
  assert.equal(view.providers.image.model, "FLUX.2 Klein 4B");
  assert.equal(view.providers.video.model, "Wan 2.2");
  assert.equal(view.providers.jingle.model, "ACE-Step 1.5");
  assert.equal(view.providers.speech_tts.model, "Kokoro");
  assert.deepEqual(view.providers.speech_tts.fallback, ["Qwen3-TTS"]);
  assert.equal(view.providers.embeddings.model, "BGE-M3");
  assert.equal(view.subscriptions[0].label, "Google AI Pro");
  assert.equal(view.subscriptions[0].price_usd, 19.99);
  assert.equal(JSON.stringify(view).includes("sk-"), false);

  const dir = join(companies, "acme");
  mkdirSync(dir);
  writeFileSync(join(dir, "providers.json"), JSON.stringify({
    schema: "helix.provider-registry/1",
    tenant: "acme",
    providers: {
      llm: {
        adapter: "openai-compat",
        base_url: "https://llm.example.test/v1",
        model: "fake-model-9",
        credential_ref: "env:FAKE_LLM_KEY",
      },
    },
  }));
  const swapped = registry.resolveSlot("llm", "acme");
  assert.equal(swapped.base_url, "https://llm.example.test/v1");
  assert.equal(swapped.model, "fake-model-9");
  assert.equal(swapped.source, "tenant");
  assert.equal(settings.resolveModel("acme").model, "fake-model-9");
  assert.equal(settings.resolveModel("acme").source, "registry · tenant");

});

test("python and typescript resolve the same fake provider", () => {
  const companies = mkdtempSync(join(tmpdir(), "helix-reg-"));
  const dir = join(companies, "acme");
  mkdirSync(dir);
  writeFileSync(join(dir, "providers.json"), JSON.stringify({
    schema: "helix.provider-registry/1",
    tenant: "acme",
    providers: {
      llm: {
        adapter: "openai-compat",
        base_url: "https://llm.example.test/v1",
        model: "fake-model-9",
        credential_ref: "env:FAKE_LLM_KEY",
      },
    },
  }));
  const repo = join(import.meta.dirname, "..", "..", "..");
  const py = spawnSync("python3", [
    join(repo, "infra", "provider_registry.py"),
    "--role", "llm",
    "--tenant", "acme",
    "--format", "json",
  ], {
    env: {
      ...process.env,
      HELIX_COMPANIES: companies,
      HELIX_PROVIDER_REGISTRY: "",
    },
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  const parsed = JSON.parse(py.stdout);
  process.env.HELIX_COMPANIES = companies;
  process.env.HELIX_PROVIDER_REGISTRY = "";
  const ts = registry.resolveSlot("llm", "acme");
  assert.equal(ts.base_url, parsed.base_url);
  assert.equal(ts.model, parsed.model);
  assert.equal(ts.credential_ref, parsed.credential_ref);
  assert.equal(ts.source, parsed.source);
});

// --- The published contract (agent-os/contracts/provider-registry.md) --------

function withTenant(doc) {
  const companies = mkdtempSync(join(tmpdir(), "helix-reg-"));
  const dir = join(companies, "acme");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "providers.json"), JSON.stringify(doc));
  process.env.HELIX_COMPANIES = companies;
  process.env.HELIX_COMPANIES_DIR = companies;
  process.env.HELIX_PROVIDER_REGISTRY = "";
  return companies;
}

function baseDoc(slot = {}) {
  return {
    schema: "helix.provider-registry/1",
    providers: {
      llm: {
        adapter: "openai-compat",
        base_url: "https://llm.example.test/v1",
        model: "primary-model",
        credential_ref: "env:FAKE_KEY",
        ...slot,
      },
    },
  };
}

test("FAIL CLOSED: an unknown top-level field is refused, not ignored", () => {
  withTenant({ ...baseDoc(), providerz: {} });
  assert.throws(() => registry.resolveSlot("llm", "acme"), /unknown top-level fields/);
});

test("FAIL CLOSED: an unknown slot field is refused", () => {
  withTenant(baseDoc({ max_tokens: 100 }));
  assert.throws(() => registry.resolveSlot("llm", "acme"), /unknown slot fields/);
});

test("FAIL CLOSED: an unknown role is refused because the list is closed", () => {
  withTenant({ schema: "helix.provider-registry/1", providers: { speach_tts: { adapter: "x" } } });
  assert.throws(() => registry.loadLayers("acme"), /unknown role/);
});

test("helix-agent's spellings are accepted: kind and the object credential_ref", () => {
  withTenant({
    schema: "helix.provider-registry/1",
    providers: {
      llm: {
        kind: "anthropic",
        base_url: "https://a.test",
        model: "claude",
        credential_ref: { kind: "env", name: "ANTHROPIC_KEY" },
        max_output_tokens: 4096,
        timeout_sec: 12,
        health: { path: "/v1/healthz", method: "GET", expect_status: 200, auth: "bearer" },
        capabilities: ["llm.chat"],
      },
    },
  });
  const slot = registry.resolveSlot("llm", "acme");
  assert.equal(slot.adapter, "anthropic");
  assert.equal(slot.credential_ref, "env:ANTHROPIC_KEY");
  assert.equal(slot.max_output_tokens, 4096);
  assert.equal(slot.timeout_sec, 12);
  assert.deepEqual(slot.health, { path: "/v1/healthz", method: "GET", expect_status: [200], auth: "bearer" });
  assert.deepEqual(slot.capabilities, ["llm.chat"]);
  assert.equal(slot.enabled, true);
});

test("a malformed health block is refused rather than half-read", () => {
  for (const [health, pattern] of [
    [{ path: "nope" }, /health\.path/],
    [{ path: "/h", method: "POST" }, /health\.method/],
    [{ path: "/h", retries: 2 }, /unknown fields/],
  ]) {
    withTenant(baseDoc({ health }));
    assert.throws(() => registry.resolveSlot("llm", "acme"), pattern, JSON.stringify(health));
  }
});

test("selection skips a disabled primary and refuses when everything is off", () => {
  withTenant(baseDoc({ enabled: false, fallback: ["backup-model"] }));
  const chosen = registry.selectSlot("llm", "acme");
  assert.equal(chosen.model, "backup-model");
  assert.equal(chosen.chosen, "fallback");
  assert.deepEqual(chosen.skipped, [{ model: "primary-model", reason: "disabled" }]);

  withTenant(baseDoc({ enabled: false, fallback: [{ model: "backup-model", enabled: false }] }));
  assert.throws(
    () => registry.selectSlot("llm", "acme"),
    (err) =>
      err instanceof registry.SelectionError &&
      err.code === "PORT_PROVIDER_ERROR" &&
      err.skipped.length === 2,
  );
});

test("a capability miss falls back, and refuses by name when nothing declares it", () => {
  withTenant(baseDoc({
    capabilities: ["llm.chat"],
    fallback: [{ model: "vision-model", capabilities: ["llm.chat", "llm.vision"] }],
  }));
  const chosen = registry.selectSlot("llm", "acme", "llm.vision");
  assert.equal(chosen.model, "vision-model");
  assert.equal(chosen.skipped[0].reason, "capability_missing");

  assert.throws(
    () => registry.selectSlot("llm", "acme", "llm.audio"),
    (err) => err.code === "PORT_UNSUPPORTED_CAPABILITY" && /llm\.audio/.test(err.message),
  );
});

test("memory is a boundary: absent is null, and an unknown field is refused", () => {
  withTenant(baseDoc());
  assert.equal(registry.memorySection("acme"), null);

  withTenant({ ...baseDoc(), memory: { scope: "private", namespace: "acme" } });
  const mem = registry.memorySection("acme");
  assert.equal(mem.scope, "private");
  assert.equal(mem.retention, "keep");

  withTenant({ ...baseDoc(), memory: { scope: "private", namespace: "acme", ttl: "1d" } });
  assert.throws(() => registry.memorySection("acme"), /unknown fields/);
  withTenant({ ...baseDoc(), memory: { namespace: "acme" } });
  assert.throws(() => registry.memorySection("acme"), /memory\.scope/);
});

test("the dashboard view keeps fallback names AND their flags", () => {
  withTenant(baseDoc({ fallback: ["backup-model", { model: "third-model", enabled: false }] }));
  const view = registry.publicRegistry("acme");
  assert.deepEqual(view.providers.llm.fallback, ["backup-model", "third-model"]);
  assert.equal(view.providers.llm.fallback_detail[1].enabled, false);
  assert.equal(JSON.stringify(view).includes("FAKE_KEY_VALUE"), false);
});

