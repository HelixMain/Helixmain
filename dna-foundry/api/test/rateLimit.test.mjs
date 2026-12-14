/**
 * Rate limiting on the consequential doors (MASTER §13).
 * Refusal must be named and counted BEFORE anything is spent: the extract
 * control passes the door and fails later on validation (400), the refused
 * attempt never reaches validation (429 rate_limit_exceeded); a call-session
 * mint refused by the limiter never touches the call code (its answer is
 * rate_limit_exceeded, not call_code_*); a second company is unaffected.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const require = createRequire(import.meta.url);
const { RateLimiter, parseRateLimitConfig, loadRateLimitConfig, DEFAULT_RATE_LIMIT_CONFIG } =
  require("../dist/services/rateLimit.js");

async function company(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  return { slug, keys, c };
}

function limitsFile(doors) {
  const dir = mkdtempSync(join(tmpdir(), "helix-rates-"));
  const file = join(dir, "rate-limits.json");
  writeFileSync(file, JSON.stringify({
    version: 1,
    defaults: { max_requests: 600, window_seconds: 60 },
    doors,
    max_keys: 10000,
  }));
  return file;
}

// --- unit: limiter semantics -------------------------------------------------

test("unit: fixed window counts, refuses by named code, resets after the window", () => {
  let now = 1_000_000;
  const l = new RateLimiter(
    { version: 1, defaults: { max_requests: 2, window_seconds: 60 }, doors: {}, max_keys: 100 },
    () => now,
  );
  assert.equal(l.check("extract", "co-a").allowed, true);
  assert.equal(l.check("extract", "co-a").allowed, true);
  const refused = l.check("extract", "co-a");
  assert.equal(refused.allowed, false);
  assert.equal(refused.code, "rate_limit_exceeded");
  assert.equal(refused.retry_after_seconds, 60);
  assert.equal(l.stats().refusals, 1);
  // a second key is a different bucket, unaffected
  assert.equal(l.check("extract", "co-b").allowed, true);
  // after the window the first key is admitted again
  now += 61_000;
  assert.equal(l.check("extract", "co-a").allowed, true);
});

test("unit: state is bounded by max_keys", () => {
  const l = new RateLimiter(
    { version: 1, defaults: { max_requests: 5, window_seconds: 60 }, doors: {}, max_keys: 3 },
    () => 1_000_000,
  );
  for (const k of ["a", "b", "c", "d", "e"]) l.check("extract", k);
  assert.ok(l.stats().keys_tracked <= 3, `tracked ${l.stats().keys_tracked}`);
});

test("unit: unknown config fields and wrong version are refused by name", () => {
  assert.throws(
    () => parseRateLimitConfig({ version: 2, defaults: { max_requests: 1, window_seconds: 1 } }, "/x/rate-limits.json"),
    /field "version"/,
  );
  assert.throws(
    () => parseRateLimitConfig({ version: 1, defaults: { max_requests: 1, window_seconds: 1 }, bogus: true }, "/x/rate-limits.json"),
    /field "bogus"/,
  );
  assert.throws(
    () => parseRateLimitConfig({ version: 1, defaults: { max_requests: 0, window_seconds: 1 } }, "/x/rate-limits.json"),
    /defaults\.max_requests/,
  );
});

test("unit: missing config file means the stated defaults; a corrupt file refuses to load", () => {
  const cfg = loadRateLimitConfig("/nonexistent/helix/rate-limits.json");
  assert.deepEqual(cfg, DEFAULT_RATE_LIMIT_CONFIG);
  const dir = mkdtempSync(join(tmpdir(), "helix-rates-"));
  const bad = join(dir, "rate-limits.json");
  writeFileSync(bad, "{not json");
  assert.throws(() => loadRateLimitConfig(bad), /rate-limits\.json/);
});

// --- integration: doors ------------------------------------------------------

test("extract door: allowed control passes, excess refused by name before validation, second company unaffected", async () => {
  const api = await startApi({ HELIX_RATE_LIMITS_FILE: limitsFile({ extract: { max_requests: 2, window_seconds: 3600 }, signup: { max_requests: 100, window_seconds: 60 } }) });
  try {
    const a = await company(api.root, api.origin, "Alpha Extract Co");
    const b = await company(api.root, api.origin, "Beta Extract Co");
    const asA = { "x-api-key": a.keys.owner };
    // control: two attempts pass the door and fail later (url required)
    for (let i = 0; i < 2; i++) {
      const r = await a.c.req("POST", "/extract", { headers: asA, body: {} });
      assert.equal(r.status, 400, `control ${i}: ${JSON.stringify(r.json)}`);
    }
    const refused = await a.c.req("POST", "/extract", { headers: asA, body: {} });
    assert.equal(refused.status, 429);
    assert.equal(refused.json.code, "rate_limit_exceeded");
    assert.equal(refused.json.door, "extract");
    assert.ok(Number(refused.headers.get("retry-after")) > 0);
    // second company unaffected by the first's limit
    const other = await b.c.req("POST", "/extract", { headers: { "x-api-key": b.keys.owner }, body: {} });
    assert.equal(other.status, 400, JSON.stringify(other.json));
    // the refusal is audit-logged with its code
    const audit = readFileSync(join(api.root, "audit.jsonl"), "utf8");
    assert.match(audit, /rate_limit\.extract/);
    assert.match(audit, /rate_limit_exceeded/);
  } finally { await api.stop(); }
});

test("call-session door: refusal lands before the call code is touched", async () => {
  const api = await startApi({ HELIX_RATE_LIMITS_FILE: limitsFile({ "call-session": { max_requests: 1, window_seconds: 60 }, signup: { max_requests: 100, window_seconds: 60 } }) });
  try {
    const co = await company(api.root, api.origin, "Gamma Call Co");
    const anon = client(api.origin);
    const first = await anon.req("POST", `/call-session/${co.slug}`);
    assert.equal(first.status, 401);
    assert.equal(first.json.code, "call_code_missing"); // door passed; code check refused
    const second = await anon.req("POST", `/call-session/${co.slug}`);
    assert.equal(second.status, 429);
    assert.equal(second.json.code, "rate_limit_exceeded"); // door refused first — code never consulted
    assert.equal(second.json.door, "call-session");
  } finally { await api.stop(); }
});

test("signup door: second options call from the same caller is refused by name", async () => {
  const api = await startApi({ HELIX_RATE_LIMITS_FILE: limitsFile({ signup: { max_requests: 1, window_seconds: 60 } }) });
  try {
    const c1 = client(api.origin);
    const first = await c1.req("POST", "/auth/signup/options", { body: { business: "Delta Signup Co" } });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const c2 = client(api.origin); // fresh jar, same caller address
    const second = await c2.req("POST", "/auth/signup/options", { body: { business: "Echo Signup Co" } });
    assert.equal(second.status, 429);
    assert.equal(second.json.code, "rate_limit_exceeded");
    assert.equal(second.json.door, "signup");
  } finally { await api.stop(); }
});

test("bundle-promote door: excess publish attempts refused before signing (no new bundle)", async () => {
  const api = await startApi({ HELIX_RATE_LIMITS_FILE: limitsFile({ "bundle-promote": { max_requests: 1, window_seconds: 60 }, signup: { max_requests: 100, window_seconds: 60 } }) });
  try {
    const co = await company(api.root, api.origin, "Zeta Promote Co");
    writeFileSync(join(api.root, "companies", co.slug, "card.json"), JSON.stringify({
      id: "dna_ratelimitprom01", format: "business-card/0.2", version: 1,
      identity: { name: "Zeta Promote Co", tagline: "T", phone: "(732) 555-0100" },
      operations: { hours: "Mon-Fri", channels: ["phone"] },
      offerings: [{ name: "Widget", price: 10 }],
      organizationId: co.slug,
    }));
    const headers = { "x-api-key": co.keys.company, "x-owner-key": co.keys.owner };
    const first = await co.c.req("POST", `/companies/${co.slug}/bundle/promote`, { headers, body: { approve: true } });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const second = await co.c.req("POST", `/companies/${co.slug}/bundle/promote`, { headers, body: { approve: true } });
    assert.equal(second.status, 429);
    assert.equal(second.json.code, "rate_limit_exceeded");
    assert.equal(second.json.door, "bundle-promote");
  } finally { await api.stop(); }
});
