/**
 * The public call page, and the durability of the caller allowance.
 *
 * Both tests here fail on the response body / on a SECOND process, deliberately:
 * asserting on a helper would pass while the page still rendered a private field
 * from a card, and an in-memory cap looks fine until the service restarts.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

// Short numeric needles are deliberately absent: "62" and "3.2" collide with CSS
// values and viewport numbers, so they would fail for the wrong reason. The
// compiler's own leak guard uses the same 8-character floor.
const PRIVATE_VALUES = [
  "Tony Santino", // owner name
  "(732) 555-0199", // owner phone (public phone is different on purpose)
  "tony@example.test", // owner email
  "41250", // monthly revenue
  "dough costs rose in March", // internal note on an offering
  "never below 18 percent margin", // discount floor
  "looking to sell in 2027", // insight
  "Marco", // staff name
  "The last family pizzeria in Parlin", // strategy positioning
];

const CARD = {
  id: "dna_callpage01",
  organizationId: "callco",
  format: "business-card/0.2",
  version: 1,
  identity: {
    name: "Callco Pizza",
    tagline: "Family owned since 1970",
    phone: "(732) 721-3163",
    location: "12 Main St, Parlin NJ",
  },
  voice: { tone: ["warm"] },
  offerings: [{ name: "Classic Cheese Pizza", price: 18.5, cost: 3.2, margin_pct: 62, internal_note: "dough costs rose in March" }],
  operations: { hours: "Mon-Fri 11am-9pm", channels: ["phone"], financials: { monthly_revenue: 41250 } },
  policies: [{ topic: "Refunds", rule: "ask-human" }],
  strategy: { positioning: "The last family pizzeria in Parlin" },
  insights: [{ text: "Owner works 70 hours a week and is looking to sell in 2027" }],
  internal_policy: { discount_floor: "never below 18 percent margin" },
  owner: { name: "Tony Santino", phone: "(732) 555-0199", email: "tony@example.test" },
  staff: { count: 7, names: ["Marco", "Lena"] },
  field_provenance: { "identity.name": { sources: ["index"], confidence: 0.85 } },
};

/** Sign up a company and leave a card on disk. */
async function company(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  writeFileSync(join(root, "companies", slug, "card.json"), JSON.stringify({ ...CARD, organizationId: slug }, null, 2));
  return { slug, keys, c };
}

test("the call page renders only the public projection, never a card field", async () => {
  const api = await startApi({ HELIX_CALL_SPEND_CAP_USD: "0.001" });
  try {
    const co = await company(api.root, api.origin, "Callco Pizza");
    const headers = { "x-api-key": co.keys.company, "x-owner-key": co.keys.owner };

    // 1. Nothing promoted yet: a friendly page, not an error and not branding.
    const bare = await co.c.req("GET", `/call/${co.slug}`);
    const unavailable = String(bare.json ?? "");
    assert.equal(bare.status, 503);
    assert.match(unavailable, /This line is not available/i);
    assert.ok(!unavailable.includes("Callco Pizza"), "no branding without a bundle");
    for (const secret of PRIVATE_VALUES) assert.ok(!unavailable.includes(secret));

    // 2. Promoted: the page shows the whitelisted facts.
    const promoted = await co.c.req("POST", `/companies/${co.slug}/bundle/promote`, {
      headers,
      body: { approve: true },
    });
    assert.equal(promoted.status, 201);

    const page = await co.c.req("GET", `/call/${co.slug}`, { headers });
    assert.equal(page.status, 200);
    const html = String(page.json ?? "");
    assert.match(html, /Callco Pizza/);
    assert.match(html, /Family owned since 1970/);
    assert.match(html, /Mon-Fri 11am-9pm/);
    assert.match(html, /732\) 721-3163/);
    assert.match(html, /Classic Cheese Pizza/);

    // 3. THE LEAK TEST: the body an anonymous visitor receives must not contain a
    //    private value from the card, whatever the template does with it.
    for (const secret of PRIVATE_VALUES) {
      assert.ok(!html.includes(secret), `private value on the public page: ${secret}`);
    }
    for (const key of ["strategy", "insights", "internal_policy", "owner", "staff", "financials", "field_provenance"]) {
      assert.ok(!html.includes(key), `private field name on the public page: ${key}`);
    }

    // 4. A tampered bundle takes the page down instead of serving it unverified.
    const bundleFile = join(api.root, "companies", co.slug, "public", "bundle.json");
    const tampered = JSON.parse(readFileSync(bundleFile, "utf8"));
    tampered.sections.identity.name = "Callco Pizza (tampered)";
    writeFileSync(bundleFile, JSON.stringify(tampered));
    const after = await co.c.req("GET", `/call/${co.slug}`);
    assert.equal(after.status, 503);
    assert.match(String(after.json ?? ""), /not available/i);

    // 5. The page's own script closes the conversation politely on 503/429 rather
    //    than printing a raw error at the customer.
    const still = await co.c.req("POST", `/companies/${co.slug}/bundle/promote`, {
      headers,
      body: { approve: true },
    });
    assert.equal(still.status, 201);
    const good = await co.c.req("GET", `/call/${co.slug}`, { headers });
    const goodHtml = String(good.json ?? "");
    assert.match(goodHtml, /Callco Pizza/);
    assert.match(goodHtml, /endTextAssistant/);
    assert.ok(!/statusText\.textContent = 'Error'/.test(goodHtml));
  } finally {
    await api.stop();
  }
});

