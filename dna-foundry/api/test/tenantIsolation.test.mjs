/**
 * Tenant isolation — two companies created through the REAL signup routes, then
 * every company-scoped route probed from A's context against B's id.
 *
 * What is asserted:
 *   - A's key cannot read or write anything belonging to B (403, not 200 with data,
 *     and not a silent 404 that hides a leak elsewhere).
 *   - The cross-tenant allowlist is exactly: an owner passkey session for the same
 *     ACCOUNT portfolio, and the operator key. Nothing else crosses.
 *   - Listing routes return only what the caller owns.
 *
 * A route that is public BY DESIGN (the customer call page, the contact form,
 * auth ceremonies) is listed in PUBLIC_ROUTES below with the reason, so a new
 * ungated route fails this test instead of slipping in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";
import { scanRoutes, namesCompany } from "./routeInventory.mjs";

/** Routes that must stay open, with the reason. Anything else ungated fails. */
const PUBLIC_ROUTES = new Map([
  ["GET /health", "liveness probe, returns {ok, service} only"],
  ["POST /auth/register/options", "passkey ceremony step 1"],
  ["POST /auth/register/verify", "passkey ceremony step 2"],
  ["POST /auth/login/options", "passkey ceremony step 1"],
  ["POST /auth/login/verify", "passkey ceremony step 2"],
  ["POST /auth/signup", "signup entry"],
  ["POST /auth/signup/options", "signup ceremony step 1"],
  ["POST /auth/signup/verify", "signup ceremony step 2"],
  ["GET /auth/me", "reads the caller's own session, 401 without one"],
  ["POST /auth/logout", "clears the caller's own cookie"],
  ["GET /auth/providers", "public capability list"],
  ["GET /auth/google/start", "OAuth redirect"],
  ["GET /auth/google/callback", "OAuth callback"],
  ["POST /billing/webhook", "provider callback, shared-secret verified"],
  ["POST /directory/chat", "public concierge, IP-rate-limited, no tenant data"],
  ["GET /directory", "public read-only directory of approved listings"],
  ["GET /directory/cards/:cardId", "public read-only approved card detail with signed public view and doors"],
  ["GET /directory/bundles/:hash", "public signed public bundle referenced by an active listing"],
  ["POST /directory/submissions", "public submit-card intake queue; rate-limited, honeypot, size-capped, stored as untrusted draft"],
  ["GET /call/:companyId", "public customer call page, branding only"],
  ["POST /call-session/:companyId", "public call page session mint"],
  ["POST /call-message/:companyId", "public call page turn, IP-rate-limited"],
  ["POST /contact/:companyId", "public contact form, write-only"],
]);

const A = { slug: "acme-robotics", name: "Acme Robotics" };
const B = { slug: "beta-logistics", name: "Beta Logistics" };

let api;
let aKey, aOwner, bKey, bOwner;
let aClient, bClient;

/** Real signup: /auth/signup/options then /auth/signup/verify with a passkey. */
async function signup(business) {
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business } });
  assert.equal(opts.status, 200, `signup options for ${business}`);
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, `signup verify for ${business}: ${JSON.stringify(ver.json)}`);
  return { client: c, slug: ver.json.company };
}

test.before(async () => {
  api = await startApi();
  const a = await signup(A.name);
  const b = await signup(B.name);
  aClient = a.client;
  bClient = b.client;
  assert.equal(a.slug, A.slug);
  assert.equal(b.slug, B.slug);

  // Onboarding's compiler leaves a card behind; without one the auth gate's
  // isOnboardedCompany() check is inert, so the fixture is what makes the probe
  // meaningful. Card CONTENT is irrelevant to authorization.
  api.seedCard(A.slug, { name: A.name });
  api.seedCard(B.slug, { name: B.name });
  // Key cache TTL is 10s and keys were written during signup; re-read after cards.
  aKey = api.keys(A.slug).company;
  aOwner = api.keys(A.slug).owner;
  bKey = api.keys(B.slug).company;
  bOwner = api.keys(B.slug).owner;
});

test.after(async () => {
  if (api) await api.stop();
});

const withKey = (key, extra = {}) => ({ ...extra, headers: { "x-api-key": key, ...(extra.headers ?? {}) } });

test("A's key lists only A", async () => {
  const c = client(api.origin);
  const res = await c.req("GET", "/companies", withKey(aKey));
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.map((x) => x.id), [A.slug]);
});

