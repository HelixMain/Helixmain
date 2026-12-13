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
