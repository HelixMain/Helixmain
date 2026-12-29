/**
 * Public-directory annex compiler checks (public-directory-0.2).
 * Leak refusal, signature/hash/version binding, null preservation, review
 * transitions and the no-auto-publish invariant. Pure compiler, no network.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  tierViews,
  canonicalJson,
  cardHash,
  actingHash,
  validatePublicBundle,
  verifyPublicBundleSignature,
  publicBundleSigningInput,
  publicBundleHash,
  intakeSubmission,
  reviewSubmission,
  buildListingEntry,
  validateListingEntry,
  unsignedPublicBundle,
  DIRECTORY_FORMATS,
  CARD_FORMAT,
} = require("../index");
export {};

function makeCard(overrides: any = {}) {
  const card: any = {
    id: "dna_directorycompiler0001",
    organizationId: "acme",
    version: 1,
    status: "draft",
    created_at: "2026-12-23T05:00:00Z",
    identity: { name: "Compiler Cafe", tagline: "Coffee" },
    voice: { tone: ["warm"] },
    offerings: [{ name: "Espresso", price: null }],
    operations: { hours: "07-15", channels: ["walk-in"], internal_ops: "PRIVATE_OPS_MARKER" },
    networks: {},
    policies: [{ topic: "Refunds", rule: "ask-human" }],
    handoff: { channel: "phone" },
    knowledge: [{ title: "Private knowledge marker", ref: "menu", kind: "page" }],
    field_provenance: { "identity.name": { sources: ["owner"], confidence: 1 } },
    strategy: { positioning: "PRIVATE_STRATEGY_MARKER" },
    customers: { personas: [{ name: "PRIVATE_CUSTOMER_MARKER" }] },
    visual: { logo: "PRIVATE_VISUAL_MARKER" },
    appendix: { internal: "PRIVATE_APPENDIX_MARKER" },
    ...overrides,
  };
  card.acting_hash = actingHash(card);
  card.hash = cardHash(card);
  return card;
}

function signBundle(bundle: any, keyPair: any) {
  const der = keyPair.publicKey.export({ type: "spki", format: "der" });
  const public_key = Buffer.from(der).subarray(-32).toString("hex");
  const value = crypto
    .sign(null, Buffer.from(publicBundleSigningInput(bundle), "utf8"), keyPair.privateKey)
    .toString("hex");
  return {
    ...bundle,
    signature: { alg: "ed25519", key_id: `${bundle.card_id}#owner`, public_key, value },
  };
}

function makeBundle(card: any, keyPair: any) {
  const unsigned = unsignedPublicBundle(card, "2026-12-23T05:10:00Z");
  return signBundle(unsigned, keyPair);
}

function makeSubmission(card: any, bundle: any) {
  return {
    format: DIRECTORY_FORMATS.submission,
    submission_id: "sub_compiler_case",
    submitted_at: "2026-12-23T05:11:00Z",
    state: "draft",
    decision: null,
    card_format: CARD_FORMAT,
    card,
    public_bundle: bundle,
    doors: {
      qr: `https://directory.example/cards/${card.id}?v=${card.version}&h=${card.hash}`,
      chat: `https://directory.example/chat/${card.id}`,
    },
  };
}

test("public view leaks nothing private and preserves null/missing exactly", () => {
  const card = makeCard();
  const views: any = tierViews(card);
  const text = JSON.stringify(views.public);
  for (const forbidden of [
    "PRIVATE_OPS_MARKER",
    "PRIVATE_STRATEGY_MARKER",
    "PRIVATE_CUSTOMER_MARKER",
    "PRIVATE_VISUAL_MARKER",
    "PRIVATE_APPENDIX_MARKER",
    "Private knowledge marker",
  ]) {
    assert.ok(!text.includes(forbidden), `public view leaked ${forbidden}`);
  }
  for (const key of ["policies", "handoff", "knowledge", "field_provenance", "strategy", "customers", "visual", "appendix"]) {
    assert.equal(key in views.public, false, `public view exposed key ${key}`);
  }
  assert.equal(views.public.offerings[0].price, null, "explicit null stays null");
  assert.equal("missing_optional" in views.public.identity, false, "missing stays missing");
  assert.equal(views.public.operations.internal_ops, undefined, "non-public operation key dropped");
  // Owner view carries the private layers.
  assert.equal(views.owner.strategy.positioning, "PRIVATE_STRATEGY_MARKER");
});

test("signed public bundle verifies and refuses private leaks / credential refs", () => {
  const keyPair = crypto.generateKeyPairSync("ed25519");
  const card = makeCard();
  const bundle = makeBundle(card, keyPair);
  assert.equal(validatePublicBundle(bundle).ok, true);
  assert.equal(verifyPublicBundleSignature(bundle), true);
  assert.equal(bundle.view_hash, tierViews(card).tier_hashes.public);

  const leaked = JSON.parse(JSON.stringify(bundle));
  leaked.public_view.policies = [{ topic: "margin", rule: "secret" }];
  const leakCheck = validatePublicBundle(leaked);
  assert.equal(leakCheck.ok, false);
  assert.equal(leakCheck.code, "BUNDLE_PRIVATE_LEAK");

  const cred = JSON.parse(JSON.stringify(bundle));
  cred.public_view.identity.website = "cred://vault/provider-key";
  const credCheck = validatePublicBundle(cred);
  assert.equal(credCheck.ok, false);
  assert.equal(credCheck.code, "BUNDLE_PRIVATE_LEAK");

  const viewHash = JSON.parse(JSON.stringify(bundle));
  viewHash.public_view.offerings[0].price = 0;
  const viewCheck = validatePublicBundle(viewHash);
  assert.equal(viewCheck.ok, false);
  assert.equal(viewCheck.code, "BUNDLE_VIEW_HASH_MISMATCH");

  const sig = JSON.parse(JSON.stringify(bundle));
  sig.signature.value = "0".repeat(128);
  const sigCheck = validatePublicBundle(sig);
  assert.equal(sigCheck.ok, false);
  assert.equal(sigCheck.code, "BUNDLE_SIGNATURE_INVALID");
});

test("submission intake rejects self-publish, bad hash and wrong version", () => {
  const keyPair = crypto.generateKeyPairSync("ed25519");
  const card = makeCard();
  const bundle = makeBundle(card, keyPair);
  const sub = makeSubmission(card, bundle);
  assert.equal(intakeSubmission(sub).ok, true);

  const approved = JSON.parse(JSON.stringify(sub));
  approved.state = "approved";
  const a = intakeSubmission(approved);
  assert.equal(a.ok, false);
  assert.equal(a.code, "SUBMISSION_CANNOT_PUBLISH");

  const decided = JSON.parse(JSON.stringify(sub));
  decided.decision = { at: "2026-12-23T05:12:00Z", by: "self", reason: null };
  assert.equal(intakeSubmission(decided).code, "SUBMISSION_CANNOT_PUBLISH");

  const listed = JSON.parse(JSON.stringify(sub));
  listed.listing_id = "lst_forged";
  assert.equal(intakeSubmission(listed).code, "SUBMISSION_CANNOT_PUBLISH");

  const badHash = JSON.parse(JSON.stringify(sub));
  badHash.card.hash = "0".repeat(64);
  assert.equal(intakeSubmission(badHash).code, "SUBMISSION_HASH_MISMATCH");

  const blankName = JSON.parse(JSON.stringify(sub));
  blankName.card.identity.name = "";
  const blankNameCheck = intakeSubmission(blankName);
  assert.equal(blankNameCheck.ok, false);
  assert.equal(blankNameCheck.code, "SUBMISSION_INVALID");
  assert.deepEqual(blankNameCheck.errors, ["card.identity.name is required"]);

  const spaceName = JSON.parse(JSON.stringify(sub));
  spaceName.card.identity.name = " \t ";
  const spaceNameCheck = intakeSubmission(spaceName);
  assert.equal(spaceNameCheck.ok, false);
  assert.equal(spaceNameCheck.code, "SUBMISSION_INVALID");
  assert.deepEqual(spaceNameCheck.errors, ["card.identity.name is required"]);

  const badVersion = JSON.parse(JSON.stringify(sub));
  badVersion.card.version = 2;
  badVersion.card.acting_hash = actingHash(badVersion.card);
  badVersion.card.hash = cardHash(badVersion.card);
  assert.equal(intakeSubmission(badVersion).code, "SUBMISSION_BAD_VERSION");

  // Bundle view differing from the card's derived public view is refused.
  const mutated = JSON.parse(JSON.stringify(sub));
  mutated.public_bundle.public_view.identity.tagline = "Invented default";
  const m = intakeSubmission(mutated);
  assert.equal(m.ok, false);
  assert.ok(["BUNDLE_VIEW_HASH_MISMATCH", "SUBMISSION_BUNDLE_MISMATCH"].includes(m.code));
});

test("review transitions: draft -> approved|rejected, rejection needs reason, no auto-publish", () => {
  const keyPair = crypto.generateKeyPairSync("ed25519");
  const card = makeCard();
  const bundle = makeBundle(card, keyPair);
  const sub = makeSubmission(card, bundle);

  // Draft cannot be listed.
  const early = buildListingEntry(sub, {
    listing_id: "lst_early",
    listed_at: "2026-12-23T05:13:00Z",
    bundle_uri: "https://directory.example/bundles/abc.json",
  });
  assert.equal(early.ok, false);
  assert.equal(early.code, "LISTING_NOT_APPROVED");

  const noReason: any = reviewSubmission(sub, { state: "rejected", at: "2026-12-23T05:14:00Z", by: "operator", reason: "" });
  assert.equal(noReason.ok, false);
  assert.equal(noReason.code, "REVIEW_REASON_REQUIRED");

  const rejectWithReason: any = reviewSubmission(sub, {
    state: "rejected",
    at: "2026-12-23T05:14:00Z",
    by: "operator",
    reason: "not a real business",
  });
  assert.equal(rejectWithReason.ok, true);
  assert.equal(rejectWithReason.submission.state, "rejected");
  assert.equal(rejectWithReason.submission.decision.reason, "not a real business");
  // Terminal.
  assert.equal(
    reviewSubmission(rejectWithReason.submission, {
      state: "approved",
      at: "2026-12-23T05:15:00Z",
      by: "operator",
      reason: null,
    }).code,
    "REVIEW_INVALID_TRANSITION",
  );

  const approved: any = reviewSubmission(sub, { state: "approved", at: "2026-12-23T05:14:00Z", by: "operator", reason: null });
  assert.equal(approved.ok, true);
  assert.equal(approved.submission.state, "approved");
  assert.equal(approved.submission.decision.reason, null);
  // Approval returns the queue record only; no listing was written.
  assert.equal("listing" in approved.submission, false);
  assert.equal(approved.submission.listed, undefined);

  const approvedWithReason: any = reviewSubmission(sub, {
    state: "approved",
    at: "2026-12-23T05:14:00Z",
    by: "operator",
    reason: "sneaky",
  });
  assert.equal(approvedWithReason.ok, false);
  assert.equal(approvedWithReason.code, "REVIEW_INVALID_DECISION");

  const listingBuilt = buildListingEntry(approved.submission, {
    listing_id: "lst_okay",
    listed_at: "2026-12-23T05:16:00Z",
    bundle_uri: `https://directory.example/bundles/${publicBundleHash(bundle)}.json`,
  });
  assert.equal(listingBuilt.ok, true, JSON.stringify(listingBuilt));
  const listing: any = listingBuilt.listing;
  assert.equal(validateListingEntry(listing, bundle).ok, true);
  assert.equal(listing.public_bundle.hash, publicBundleHash(bundle));
  assert.equal(canonicalJson(listing.public_bundle.signature), canonicalJson(bundle.signature));
});

test("listing validation refuses private leaks, mutated hash/version and bad QR binding", () => {
  const keyPair = crypto.generateKeyPairSync("ed25519");
  const card = makeCard();
  const bundle = makeBundle(card, keyPair);
  const sub = makeSubmission(card, bundle);
  const approved = (reviewSubmission(sub, {
    state: "approved",
    at: "2026-12-23T05:20:00Z",
    by: "operator",
    reason: null,
  }) as any).submission;
  const listing: any = (buildListingEntry(approved, {
    listing_id: "lst_validate",
    listed_at: "2026-12-23T05:21:00Z",
    bundle_uri: "https://directory.example/bundles/x.json",
  }) as any).listing;

  const leaked = JSON.parse(JSON.stringify(listing));
  leaked.strategy = { positioning: "leak" };
  assert.equal(validateListingEntry(leaked, bundle).code, "LISTING_PRIVATE_LEAK");

  const badHash = JSON.parse(JSON.stringify(listing));
  badHash.card_hash = "0".repeat(64);
  assert.equal(validateListingEntry(badHash, bundle).code, "LISTING_HASH_MISMATCH");

  const badVersion = JSON.parse(JSON.stringify(listing));
  badVersion.card_version = 2;
  assert.equal(validateListingEntry(badVersion, bundle).code, "LISTING_VERSION_MISMATCH");

  const badQr = JSON.parse(JSON.stringify(listing));
  badQr.doors.qr = `https://directory.example/cards/${card.id}?v=1&h=${"0".repeat(64)}`;
  assert.equal(validateListingEntry(badQr, bundle).code, "LISTING_HASH_MISMATCH");

  const badBundleRef = JSON.parse(JSON.stringify(listing));
  badBundleRef.public_bundle.hash = "0".repeat(64);
  assert.equal(validateListingEntry(badBundleRef, bundle).code, "LISTING_BUNDLE_MISMATCH");

  const secretDoor = JSON.parse(JSON.stringify(listing));
  secretDoor.doors.chat = "https://directory.example/chat?token=abc";
  assert.equal(validateListingEntry(secretDoor, bundle).code, "LISTING_SECRET_MATERIAL");

  const credDoor = JSON.parse(JSON.stringify(listing));
  credDoor.doors.call = "cred://vault/sip";
  assert.equal(validateListingEntry(credDoor, bundle).code, "LISTING_SECRET_MATERIAL");
});
