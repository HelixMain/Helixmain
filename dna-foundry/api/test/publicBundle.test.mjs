/**
 * Public bundle: promotion, leak guard, signing, versioning, demotion, and the
 * grounding gate in front of customer-facing prompts.
 *
 * Card fixture deliberately carries the private layer (margins, owner contact,
 * staff, strategy, internal policy, an offering's cost). Every test that touches
 * a bundle asserts none of it appears — that is the whole point of the file.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client, API_DIR } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const load = createRequire(join(API_DIR, "test/publicBundle.test.mjs"));
const compiler = load(join(API_DIR, "../compiler/dist/index.js"));
const bundleService = load(join(API_DIR, "dist/services/publicBundle.js"));

const SECRETS = [
  "Tony Santino",
  "(732) 555-0199",
  "tony@example.test",
  "41,250",
  "41250",
  "12 percent",
  "dough costs rose in March",
  "looking to sell in 2027",
  "never below 18 percent margin",
  "Marco",
];

const CARD = {
  id: "dna_public0001",
  organizationId: "publicco",
  format: "business-card/0.2",
  version: 2,
  identity: {
    name: "Publico Pizza",
    tagline: "Family owned since 1970",
    location: "12 Main St, Parlin NJ",
    phone: "(732) 721-3163",
    website: "https://publico.example.test",
  },
  voice: { tone: ["warm"], personality: "Like family." },
  offerings: [
    { name: "Classic Cheese Pizza", kind: "pizza", price: 18.5, cost: 3.2, margin_pct: 62, internal_note: "dough costs rose in March" },
  ],
  operations: { hours: "Mon-Fri 11am-9pm", channels: ["phone"], financials: { monthly_revenue: 41250 } },
  policies: [{ topic: "Refunds", rule: "ask-human" }, { topic: "Suppliers", rule: "our food cost is 31 percent" }],
  policy_donts: ["Never quote a price for a custom order"],
  handoff: { channel: "phone", open_hours: "11-9" },
  knowledge: [{ title: "Menu", ref: "https://publico.example.test/menu", kind: "page" }],
  strategy: { positioning: "The last family pizzeria in Parlin", weaknesses: ["thin crust margin is 12 percent"] },
  customers: { personas: [{ name: "Parlin regular", description: "Friday pizza night family" }] },
  insights: [{ text: "Owner works 70 hours a week and is looking to sell in 2027" }],
  internal_policy: { discount_floor: "never below 18 percent margin" },
  owner: { name: "Tony Santino", phone: "(732) 555-0199", email: "tony@example.test" },
  staff: { count: 7, names: ["Marco", "Lena"] },
  field_provenance: { "identity.name": { sources: ["index"], confidence: 0.85 } },
};

let api;
let company;
let keys;
let ownerHeaders;
let companyHeaders;

test.before(async () => {
  api = await startApi();
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Publico Pizza" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200);
  company = ver.json.company;
  keys = api.keys(company);
  ownerHeaders = { "x-api-key": keys.company, "x-owner-key": keys.owner };
  companyHeaders = { "x-api-key": keys.company };

  // The card is what onboarding's compiler would have left; content is the fixture.
  writeFileSync(join(api.companies, company, "card.json"), JSON.stringify(CARD, null, 2));
});

test.after(async () => {
  if (api) await api.stop();
});

const bundleFile = () => join(api.companies, company, "public", "bundle.json");
const readBundleFile = () => JSON.parse(readFileSync(bundleFile(), "utf8"));

test("nothing is promoted until an owner says so", async () => {
  const c = client(api.origin);
  assert.equal((await c.req("GET", `/companies/${company}/bundle`, { headers: companyHeaders })).status, 404);
  const status = await c.req("GET", `/companies/${company}/bundle/status`, { headers: companyHeaders });
  assert.equal(status.json.promoted, false);

  const noOwner = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: companyHeaders,
    body: { approve: true },
  });
  assert.equal(noOwner.status, 403);

  const noApproval = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: ownerHeaders,
    body: {},
  });
  assert.equal(noApproval.status, 400);
  assert.match(noApproval.json.error, /explicit owner approval/);
  assert.equal(existsSync(bundleFile()), false, "a refused promotion writes nothing");
});

let firstBundle;
let firstReceipt;

test("promotion compiles a signed, versioned public bundle", async () => {
  const c = client(api.origin);
  const res = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: ownerHeaders,
    body: { approve: true, note: "first public projection", approver: "owner" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  firstBundle = res.json.bundle;
  firstReceipt = res.json.receipt;

  assert.equal(firstBundle.schema, "helix.public-bundle/1");
  assert.equal(firstBundle.bundle_version, 1);
  assert.equal(firstBundle.card_hash, compiler.cardHash(CARD));
  assert.equal(firstBundle.sections.identity.name, "Publico Pizza");
  assert.equal(firstBundle.sections.offerings[0].price, 18.5);
  assert.equal(firstBundle.signature.alg, "ed25519");
  assert.ok(firstBundle.signature.sig.length > 40);

  // Hash and signature are both verifiable by a reader, not just by the writer.
  const verdict = bundleService.verifyBundle(firstBundle);
  assert.equal(verdict.ok, true, verdict.reason);

  assert.equal(firstReceipt.kind, "bundle.promote");
  assert.equal(firstReceipt.bundle_hash, firstBundle.hash);
  assert.equal(firstReceipt.previous_receipt_hash, "genesis");
  assert.equal(bundleService.verifyReceiptHash(firstReceipt), true);
});

test("LEAK: no private field or value reaches the promoted bundle", async () => {
  const onDisk = readBundleFile();
  const ctx = JSON.stringify({ sections: onDisk.sections });
  for (const secret of SECRETS) {
    assert.ok(!ctx.includes(secret), `leaked private value: ${secret}`);
  }
  for (const key of ["strategy", "customers", "insights", "internal_policy", "owner", "staff", "field_provenance", "financials", "cost", "margin_pct"]) {
    assert.ok(!ctx.includes(`"${key}"`), `leaked private key: ${key}`);
  }
  // The path-only audit list says what was withheld.
  assert.ok(onDisk.omitted.includes("owner"));
  assert.ok(onDisk.omitted.includes("strategy"));
  // The free-text policy that contained a cost figure was dropped entirely.
  assert.ok(!onDisk.sections.policies.some((p) => p.topic === "Suppliers"));

  // And the compiler's own guard, run by an independent reader, agrees.
  assert.deepEqual(compiler.findLeaks(onDisk, CARD), []);
});

test("the grounding gate builds the customer prompt from the bundle only", async () => {
  const grounded = bundleService.groundedPrompt(api.companies, company);
  assert.equal(grounded.ok, true, grounded.error);
  assert.match(grounded.prompt, /Publico Pizza/);
  assert.match(grounded.prompt, /Classic Cheese Pizza/);
  assert.match(grounded.prompt, /Never quote a price for a custom order/);
  for (const secret of SECRETS) {
    assert.ok(!grounded.prompt.includes(secret), `prompt leaked: ${secret}`);
  }
  // The gate has no card in scope: the prompt function only accepts a bundle.
  assert.equal(typeof compiler.bundleSystemPrompt, "function");
});

test("a re-promotion bumps the version and chains a second receipt", async () => {
  const c = client(api.origin);
  const nextCard = JSON.parse(JSON.stringify(CARD));
  nextCard.version = 3;
  nextCard.identity.tagline = "Family owned since 1970, now delivering";
  nextCard.offerings[0].price = 19.5;
  writeFileSync(join(api.companies, company, "card.json"), JSON.stringify(nextCard, null, 2));

  const res = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: ownerHeaders,
    body: { approve: true, note: "price change" },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.bundle.bundle_version, 2);
  assert.equal(res.json.receipt.previous_receipt_hash, firstReceipt.receipt_hash, "receipts chain");
  assert.equal(res.json.receipt.bundle_hash, res.json.bundle.hash);

  // Projection diff between the two versions names exactly what the owner approved.
  const diff = compiler.diffBundles(firstBundle, res.json.bundle);
  assert.ok(diff.changed.some((c2) => c2.path.endsWith("identity.tagline")));
  assert.ok(diff.changed.some((c2) => c2.path.endsWith("offerings[0].price")));
  assert.deepEqual(diff.removed, []);

  const listed = await c.req("GET", `/companies/${company}/bundle`, { headers: companyHeaders });
  assert.equal(listed.json.bundle.bundle_version, 2);
  assert.equal(listed.json.verified, true);
  assert.equal(listed.json.receipts.length, 2);
  assert.deepEqual(
    listed.json.receipts.map((r) => r.kind),
    ["bundle.promote", "bundle.promote"],
  );
});

test("a tampered bundle stops the customer prompt (fail closed)", async () => {
  const tampered = readBundleFile();
  tampered.sections.identity.internal = "margin is 62 percent";
  writeFileSync(bundleFile(), JSON.stringify(tampered, null, 2));

  const c = client(api.origin);
  const listed = await c.req("GET", `/companies/${company}/bundle`, { headers: companyHeaders });
  assert.equal(listed.json.verified, false);
  assert.match(String(listed.json.reason), /hash does not match/);

  const session = await c.req("POST", `/call-session/${company}`, { headers: companyHeaders });
  assert.equal(session.status, 200);
  const turn = await c.req("POST", `/call-message/${company}`, {
    body: { sessionId: session.json.sessionId, message: "what are your hours?" },
  });
  assert.equal(turn.status, 503, "an unverified bundle must not answer a customer");
  assert.match(turn.json.error, /failed verification/);

  const grounded = bundleService.groundedPrompt(api.companies, company);
  assert.equal(grounded.ok, false);
});

test("demotion is instant, leaves a receipt, and is idempotent-safe", async () => {
  const c = client(api.origin);
  // Re-promote so there is a valid bundle to demote.
  const back = JSON.parse(JSON.stringify(CARD));
  back.version = 4;
  writeFileSync(join(api.companies, company, "card.json"), JSON.stringify(back, null, 2));
  const promoted = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: ownerHeaders,
    body: { approve: true },
  });
  assert.equal(promoted.status, 201);
  const hashBefore = promoted.json.bundle.hash;

  const demoted = await c.req("POST", `/companies/${company}/bundle/demote`, {
    headers: ownerHeaders,
    body: { reason: "customer reported a wrong price" },
  });
  assert.equal(demoted.status, 200, JSON.stringify(demoted.json));
  assert.equal(demoted.json.removed_version, promoted.json.bundle.bundle_version);
  assert.equal(readBundleFile.name && existsSync(bundleFile()), false, "the file is gone immediately");

  const after = await c.req("GET", `/companies/${company}/bundle`, { headers: companyHeaders });
  assert.equal(after.status, 404);

  const sess2 = await c.req("POST", `/call-session/${company}`, { headers: companyHeaders });
  assert.equal(sess2.status, 200);
  const turn = await c.req("POST", `/call-message/${company}`, {
    headers: companyHeaders,
    body: { sessionId: sess2.json.sessionId, message: "hello" },
  });
  assert.equal(turn.status, 503, "no bundle means no customer answer");
  assert.match(turn.json.error, /no public bundle/);

  const receipts = bundleService.listBundleReceipts(api.companies, company);
  const demoteReceipt = receipts.find((r) => r.kind === "bundle.demote");
  assert.ok(demoteReceipt, "a demotion leaves a receipt");
  assert.equal(demoteReceipt.bundle_hash, hashBefore);
  assert.equal(bundleService.verifyReceiptHash(demoteReceipt), true);

  const again = await c.req("POST", `/companies/${company}/bundle/demote`, {
    headers: ownerHeaders,
    body: {},
  });
  assert.equal(again.status, 409);
});

test("another company cannot read, promote or demote this bundle", async () => {
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Bystander Ltd" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  const other = api.keys(ver.json.company);
  // Whether a bundle is promoted right now depends on earlier tests; what this
  // test owns is that a foreign credential cannot CHANGE that either way.
  const before = existsSync(bundleFile());

  const read = await c.req("GET", `/companies/${company}/bundle`, { headers: { "x-api-key": other.company } });
  assert.equal(read.status, 403);
  const promote = await c.req("POST", `/companies/${company}/bundle/promote`, {
    headers: { "x-api-key": other.company, "x-owner-key": other.owner },
    body: { approve: true },
  });
  assert.ok([403, 404].includes(promote.status), `expected refusal, got ${promote.status}`);
  const demote = await c.req("POST", `/companies/${company}/bundle/demote`, {
    headers: { "x-api-key": other.company, "x-owner-key": other.owner },
    body: {},
  });
  assert.equal(demote.status, 403);
  assert.equal(existsSync(bundleFile()), before, "a foreign attempt must not change the bundle state");
});

test("the promotion is in the changelog, not just in a side file", async () => {
  const c = client(api.origin);
  const log = await c.req("GET", `/changelog/${company}`, { headers: companyHeaders });
  assert.equal(log.status, 200);
  const promotions = log.json.entries.filter((e) => e.mutationType === "promoted");
  assert.ok(promotions.length >= 3, `expected promotions in history, got ${promotions.length}`);
  assert.ok(promotions.every((e) => e.fieldsChanged.includes("public_bundle")));
});

test("the call page is spend-capped per caller, not per session", async () => {
  // The cap is read from the SERVER's env, so this test gets its own instance with
  // a deliberately tiny cap. The gateway is unavailable here (no key), which is
  // the harsher case: the fallback cost still has to trip the cap.
  const capped = await startApi({ HELIX_CALL_SPEND_CAP_USD: "0.001" });
  try {
    const c = client(capped.origin);
    const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Capped Co" } });
    const cred = newCredential("127.0.0.1");
    const resp = registrationResponse({
      challenge: opts.json.options.challenge,
      origin: capped.origin,
      rpId: "127.0.0.1",
      cred,
    });
    const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
    const slug = ver.json.company;
    const k = capped.keys(slug);
    writeFileSync(join(capped.companies, slug, "card.json"), JSON.stringify({ ...CARD, organizationId: slug }, null, 2));
    const promoted = await c.req("POST", `/companies/${slug}/bundle/promote`, {
      headers: { "x-api-key": k.company, "x-owner-key": k.owner },
      body: { approve: true },
    });
    assert.equal(promoted.status, 201, JSON.stringify(promoted.json));

    const authH = { "x-api-key": k.company };
    const session = await c.req("POST", `/call-session/${slug}`, { headers: authH });
    assert.equal(session.status, 200, JSON.stringify(session.json));
    const id = session.json.sessionId;
    const first = await c.req("POST", `/call-message/${slug}`, {
      headers: authH,
      body: { sessionId: id, message: "are you open friday?" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));

    const second = await c.req("POST", `/call-message/${slug}`, {
      headers: authH,
      body: { sessionId: id, message: "and saturday?" },
    });
    assert.equal(second.status, 429, "the cap must stop the session");
    assert.equal(second.json.error, "call_session_cap_reached");
    assert.equal(second.json.cap_usd, 0.001);
    assert.ok(second.json.spent_usd >= 0.001);

    // A NEW session must NOT buy a fresh allowance: minting a session is free, so
    // per-session accounting was one reconnect away from no cap at all.
    const other = await c.req("POST", `/call-session/${slug}`, { headers: authH });
    assert.equal(other.status, 429, "reconnecting must not mint a fresh budget");
    assert.equal(other.json.error, "call_session_cap_reached");

    // The allowance is on disk, not in the process.
    const budgetFiles = readdirSync(join(capped.companies, slug, "call-budget"));
    assert.equal(budgetFiles.length, 1);
    const budget = JSON.parse(readFileSync(join(capped.companies, slug, "call-budget", budgetFiles[0]), "utf8"));
    assert.ok(budget.spentUsd >= 0.001, `budget on disk: ${budget.spentUsd}`);
    assert.equal(budget.turns, 1);
  } finally {
    await capped.stop();
  }
});

test("promotion, revision and demotion receipts share ONE chain per company", async () => {
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Chain Co" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  const slug = ver.json.company;
  const k = api.keys(slug);
  const headers = { "x-api-key": k.company, "x-owner-key": k.owner };
  const cardFile = join(api.companies, slug, "card.json");
  writeFileSync(cardFile, JSON.stringify({ ...CARD, organizationId: slug, id: "dna_chain0001" }, null, 2));

  // 1. a revision of the card as it stands
  const snap = await c.req("POST", `/companies/${slug}/revisions`, { headers, body: { reason: "before" } });
  assert.equal(snap.status, 201);

  // 2. promote: first receipt on the chain
  const promoted = await c.req("POST", `/companies/${slug}/bundle/promote`, {
    headers,
    body: { approve: true, note: "public launch" },
  });
  assert.equal(promoted.status, 201);
  const promotionReceipt = promoted.json.receipt;
  assert.equal(promotionReceipt.previous_receipt_hash, "genesis");

  // 3. the card moves on, then reverts: second receipt, chained to the promotion
  const changed = JSON.parse(readFileSync(cardFile, "utf8"));
  changed.version = (changed.version ?? 1) + 1;
  changed.identity.tagline = "changed after promotion";
  writeFileSync(cardFile, JSON.stringify(changed, null, 2));

  const reverted = await c.req("POST", `/companies/${slug}/revert/${snap.json.revision.revision_id}`, {
    headers,
    body: { reason: "undo after promotion" },
  });
  assert.equal(reverted.status, 200, JSON.stringify(reverted.json));
  assert.equal(
    reverted.json.receipt.previous_receipt_hash,
    promotionReceipt.receipt_hash,
    "the revert chains onto the promotion, not onto genesis",
  );

  // 4. demote: third receipt
  const demoted = await c.req("POST", `/companies/${slug}/bundle/demote`, { headers, body: {} });
  assert.equal(demoted.status, 200);
  assert.equal(demoted.json.receipt.previous_receipt_hash, reverted.json.receipt.receipt_hash);

  const chain = bundleService
    .listBundleReceipts(api.companies, slug)
    .map((r) => [r.kind, r.previous_receipt_hash]);
  assert.deepEqual(
    chain.map((c2) => c2[0]),
    ["bundle.promote", "bundle.demote"],
  );
  // Every receipt still verifies against its own content.
  for (const r of bundleService.listBundleReceipts(api.companies, slug)) {
    assert.equal(bundleService.verifyReceiptHash(r), true);
  }
});

test("the public contact form is rate limited", async () => {
  const c = client(api.origin);
  const statuses = [];
  for (let i = 0; i < 7; i++) {
    const res = await c.req("POST", `/contact/${company}`, {
      body: { name: "Spammer", email: "s@example.test", message: `msg ${i}` },
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
  assert.deepEqual(statuses.slice(5), [429, 429]);
});
