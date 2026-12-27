import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, unlinkSync, rmdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { registerDraftImportRoute } = require("../dist/routes/draftImport.js");

const payload = {
  business_name: "NostLink",
  contact_email: "swibe.techgnosis@gmail.com",
  public_domain: null,
  monthly_lean_amount: 299,
};
const field_provenance = {
  business_name: { value: "NostLink", status: "PROPOSED", source_ref: "fixture#identity", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.9 },
  contact_email: { value: "swibe.techgnosis@gmail.com", status: "PROPOSED", source_ref: "fixture#contact", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.9 },
  public_domain: { value: null, status: "UNKNOWN", source_ref: "fixture#domain", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0, reason: "domain parked" },
  monthly_lean_amount: { value: 299, status: "PROPOSED", source_ref: "fixture#locked-decisions", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.9, notes: "internal-only; currency remains unknown" },
};

function makeApp(root) {
  const app = Fastify();
  const auths = {
    self: { companyId: "nostlink", level: "owner", via: "key" },
    other: { companyId: "otherco", level: "owner", via: "key" },
    staff: { companyId: "nostlink", level: "company", via: "key" },
  };
  const fakeAuth = async (request, reply) => {
    const token = request.headers["x-test-auth"];
    if (!token || !auths[token]) return reply.code(401).send({ ok: false, error: "test auth required" });
    request.testAuth = auths[token];
  };
  registerDraftImportRoute(app, {
    companiesRoot: root,
    preHandler: fakeAuth,
    authFor: request => request.testAuth,
    portfolioFor: () => [],
  });
  return app;
}

test("Fastify route enforces fake tenant auth and imports NostLink-shaped provenance into temp portfolio", async () => {
  const root = mkdtempSync(join(tmpdir(), "nostlink-import-route-"));
  const app = makeApp(root);
  try {
    const body = { source_markdown: "# NostLink CARD DRAFT\nInternal only.", canonical_payload: payload, field_provenance };
    const unauth = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", payload: body });
    assert.equal(unauth.statusCode, 401);
    const crossTenant = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "other" }, payload: body });
    assert.equal(crossTenant.statusCode, 403);
    const nonOwner = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "staff" }, payload: body });
    assert.equal(nonOwner.statusCode, 403);

    const first = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "self" }, payload: body });
    assert.equal(first.statusCode, 201, first.body);
    const card = first.json().card;
    assert.equal(card.version, 1);
    assert.equal(card.previous_version, null);
    assert.equal(card.previous_hash, null);
    assert.equal(card.canonical_payload.public_domain, null);
    assert.equal(card.field_provenance.public_domain.status, "UNKNOWN");
    assert.ok(card.record_hash);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "nostlink", "card.json"), "utf8")), card);

    const repeat = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "self" }, payload: body });
    assert.equal(repeat.statusCode, 200);
    assert.equal(repeat.json().card.version, 1);
    assert.equal(repeat.json().card.record_hash, card.record_hash);

    const lock = join(root, "nostlink", ".draft-import.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "simulated crashed pid\n");
    const blocked = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "self" }, payload: body });
    assert.equal(blocked.statusCode, 409);
    assert.equal(JSON.parse(readFileSync(join(root, "nostlink", "card.json"), "utf8")).record_hash, card.record_hash);

    // Simulate an operator recovering this isolated stale lock only.
    unlinkSync(join(lock, "owner"));
    rmdirSync(lock);
    const recovered = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "self" }, payload: body });
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.json().card.record_hash, card.record_hash);
  } finally {
    await app.close();
  }
});

test("Fastify route rejects mismatched field provenance without creating a card", async () => {
  const root = mkdtempSync(join(tmpdir(), "nostlink-import-invalid-"));
  const app = makeApp(root);
  try {
    const body = {
      source_markdown: "# NostLink CARD DRAFT\nInternal only.",
      canonical_payload: payload,
      field_provenance: {
        ...field_provenance,
        public_domain: { ...field_provenance.public_domain, status: "PROPOSED" },
      },
    };
    const response = await app.inject({ method: "POST", url: "/companies/nostlink/card/import-draft", headers: { "x-test-auth": "self" }, payload: body });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /null fields must have UNKNOWN status/);
    assert.equal(existsSync(join(root, "nostlink", "card.json")), false);
  } finally {
    await app.close();
  }
});
