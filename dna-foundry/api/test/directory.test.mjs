/**
 * Public directory + submit-card review acceptance (public-directory-0.2).
 *
 * Proves the anonymous path end-to-end with no login:
 *   public submit -> untrusted draft (not listed) -> internal reject/approve
 *   -> separate listing write -> public read-only listing/card/bundle
 *   -> instant demotion.
 * Plus: submitter cannot self-approve or write listing fields; tampered hash,
 * version, private-layer bundle, secret material, unknown fields are refused;
 * nulls/missing stay exact; the public surface never exposes the private layer.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client, API_DIR } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const load = createRequire(join(API_DIR, "test/directory.test.mjs"));
const compiler = load(join(API_DIR, "../compiler/dist/index.js"));

const PRIVATE_MARKERS = [
  "SECRET_STRATEGY_MARKER",
  "SECRET_CUSTOMER_MARKER",
  "SECRET_PROVENANCE_MARKER",
  "SECRET_VISUAL_MARKER",
  "SECRET_APPENDIX_MARKER",
  "SECRET_HANDOFF_MARKER",
  "SECRET_KNOWLEDGE_MARKER",
  "SECRET_POLICY_MARKER",
  "SECRET_OPERATIONS_MARKER",
];
const PRIVATE_KEYS = [
  "policies",
  "handoff",
  "knowledge",
  "field_provenance",
  "appendix",
  "strategy",
  "customers",
  "competitors",
  "insights",
  "visual",
];

function makeCard(id, version = 1) {
  const card = {
    id,
    organizationId: "acme",
    version,
    status: "draft",
    created_at: "2026-12-23T05:00:00Z",
    identity: {
      name: "Directory Test Cafe",
      tagline: "Neighbourhood coffee and toast",
      website: "https://cafe.example.test",
      phone: "+15550100",
      nonexistent_optional: undefined,
    },
    voice: { tone: ["warm", "plainspoken"] },
    offerings: [
      { name: "Filter coffee", kind: "drink", description: "House roast", price: null },
      { name: "Toast", kind: "food", price: 4, internal_margin: 73 },
    ],
    operations: {
      hours: "Mon-Fri 07:00-15:00",
      channels: ["walk-in"],
      delivery_fence: "2km",
      catering_lead_time: "24h",
      internal_ops: "SECRET_OPERATIONS_MARKER",
    },
    networks: { instagram: "https://instagram.example/cafe" },
    policies: [{ topic: "Refunds", rule: "ask-human", note: "SECRET_POLICY_MARKER" }],
    handoff: { channel: "phone", internal: "SECRET_HANDOFF_MARKER" },
    knowledge: [{ title: "SECRET_KNOWLEDGE_MARKER", ref: "menu", kind: "page" }],
    field_provenance: {
      "identity.name": {
        sources: ["owner: SECRET_PROVENANCE_MARKER"],
        confidence: 0.98,
        extractor_agent: "owner",
      },
    },
    strategy: { positioning: "SECRET_STRATEGY_MARKER" },
    customers: { personas: [{ name: "SECRET_CUSTOMER_MARKER" }] },
    visual: { logo: "SECRET_VISUAL_MARKER" },
    appendix: { internal: "SECRET_APPENDIX_MARKER" },
  };
  // Keep missing optional fields missing (undefined keys are dropped on JSON).
  delete card.identity.nonexistent_optional;
  card.acting_hash = compiler.actingHash(card);
  card.hash = compiler.cardHash(card);
  return JSON.parse(JSON.stringify(card));
}

function doorsFor(card) {
  return {
    qr: `https://directory.example/cards/${card.id}?v=${card.version}&h=${card.hash}`,
    chat: `https://directory.example/chat/${card.id}`,
    call: "tel:+15550100",
  };
}

function assertNoPrivateLeak(value, label) {
  const text = JSON.stringify(value);
  for (const key of PRIVATE_KEYS) {
    assert.ok(!text.includes(`"${key}"`), `${label} must not expose private key ${key}`);
  }
  for (const marker of PRIVATE_MARKERS) {
    assert.ok(!text.includes(marker), `${label} must not expose marker ${marker}`);
  }
}

let api;
let operatorHeaders;

test.before(async () => {
  api = await startApi({ HELIX_PUBLIC_BASE_URL: "https://directory.example" });
  operatorHeaders = { "x-api-key": api.operatorKey };
});

test.after(async () => {
  if (api) await api.stop();
});

test("anonymous submit is stored as untrusted draft, never listed", async () => {
  const c = client(api.origin);
  const card = makeCard("dna_directorydraft0001", 1);
  const res = await c.req("POST", "/directory/submissions", {
    body: { card, doors: doorsFor(card), website_url: "" },
  });
  assert.equal(res.status, 202, JSON.stringify(res.json));
  assert.equal(res.json.ok, true);
  assert.equal(res.json.state, "draft");
  assert.equal(res.json.decision, null);
  assert.equal(res.json.listed, false);
  assert.equal(res.json.trusted, false);
  assert.match(res.json.submission_id, /^sub_/);

  const stored = JSON.parse(
    readFileSync(join(api.companies, "_directory", "submissions", `${res.json.submission_id}.json`), "utf8"),
  );
  assert.equal(stored.format, "card-submission/0.2");
  assert.equal(stored.state, "draft");
  assert.equal(stored.decision, null);
  assert.equal(stored.card.offerings[0].price, null, "null price stays null");
  assert.equal("nonexistent_optional" in stored.card.identity, false, "missing stays missing");
  assert.equal(stored.public_bundle.format, "card-public-bundle/0.2");
  assert.equal(compiler.validatePublicBundle(stored.public_bundle).ok, true);
  assert.equal(compiler.verifyPublicBundleSignature(stored.public_bundle), true);

  // Public reads never expose a draft.
  const list = await c.req("GET", "/directory");
  assert.equal(list.status, 200);
  assert.equal(list.json.count, 0);
  const detail = await c.req("GET", `/directory/cards/${card.id}`);
  assert.equal(detail.status, 404);
});

test("review queue and writes are internal only", async () => {
  const anon = client(api.origin);
  const queue = await anon.req("GET", "/directory/review/queue");
  assert.equal(queue.status, 401);

  // A company-level key is not a reviewer credential.
  const sg = client(api.origin);
  const opts = await sg.req("POST", "/auth/signup/options", { body: { business: "Reviewer Guard Co" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await sg.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const companyKey = api.keys(ver.json.company).company;

  const q = await client(api.origin).req("GET", "/directory/review/queue", {
    headers: { "x-api-key": companyKey },
  });
  assert.equal(q.status, 403);
  assert.equal(q.json.code, "REVIEWER_REQUIRED");
});

test("approve is separate from listing; rejected and unapproved never appear", async () => {
  const c = client(api.origin);

  // Submission 1 will be approved, then separately listed.
  const card1 = makeCard("dna_directorylive0001", 1);
  const sub1 = await c.req("POST", "/directory/submissions", {
    body: { card: card1, doors: doorsFor(card1) },
  });
  assert.equal(sub1.status, 202, JSON.stringify(sub1.json));

  // Approval without auth is refused.
  const anonApprove = await c.req("POST", `/directory/review/submissions/${sub1.json.submission_id}/approve`, {
    body: {},
  });
  assert.equal(anonApprove.status, 401);

  const approved = await c.req("POST", `/directory/review/submissions/${sub1.json.submission_id}/approve`, {
    headers: operatorHeaders,
    body: {},
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.submission.state, "approved");
  assert.equal(approved.json.submission.decision.reason, null);
  assert.equal(approved.json.listed, false, "approval must not auto-list");

  // Still nothing public before the separate listing write.
  const beforePublish = await c.req("GET", "/directory");
  assert.equal(beforePublish.json.count, 0);
  assert.equal((await c.req("GET", `/directory/cards/${card1.id}`)).status, 404);

  // Submission 2 will be rejected; empty reason refused.
  const card2 = makeCard("dna_directoryreject0001", 1);
  const sub2 = await c.req("POST", "/directory/submissions", {
    body: { card: card2, doors: doorsFor(card2) },
  });
  assert.equal(sub2.status, 202, JSON.stringify(sub2.json));
  const noReason = await c.req("POST", `/directory/review/submissions/${sub2.json.submission_id}/reject`, {
    headers: operatorHeaders,
    body: { reason: "   " },
  });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.json.code, "REVIEW_REASON_REQUIRED");
  const rejected = await c.req("POST", `/directory/review/submissions/${sub2.json.submission_id}/reject`, {
    headers: operatorHeaders,
    body: { reason: "Duplicate listing" },
  });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
  assert.equal(rejected.json.submission.state, "rejected");
  assert.equal(rejected.json.submission.decision.reason, "Duplicate listing");
  // Rejected cannot be listed.
  const listRejected = await c.req("POST", `/directory/review/submissions/${sub2.json.submission_id}/listing`, {
    headers: operatorHeaders,
    body: {},
  });
  assert.equal(listRejected.status, 409);
  assert.equal(listRejected.json.code, "LISTING_NOT_APPROVED");
  // Re-reviewing terminal rejected is refused.
  const reApprove = await c.req("POST", `/directory/review/submissions/${sub2.json.submission_id}/approve`, {
    headers: operatorHeaders,
    body: {},
  });
  assert.equal(reApprove.status, 409);
  assert.equal(reApprove.json.code, "REVIEW_INVALID_TRANSITION");
});

test("listing write makes approved card publicly readable with no login; demotion is instant", async () => {
  const c = client(api.origin);
  const queue = await c.req("GET", "/directory/review/queue", { headers: operatorHeaders });
  assert.equal(queue.status, 200);
  const approved = queue.json.submissions.find((s) => s.state === "approved");
  assert.ok(approved, "approved submission exists in queue");

  const published = await c.req("POST", `/directory/review/submissions/${approved.submission_id}/listing`, {
    headers: operatorHeaders,
    body: {},
  });
  assert.equal(published.status, 201, JSON.stringify(published.json));
  assert.equal(published.json.listing.format, "card-listing/0.2");
  assert.equal(published.json.listing.card_id, approved.card.id);
  assert.equal(published.json.listing.card_version, approved.card.version);
  assert.equal(published.json.listing.card_hash, approved.card.hash);
  assert.equal(published.json.listing.public_bundle.format, "card-public-bundle/0.2");
  assert.match(
    published.json.listing.public_bundle.uri,
    /^https:\/\/directory\.example\/api\/directory\/bundles\/[0-9a-f]{64}\.json$/,
  );

  // Public directory listing: no credentials.
  const list = await c.req("GET", "/directory");
  assert.equal(list.status, 200);
  assert.equal(list.json.count, 1);
  const entry = list.json.cards[0];
  assert.equal(entry.card_id, approved.card.id);
  assert.equal(entry.status, "approved");
  assert.equal(entry.name, "Directory Test Cafe");
  assert.equal(entry.doors.qr, doorsFor(approved.card).qr);
  assertNoPrivateLeak(list.json, "directory listing");

  // Public card detail: hash/version/status/doors/public view, no write fields.
  const detailRes = await c.req("GET", `/directory/cards/${approved.card.id}`);
  assert.equal(detailRes.status, 200, JSON.stringify(detailRes.json));
  const detail = detailRes.json;
  assert.equal(detail.card_id, approved.card.id);
  assert.equal(detail.card_version, 1);
  assert.equal(detail.card_hash, approved.card.hash);
  assert.equal(detail.status, "approved");
  assert.equal(detail.doors.chat, `https://directory.example/chat/${approved.card.id}`);
  assert.equal(detail.public_view.offerings[0].price, null, "explicit null is preserved");
  assert.equal("nonexistent_optional" in detail.public_view.identity, false, "missing field absent");
  assert.equal("internal_margin" in detail.public_view.offerings[1], true); // offering fields are public per tierViews
  assertNoPrivateLeak(detail, "card detail");
  assert.equal("edit" in detail, false);

  // Signed public bundle is fetchable only for an active listing and verifies.
  const hash = published.json.listing.public_bundle.hash;
  const bundleRes = await c.req("GET", `/directory/bundles/${hash}`);
  assert.equal(bundleRes.status, 200);
  const bundle = bundleRes.json;
  assert.equal(bundle.format, "card-public-bundle/0.2");
  assert.equal(bundle.card_id, approved.card.id);
  assert.equal(bundle.card_version, 1);
  assert.equal(bundle.card_hash, approved.card.hash);
  assert.equal(compiler.validatePublicBundle(bundle).ok, true);
  assert.equal(compiler.verifyPublicBundleSignature(bundle), true);
  assert.equal(compiler.publicBundleHash(bundle), hash);
  assert.equal(bundle.public_view.offerings[0].price, null);
  assertNoPrivateLeak(bundle, "signed public bundle");

  // Demotion: listing/unlisted surfaces vanish immediately.
  const demoted = await c.req("POST", "/directory/listings/demote", {
    headers: operatorHeaders,
    body: { card_id: approved.card.id, reason: "owner request" },
  });
  assert.equal(demoted.status, 200, JSON.stringify(demoted.json));
  assert.ok(demoted.json.removed.some((r) => r.card_id === approved.card.id));
  const after = await c.req("GET", "/directory");
  assert.equal(after.json.count, 0);
  assert.equal((await c.req("GET", `/directory/cards/${approved.card.id}`)).status, 404);
  assert.equal((await c.req("GET", `/directory/bundles/${hash}`)).status, 404);
});

test("submitter cannot publish, forge state, or bypass validation", async () => {
  const c = client(api.origin);
  const card = makeCard("dna_directoryforge0001", 1);
  const valid = await c.req("POST", "/directory/submissions", {
    body: { card, doors: doorsFor(card) },
  });
  assert.equal(valid.status, 202, JSON.stringify(valid.json));
  const envelope = JSON.parse(
    readFileSync(join(api.companies, "_directory", "submissions", `${valid.json.submission_id}.json`), "utf8"),
  );

  const submitEnvelope = async (doc) => c.req("POST", "/directory/submissions", { body: doc });

  // Self-approval / decision / listing fields.
  for (const [name, mutate] of [
    ["state approved", (d) => { d.state = "approved"; }],
    ["decision non-null", (d) => { d.decision = { at: "2026-12-23T05:01:00Z", by: "self", reason: null }; }],
    ["listing_id", (d) => { d.listing_id = "lst_forged"; }],
    ["published flag", (d) => { d.published = true; }],
  ]) {
    const doc = JSON.parse(JSON.stringify(envelope));
    mutate(doc);
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400, `${name}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.code, "SUBMISSION_CANNOT_PUBLISH", name);
  }

  // Mutated hash.
  {
    const doc = JSON.parse(JSON.stringify(envelope));
    doc.card.hash = "0".repeat(64);
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "SUBMISSION_HASH_MISMATCH");
  }
  // Mutated version (bundle still v1).
  {
    const doc = JSON.parse(JSON.stringify(envelope));
    doc.card.version = 2;
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400);
    assert.ok(["SUBMISSION_BAD_VERSION", "SUBMISSION_HASH_MISMATCH"].includes(res.json.code), res.json.code);
  }
  // Private-layer key injected in the public bundle.
  {
    const doc = JSON.parse(JSON.stringify(envelope));
    doc.public_bundle.public_view.policies = [{ topic: "margin", rule: "secret" }];
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "BUNDLE_PRIVATE_LEAK");
  }
  // Default substitution for an explicit null (bundle view changed).
  {
    const doc = JSON.parse(JSON.stringify(envelope));
    doc.public_bundle.public_view.offerings[0].price = 0;
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400);
    assert.ok(["BUNDLE_VIEW_HASH_MISMATCH", "SUBMISSION_BUNDLE_MISMATCH"].includes(res.json.code), res.json.code);
  }
  // Unknown field in envelope.
  {
    const doc = JSON.parse(JSON.stringify(envelope));
    doc.extra = "nope";
    const res = await submitEnvelope(doc);
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "SUBMISSION_UNKNOWN_FIELD");
  }
  // Secret-shaped content in a public field.
  {
    const bad = makeCard("dna_directorysecret0001", 1);
    bad.identity.name = "sk-test-placeholder-not-real";
    bad.acting_hash = compiler.actingHash({ ...bad, identity: bad.identity });
    bad.hash = compiler.cardHash(bad);
    const res = await c.req("POST", "/directory/submissions", {
      body: { card: bad, doors: doorsFor(bad) },
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.ok(
      ["BUNDLE_SECRET_MATERIAL", "SUBMISSION_SECRET_MATERIAL"].includes(res.json.code),
      res.json.code,
    );
  }
  // Invalid door pointer.
  {
    const bad = makeCard("dna_directorydoor0001", 1);
    const res = await c.req("POST", "/directory/submissions", {
      body: { card: bad, doors: { qr: "https://evil.example/not-a-card" } },
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "LISTING_QR_INVALID");
  }
  // Nothing forged became listed or stored.
  const list = await c.req("GET", "/directory");
  assert.equal(list.json.count, 0);
});

test("spam guard: honeypot discards silently, oversize refused, rate limit enforced", async () => {
  const c = client(api.origin);
  const queueBefore = await c.req("GET", "/directory/review/queue", { headers: operatorHeaders });
  const countBefore = queueBefore.json.submissions.length;

  const hp = await c.req("POST", "/directory/submissions", {
    body: { card: { garbage: true }, website_url: "http://spam.example" },
  });
  assert.equal(hp.status, 202);
  assert.equal(hp.json.submission_id, undefined);
  const queueAfter = await c.req("GET", "/directory/review/queue", { headers: operatorHeaders });
  assert.equal(queueAfter.json.submissions.length, countBefore, "honeypot must not enqueue");

  const big = await c.req("POST", "/directory/submissions", {
    body: { card: { id: "dna_x" }, padding: "x".repeat(70 * 1024) },
  });
  assert.equal(big.status, 413);
  assert.equal(big.json.code, "SUBMISSION_TOO_LARGE");

  // Rate limiting is per-IP hourly; a separate API instance with a tiny cap
  // proves the door refuses BEFORE validation or storage.
  const limited = await startApi({
    HELIX_PUBLIC_BASE_URL: "https://directory.example",
    HELIX_DIRECTORY_SUBMIT_PER_IP_HOUR: "2",
  });
  try {
    const lc = client(limited.origin);
    for (let i = 0; i < 2; i++) {
      const r = await lc.req("POST", "/directory/submissions", { body: {} });
      assert.equal(r.status, 400, `attempt ${i + 1} passes the rate limiter`);
    }
    const blocked = await lc.req("POST", "/directory/submissions", { body: {} });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.code, "rate_limit_exceeded");
  } finally {
    await limited.stop();
  }
});
