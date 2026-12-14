/**
 * Observability slice (MASTER §14 centralized logging/metrics/monitoring):
 *  - log scrubbing: a marker secret presented as a credential must never
 *    appear in scrubbed log values, the metrics surface, or captured
 *    server stdout (failing-first: these imports did not exist before).
 *  - correlation: responses carry x-request-id (inbound id honoured when
 *    well-formed) and logs are structured with environment + requestId.
 *  - metrics: operator-only /admin/metrics with route/status/latency/
 *    refusal-code counts; no secret values, no tenant ids as keys.
 *  - audit retention: size-bounded rotation keeps the hash chain
 *    verifiable across segments (seq continuous, segments capped).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse, authenticationResponse } from "./helpers/virtualAuthenticator.mjs";

const require = createRequire(import.meta.url);
const MARKER = "hk_markerSECRETvalue1234567890";

test("scrub: marker secrets and credential-shaped values never survive scrubbing", async () => {
  const { scrubValue, scrubString } = require("../dist/services/logScrub.js");
  assert.ok(!scrubString(`presented key ${MARKER} end`).includes(MARKER));
  assert.ok(!scrubString("hk_econ_abc123_def456secret").includes("def456secret"));
  assert.ok(!scrubString("sk-live-abcdef123456").includes("abcdef123456"));
  assert.ok(!scrubString("Bearer abcdefghijklmnopqrstuvwxyz").includes("abcdefghijklmnopqrstuvwxyz"));
  const out = scrubValue({
    headers: { "x-api-key": MARKER, authorization: `Bearer ${MARKER}` },
    nested: { token: MARKER, note: `used ${MARKER} here` },
    list: [MARKER, "plain"],
    count: 3,
  });
  const flat = JSON.stringify(out);
  assert.ok(!flat.includes(MARKER), flat);
  assert.equal(out.count, 3);
  assert.equal(out.list[1], "plain");
  assert.equal(scrubValue(null), null);
  assert.equal(scrubValue(42), 42);
});

test("metrics unit: route/status/latency buckets + refusal codes counted, bounded route table", async () => {
  const { Metrics } = require("../dist/services/metrics.js");
  const m = new Metrics();
  m.observe("/usage/:companyId", 200, 12);
  m.observe("/usage/:companyId", 403, 3);
  m.observe("/usage/:companyId", 500, 2500);
  m.observe("/nope", 404, 1);
  m.noteCode("tenant_mismatch");
  m.noteCode("tenant_mismatch");
  const s = m.snapshot("dev");
  assert.equal(s.environment, "dev");
  assert.equal(s.requests_total, 4);
  assert.equal(s.errors_4xx, 2);
  assert.equal(s.errors_5xx, 1);
  assert.equal(s.refusals_by_code.tenant_mismatch, 2);
  const r = s.routes["/usage/:companyId"];
  assert.equal(r.count, 3);
  assert.equal(r.latency_ms.max, 2500);
  assert.ok(r.latency_ms.buckets["<=25ms"] >= 2);
  assert.ok(!JSON.stringify(s).includes(MARKER));
});

test("audit rotation: bounded segments, hash chain still verifies end-to-end (unit)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helix-audit-rot-"));
  process.env.HELIX_AUDIT_PATH = join(dir, "audit.jsonl");
  process.env.HELIX_AUDIT_MAX_BYTES = "600";
  process.env.HELIX_AUDIT_SEGMENTS = "2";
  const modPath = require.resolve("../dist/services/auditLog.js");
  delete require.cache[modPath];
  const { appendAudit, readAudit, auditPath } = require("../dist/services/auditLog.js");
  try {
    for (let i = 0; i < 40; i++) appendAudit({ action: "auth", decision: "refused", reason: "x" });
    const entries = readAudit(); // verifies the whole chain across segments
    assert.ok(entries.length >= 3, `entries ${entries.length}`); // newest kept segments only, chain intact
    assert.equal(entries[entries.length - 1].seq, 40);
    entries.forEach((e, i) => assert.equal(e.seq, entries[0].seq + i));
    const files = readdirSync(dir).filter((f) => f.startsWith("audit.jsonl"));
    assert.ok(files.length <= 3, files.join(",")); // active + 2 kept segments
    assert.ok(existsSync(auditPath()));
  } finally {
    delete process.env.HELIX_AUDIT_MAX_BYTES;
    delete process.env.HELIX_AUDIT_SEGMENTS;
  }
});

async function companyAt(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  return { slug, keys, c, cred };
}

test("live: correlation id + metrics surface; marker secret absent from metrics and server log", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Obs Co");
    // Bogus marker credential: refused, but must not land in logs/metrics.
    const bad = await client(api.origin).req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": MARKER } });
    assert.ok([401, 403].includes(bad.status), `status ${bad.status}`);

    const withId = await a.c.req("GET", `/usage/${a.slug}`, {
      headers: { "x-api-key": a.keys.owner, "x-request-id": "corr-test-1234" },
    });
    assert.equal(withId.status, 200, JSON.stringify(withId.json).slice(0, 200));
    assert.equal(withId.headers.get("x-request-id"), "corr-test-1234");
    assert.ok(bad.headers.get("x-request-id"), "a request id is generated when none is inbound");

    const metricsAsOwner = await a.c.req("GET", "/admin/metrics", { headers: { "x-api-key": a.keys.owner } });
    assert.equal(metricsAsOwner.status, 403, JSON.stringify(metricsAsOwner.json));

    // Admin surface = owner passkey session of an admin-allowlisted company
    // (the /admin/health gate). Operator API keys and company keys are refused.
    const { writeFileSync: wfs } = await import("node:fs");
    wfs(join(api.root, "admin.json"), JSON.stringify({ companies: [a.slug] }));
    const admin = client(api.origin);
    const loginOpts = await admin.req("POST", "/auth/login/options", { body: {} });
    const loginResp = authenticationResponse({ challenge: loginOpts.json.options.challenge, origin: api.origin, rpId: "127.0.0.1", cred: a.cred, signCount: 1 });
    const loginVer = await admin.req("POST", "/auth/login/verify", { body: { response: loginResp } });
    assert.equal(loginVer.status, 200, JSON.stringify(loginVer.json));
    const metrics = await admin.req("GET", "/admin/metrics");
    assert.equal(metrics.status, 200, JSON.stringify(metrics.json).slice(0, 300));
    assert.equal(metrics.json.environment, "dev");
    assert.ok(metrics.json.requests_total >= 3);
    assert.ok(metrics.json.routes["/usage/:companyId"], JSON.stringify(Object.keys(metrics.json.routes)));
    assert.ok(!JSON.stringify(metrics.json).includes(MARKER));
    assert.ok(!JSON.stringify(metrics.json).includes(a.keys.owner));
    assert.ok(!api.log().includes(MARKER), "marker secret leaked into server log");
  } finally {
    await api.stop();
  }
});