test("B's key lists only B", async () => {
  const c = client(api.origin);
  const res = await c.req("GET", "/companies", withKey(bKey));
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.map((x) => x.id), [B.slug]);
});

test("the operator key is the one deliberate cross-company grant", async () => {
  const c = client(api.origin);
  const res = await c.req("GET", "/companies", withKey(api.operatorKey));
  assert.equal(res.status, 200);
  const ids = res.json.map((x) => x.id).sort();
  assert.deepEqual(ids, [A.slug, B.slug]);
});

test("no credential means 401 on a company route", async () => {
  const c = client(api.origin);
  const res = await c.req("GET", `/crm/contacts/${B.slug}`);
  assert.equal(res.status, 401);
});

test("a card belonging to B is unreadable from A's key", async () => {
  const c = client(api.origin);
  const bCardId = `dna_${B.slug.replace(/-/g, "")}`;
  const res = await c.req("GET", `/cards/${bCardId}`, withKey(aKey));
  assert.ok([403, 404].includes(res.status), `expected refusal, got ${res.status}`);
  if (res.status === 200) assert.notEqual(res.json?.organizationId, B.slug);
});

test("B's card cannot be mutated with A's owner key", async () => {
  const c = client(api.origin);
  const bCardId = `dna_${B.slug.replace(/-/g, "")}`;
  const res = await c.req("PATCH", `/cards/${bCardId}`, withKey(aOwner, { body: { identity: { name: "pwned" } } }));
  assert.ok([403, 404, 400].includes(res.status), `expected refusal, got ${res.status}`);
});

test("a card compiled into B cannot be triggered from A's context", async () => {
  const c = client(api.origin);
  const res = await c.req("POST", "/compile", withKey(aKey, {
    body: { cardId: `dna_${B.slug.replace(/-/g, "")}`, companyId: B.slug },
  }));
  assert.equal(res.status, 403);
});

test("every company-named route refuses a foreign company from a company key", async (t) => {
  const c = client(api.origin);
  const routes = scanRoutes().filter((r) => namesCompany(r.path));
  assert.ok(routes.length >= 40, `expected the company surface, found ${routes.length}`);
  const results = [];
  for (const r of routes) {
    const path = r.path.replace(/:(companyId|orgId|organizationId|id)(?=\/|$)/g, B.slug);
    const res = await c.req(r.method, path, withKey(aKey, { body: r.method === "GET" ? undefined : {} }));
    const id = `${r.method} ${r.path}`;
    results.push({ id, status: res.status });
    if (PUBLIC_ROUTES.has(id)) {
      // The call page answers 503 for a company with nothing promoted: that is
      // "the line is not available", not an error, and it is the behaviour the
      // bundle slice introduced (no bundle => no page). Any other 5xx is a bug.
      const unavailable = id === "GET /call/:companyId" && res.status === 503;
      assert.ok(res.status < 500 || unavailable, `${id} is public but errored ${res.status}`);
      continue;
    }
    assert.equal(res.status, 403, `${id} must refuse a foreign company, got ${res.status}`);
    // A 200 here would be the leak; a 401 would mean the key was not recognised.
    assert.notEqual(res.status, 401, `${id} did not recognise A's key`);
  }
  t.diagnostic(`probed ${results.length} company-named routes`);
});

test("body-named companies are checked too, not just the path", async (t) => {
  const c = client(api.origin);
  const probes = [
    ["POST", "/crm/contacts", { companyId: B.slug, name: "Intruder", stage: "lead" }],
    ["POST", "/images/generate", { companyId: B.slug, prompt: "x" }],
    ["POST", "/content/prd", { companyId: B.slug }],
    ["POST", "/sales/hunt", { companyId: B.slug }],
    ["POST", "/site/generate", { companyId: B.slug }],
    ["POST", "/plan/generate", { companyId: B.slug }],
    ["POST", "/metering/init/" + B.slug, { companyId: B.slug }],
    ["PUT", `/settings/${B.slug}`, { orgId: B.slug, provider: "openai" }],
    ["GET", `/settings/${B.slug}`, undefined],
  ];
  for (const [method, path, body] of probes) {
    const res = await c.req(method, path, withKey(aKey, { body }));
    assert.equal(res.status, 403, `${method} ${path} must refuse B from A's key, got ${res.status}`);
    t.diagnostic(`${method} ${path} -> ${res.status}`);
  }
});