test("the caller allowance survives a restart and a reconnect", async () => {
  // Same root, two processes: the second one is what the service looks like after
  // a deploy or a crash. If the cap were in memory, it would be gone here.
  const first = await startApi({ HELIX_CALL_SPEND_CAP_USD: "0.001" });
  let slug;
  let keys;
  try {
    const co = await company(first.root, first.origin, "Restart Pizza");
    slug = co.slug;
    keys = co.keys;
    const headers = { "x-api-key": keys.company, "x-owner-key": keys.owner };
    const promoted = await co.c.req("POST", `/companies/${slug}/bundle/promote`, { headers, body: { approve: true } });
    assert.equal(promoted.status, 201);

    const authH = { "x-api-key": keys.company };
    const session = await co.c.req("POST", `/call-session/${slug}`, { headers: authH });
    assert.equal(session.status, 200, JSON.stringify(session.json));
    const turn = await co.c.req("POST", `/call-message/${slug}`, {
      headers: authH,
      body: { sessionId: session.json.sessionId, message: "are you open?" },
    });
    assert.equal(turn.status, 200, JSON.stringify(turn.json));

    // The record is on disk, not in the process we are about to kill.
    const dir = join(first.root, "companies", slug, "call-budget");
    assert.equal(readdirSync(dir).length, 1);
    const onDisk = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"));
    assert.ok(onDisk.spentUsd > 0);
    assert.equal(onDisk.turns, 1);
  } finally {
    await first.stop();
  }

  const second = await startApi({ HELIX_CALL_SPEND_CAP_USD: "0.001", HELIX_TEST_ROOT: first.root });
  try {
    const c = client(second.origin);
    // Same caller (same address), same company, brand new process.
    const context = await c.req("POST", `/call-session/${slug}`, { headers: { "x-api-key": keys.company } });
    assert.equal(context.status, 429, "the allowance must survive the restart");
    assert.equal(context.json.error, "call_session_cap_reached");
    assert.ok(context.json.spent_usd >= 0.001);

    // A message with no credential is refused at the gate (401) before any
    // provider call; with the company credential the durable cap still bites (429).
    const anon = await c.req("POST", `/call-message/${slug}`, { body: { message: "hello again" } });
    assert.equal(anon.status, 401);
    const turn = await c.req("POST", `/call-message/${slug}`, { headers: { "x-api-key": keys.company }, body: { message: "hello again" } });
    assert.equal(turn.status, 429);

    // The bundle itself also survived: the page still serves (from disk, verified).
    const page = await c.req("GET", `/call/${slug}`, { headers: { "x-api-key": keys.company } });
    assert.equal(page.status, 200);
  } finally {
    await second.stop();
  }
});
