/**
 * Economy integration contract (MASTER section 12): the tenant-isolation
 * refusals the published contract in docs/economy-integration-contracts.md
 * promises. Metering reads/init and billing checkout previously accepted
 * any authenticated caller for any company; they now refuse a foreign
 * tenant by name (403 tenant_mismatch, the /usage shape) while the owner
 * and an operator pass. Billing config stays a plain authenticated read.
 * Prices are user-owned and untouched — this suite asserts shape only.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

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
  return { slug, keys, c };
}

test("economy contract: metering summary/history/init are tenant-isolated; operator passes; unknown company named", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Economy Co");
    const b = await companyAt(api.root, api.origin, "Beta Economy Co");
    const ownInit = await a.c.req("POST", `/metering/init/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(ownInit.status, 200, JSON.stringify(ownInit.json));
    assert.equal(ownInit.json.companyId, a.slug);

    const foreignSummary = await b.c.req("GET", `/metering/${a.slug}`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(foreignSummary.status, 403);
    assert.equal(foreignSummary.json.code, "tenant_mismatch");

    const foreignHistory = await b.c.req("GET", `/metering/${a.slug}/history`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(foreignHistory.status, 403);
    assert.equal(foreignHistory.json.code, "tenant_mismatch");

    const foreignInit = await b.c.req("POST", `/metering/init/${a.slug}`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(foreignInit.status, 403);
    assert.equal(foreignInit.json.code, "tenant_mismatch");

    const ownSummary = await a.c.req("GET", `/metering/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(ownSummary.status, 200, JSON.stringify(ownSummary.json));
    assert.equal(ownSummary.json.companyId, a.slug);
    assert.equal(typeof ownSummary.json.balance, "number");

    const operator = await b.c.req("GET", `/metering/${a.slug}`, { headers: { "x-api-key": api.operatorKey } });
    assert.equal(operator.status, 200, JSON.stringify(operator.json));

    const unknownInit = await b.c.req("POST", "/metering/init/no-such-company", { headers: { "x-api-key": api.operatorKey } });
    assert.equal(unknownInit.status, 404, JSON.stringify(unknownInit.json));

    const unauth = await client(api.origin).req("GET", `/metering/${a.slug}`);
    assert.equal(unauth.status, 401);
  } finally {
    await api.stop();
  }
});

test("economy contract: billing checkout refuses a foreign companyId by name before any Stripe call", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Billing Co");
    const b = await companyAt(api.root, api.origin, "Beta Billing Co");
    const foreign = await b.c.req("POST", "/billing/checkout", {
      headers: { "x-api-key": b.keys.owner },
      body: { companyId: a.slug, priceId: "price_pack_spark" },
    });
    assert.equal(foreign.status, 403, JSON.stringify(foreign.json));
    assert.equal(foreign.json.code, "tenant_mismatch");

    const own = await a.c.req("POST", "/billing/checkout", {
      headers: { "x-api-key": a.keys.owner },
      body: { companyId: a.slug, priceId: "price_pack_spark" },
    });
    // No Stripe key in the harness: the named not-configured shape, never a tenant refusal.
    assert.equal(own.status, 200, JSON.stringify(own.json));
    assert.equal(own.json.ok, false);
    assert.match(own.json.error, /not configured/i);

    const cfg = await a.c.req("GET", "/billing/config", { headers: { "x-api-key": a.keys.owner } });
    assert.equal(cfg.status, 200, JSON.stringify(cfg.json).slice(0, 300));
    assert.ok(cfg.json.tiers && typeof cfg.json.tiers === "object");
    assert.ok(Array.isArray(cfg.json.packs));
  } finally {
    await api.stop();
  }
});