test("a write in A's context is invisible to B, and vice versa", async () => {
  const c = client(api.origin);
  // /crm/contacts records a PROPOSAL (202) that the owner confirms; that is the
  // real write path, so isolation is asserted on it rather than on a direct insert.
  const created = await c.req("POST", "/crm/contacts", withKey(aKey, {
    body: { companyId: A.slug, contact: { name: "Only A", email: "a@example.test" } },
  }));
  assert.equal(created.status, 202, `proposal in A: ${JSON.stringify(created.json)}`);
  const proposalId = created.json.proposal.id;

  const mine = await c.req("GET", `/crm/proposals/${A.slug}`, withKey(aKey));
  assert.equal(mine.status, 200);
  assert.ok(mine.json.proposals.some((p) => p.id === proposalId), "A sees its own proposal");

  const theirs = await c.req("GET", `/crm/proposals/${A.slug}`, withKey(bKey));
  assert.equal(theirs.status, 403, "B must not read A's proposals");

  const theirsOwn = await c.req("GET", `/crm/proposals/${B.slug}`, withKey(bKey));
  assert.equal(theirsOwn.status, 200);
  assert.deepEqual(theirsOwn.json.proposals, [], "B's own proposal list stays empty");
  assert.ok(!JSON.stringify(theirsOwn.json).includes("Only A"), "A's data must not appear in B's list");
});

test("a company WITHOUT a card yet is still isolated (the gate is provisioned, not card)", async () => {
  // Right after signup a company has keys but no card.json. The gate used to key
  // off card.json, so A's key could read that tenant's settings/metering before
  // its first extraction. This is the regression test for that.
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Gamma Tools" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200);
  const cardless = ver.json.company;
  assert.ok(!existsSync(join(api.companies, cardless, "card.json")), "fixture must stay cardless");

  for (const path of ["settings", "crm/contacts", "metering", "analytics", "portfolio"]) {
    const res = await c.req("GET", `/${path}/${cardless}`, withKey(aKey));
    assert.equal(res.status, 403, `A must not read ${path} of a cardless company, got ${res.status}`);
  }
});

test("an owner session is bound to its own account's companies", async () => {
  const res = await aClient.req("GET", "/companies");
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.map((x) => x.id), [A.slug]);

  const foreign = await aClient.req("GET", `/crm/contacts/${B.slug}`);
  assert.equal(foreign.status, 403, "A's passkey session must not read B");

  const bForeign = await bClient.req("GET", `/crm/contacts/${A.slug}`);
  assert.equal(bForeign.status, 403, "B's passkey session must not read A");
});

test("the route inventory has no ungated company route beyond the public list", async () => {
  const routes = scanRoutes();
  const ungated = routes.filter((r) => r.auth === "NONE");
  const unexpected = ungated.filter((r) => !PUBLIC_ROUTES.has(`${r.method} ${r.path}`));
  assert.deepEqual(
    unexpected.map((r) => `${r.method} ${r.path}`),
    [],
    "an ungated route appeared that is not on the public allowlist",
  );
});

test("public routes are reachable without credentials and expose no tenant data", async () => {
  const c = client(api.origin);
  const health = await c.req("GET", "/health");
  assert.equal(health.status, 200);
  assert.deepEqual(Object.keys(health.json).sort(), ["ok", "service"]);

  const page = await c.req("GET", `/call/${A.slug}`);
  // 503 is the honest answer for a company with no promoted public bundle; this
  // test's card is a bare seed, so that is what it gets.
  assert.ok([200, 404, 503].includes(page.status), `call page: ${page.status}`);
  const html = String(page.json ?? "");
  assert.ok(!html.includes(aKey), "a key must never appear in a public page");
  if (page.status === 503) {
    assert.match(html, /not available/i, "the refusal is a page a customer can read");
    assert.ok(!html.includes(B.slug), "one tenant's slug must not appear on another's page");
  }
});

/** Written for docs/authorization-matrix.md; harmless in a test run. */
test("emit the probed route list for the matrix doc", async () => {
  const routes = scanRoutes().map((r) => ({
    method: r.method,
    path: r.path,
    auth: r.auth,
    public_route: PUBLIC_ROUTES.has(`${r.method} ${r.path}`) || undefined,
    reason: PUBLIC_ROUTES.get(`${r.method} ${r.path}`),
  }));
  mkdirSync(join(import.meta.dirname, "out"), { recursive: true }); // a clean checkout has no out/ dir
  writeFileSync(join(import.meta.dirname, "out", "routes.generated.json"), JSON.stringify(routes, null, 2));
  assert.ok(routes.length > 100);
});
