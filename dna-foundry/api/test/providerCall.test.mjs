/**
 * The gateway's call path: retry by code, real deadlines, and a refusal that is
 * a refusal.
 *
 * These tests stub `fetch`, so they prove what the call site does with an answer
 * rather than what a provider would say. That is the part that used to be
 * hand-rolled and different at every call site.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HELIX_PROVIDER_REGISTRY = "";
delete process.env.HELIX_PROVIDER_REGISTRY_DEFAULTS;
const companies = mkdtempSync(join(tmpdir(), "helix-gw-"));
process.env.HELIX_COMPANIES = companies;
process.env.HELIX_COMPANIES_DIR = companies;
const settingsDir = mkdtempSync(join(tmpdir(), "helix-gw-settings-"));
process.env.HELIX_SETTINGS_FILE = join(settingsDir, "settings.json");
writeFileSync(process.env.HELIX_SETTINGS_FILE, JSON.stringify({ keys: { deepseek: "sk-test-key" }, provider: "deepseek" }));
// The key can also come from the environment; both paths are supported, so set the
// one a deployment uses and let the settings file be the fallback.
process.env.DEEPSEEK_API_KEY = "sk-test-key";

const { AiGateway, setGatewaySleepForTests } = await import("../dist/services/aiGateway.js");
const { ProviderError, HttpError, codeForStatus, retryByCode } = await import("../dist/services/providerCall.js");

setGatewaySleepForTests(async () => {});

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});
test.after(() => setGatewaySleepForTests(null));

function okAnswer(text = "hello") {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    text: async () => "",
  };
}

function bad(status, body = "nope") {
  return { ok: false, status, json: async () => ({}), text: async () => body };
}

/** A fetch stub that answers from a script and records how often it was called. */
function stubFetch(script) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init?.method });
    const step = script[Math.min(seen.length - 1, script.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  return seen;
}

const freshGateway = () => new AiGateway();

test("a 429 is retried on the same call and the answer is returned", async () => {
  const seen = stubFetch([bad(429, "slow down"), okAnswer("after retry")]);
  const res = await freshGateway().call({ prompt: "hi", cacheKey: `k-${Math.random()}` });
  assert.equal(res.text, "after retry");
  assert.equal(seen.length, 2, "the second attempt is what makes this a retry");
});

test("a 5xx is retried", async () => {
  const seen = stubFetch([bad(500), bad(503), okAnswer("recovered")]);
  const res = await freshGateway().call({ prompt: "hi", cacheKey: `k-${Math.random()}` });
  assert.equal(res.text, "recovered");
  assert.equal(seen.length, 3);
});

test("a 401 is NOT retried: one attempt, then the code", async () => {
  const seen = stubFetch([bad(401, "bad key")]);
  await assert.rejects(
    () => freshGateway().call({ prompt: "hi", cacheKey: `k-${Math.random()}` }),
    (err) => {
      assert.ok(err instanceof ProviderError, `expected ProviderError, got ${err}`);
      assert.equal(err.code, "PORT_AUTH_FAILED");
      assert.equal(err.detail.attempts, 1);
      return true;
    },
  );
  assert.equal(seen.length, 1, "an auth failure is the same answer on every attempt");
});

test("a 400 is NOT retried", async () => {
  const seen = stubFetch([bad(400, "bad body")]);
  await assert.rejects(
    () => freshGateway().call({ prompt: "hi", cacheKey: `k-${Math.random()}` }),
    (err) => err instanceof ProviderError && err.code === "PORT_INVALID_INPUT",
  );
  assert.equal(seen.length, 1);
});

test("a hung request is aborted and reported as a timeout", async () => {
  // A real deadline, but a short one: the point is that the abort fires and the
  // code is PORT_TIMEOUT, not that this suite can wait 90 seconds to see it.
  const dir = join(companies, "slowco");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "providers.json"), JSON.stringify({
    schema: "helix.provider-registry/1",
    providers: {
      llm: { adapter: "openai-compat", base_url: "https://slow.test/v1", model: "m", timeout_sec: 0.2 },
    },
  }));
  globalThis.fetch = async (_url, init) => {
    // Honour the signal the gateway passed: that is the deadline being tested.
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  };
  const gateway = freshGateway();
  await assert.rejects(
    () => gateway.call({ prompt: "hi", orgId: "slowco", maxTokens: 5, cacheKey: `k-${Math.random()}` }),
    (err) => err instanceof ProviderError && err.code === "PORT_TIMEOUT",
  );
});

test("a disabled llm slot refuses instead of falling back to a hardcoded provider", async () => {
  const dir = join(companies, "offco");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "providers.json"), JSON.stringify({
    schema: "helix.provider-registry/1",
    providers: {
      llm: { adapter: "openai-compat", base_url: "https://x.test/v1", model: "m", enabled: false },
    },
  }));
  const seen = stubFetch([okAnswer("must not happen")]);
  await assert.rejects(
    () => freshGateway().call({ prompt: "hi", orgId: "offco", cacheKey: `k-${Math.random()}` }),
    (err) => err.name === "SelectionError" || err instanceof ProviderError,
  );
  assert.equal(seen.length, 0, "a provider the owner turned off is never called");
});

test("the retry loop itself: retryable codes retried, others final", async () => {
  const calls = [];
  const out = await retryByCode(async (attempt) => {
    calls.push(attempt);
    if (attempt < 3) throw new HttpError(429, "rate limited");
    return "done";
  }, { attempts: 3, sleep: async () => {} });
  assert.equal(out.value, "done");
  assert.equal(out.attempts, 3);

  const once = [];
  await assert.rejects(
    () => retryByCode(async (a) => {
      once.push(a);
      throw new HttpError(403, "forbidden");
    }, { attempts: 5, sleep: async () => {} }),
    (err) => err.code === "PORT_AUTH_FAILED" && err.detail.attempts === 1,
  );
  assert.equal(once.length, 1);
});

test("the status mapping is the taxonomy, not a guess", () => {
  assert.equal(codeForStatus(401), "PORT_AUTH_FAILED");
  assert.equal(codeForStatus(402), "PORT_AUTH_FAILED");
  assert.equal(codeForStatus(429), "PORT_RATE_LIMITED");
  assert.equal(codeForStatus(408), "PORT_TIMEOUT");
  assert.equal(codeForStatus(404), "PORT_UNSUPPORTED_CAPABILITY");
  assert.equal(codeForStatus(422), "PORT_INVALID_INPUT");
  assert.equal(codeForStatus(500), "PORT_PROVIDER_ERROR");
  assert.equal(codeForStatus(503), "PORT_PROVIDER_ERROR");
});
