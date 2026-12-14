/**
 * Company change history + revert, against the real server.
 *
 * Proves the three things a revert has to be worth anything:
 *   - the reverted card's recomputed hash equals the stored revision hash,
 *   - the revert leaves a sealed receipt (and a changelog entry),
 *   - a tampered or unknown revision is refused and the card is NOT touched.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client, API_DIR } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const loadCompiler = createRequire(join(API_DIR, "test/revert.test.mjs"));
const compiler = loadCompiler(join(API_DIR, "../compiler/dist/index.js"));

let api;
let ownerKey, companyKey;
const A = { slug: "revco", name: "Revco Supply" };

test.before(async () => {
  api = await startApi();
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: A.name } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200);
  // The slug is derived from the business name, so take it from the response
  // rather than assuming it equals the fixture label.
  A.slug = ver.json.company;
  const keys = api.keys(ver.json.company);
  ownerKey = keys.owner;
  companyKey = keys.company;
});

test.after(async () => {
  if (api) await api.stop();
});

const cardOnDisk = () => JSON.parse(readFileSync(join(api.companies, A.slug, "card.json"), "utf8"));

/** Apply a real owner edit through propose -> confirm (the actual write path). */
async function editCard(patch) {
  const c = client(api.origin);
  const proposed = await c.req("PATCH", `/cards/${A.slug}`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: { patch, summary: "test edit" },
  });
  assert.equal(proposed.status, 202, JSON.stringify(proposed.json));
  const pid = proposed.json.proposal.id;
  const confirmed = await c.req("POST", `/cards/${A.slug}/proposals/${pid}/confirm`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: {},
  });
  assert.ok([200, 201].includes(confirmed.status), JSON.stringify(confirmed.json));
  return confirmed.json;
}

test("an edit is captured as a revision whose hash matches the card on disk", async () => {
  api.seedCard(A.slug, { name: A.name });
  const c = client(api.origin);
  const snap = await c.req("POST", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: { reason: "before edits" },
  });
  assert.equal(snap.status, 201, JSON.stringify(snap.json));
  assert.equal(snap.json.revision.hash, compiler.cardHash(cardOnDisk()));

  await editCard({ identity: { name: A.name, tagline: "we ship" } });

  const list = await c.req("GET", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey },
  });
  assert.equal(list.status, 200);
  assert.ok(list.json.revisions.length >= 2, "the edit appended a revision");
  assert.equal(list.json.head.hash, compiler.cardHash(cardOnDisk()));
});

test("revert restores the exact stored card, hash included, with a receipt", async () => {
  const c = client(api.origin);
  const list = await c.req("GET", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey },
  });
  const first = list.json.revisions[0];
  const beforeRevert = cardOnDisk();
  assert.notEqual(compiler.cardHash(beforeRevert), first.hash, "fixture must differ from the target");

  const revert = await c.req("POST", `/companies/${A.slug}/revert/${first.revision_id}`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: { reason: "undo the tagline" },
  });
  assert.equal(revert.status, 200, JSON.stringify(revert.json));

  const after = cardOnDisk();
  const recomputed = compiler.cardHash(after);
  assert.equal(recomputed, first.hash, "the restored card hash must equal the stored revision hash");
  assert.equal(revert.json.receipt.to_hash, first.hash);
  assert.equal(revert.json.receipt.from_hash, compiler.cardHash(beforeRevert));
  assert.equal(revert.json.receipt.kind, "card.revert");
  assert.equal(revert.json.receipt.verified, undefined); // receipts are verified on read
  assert.equal(after.identity.tagline, undefined, "the newer tagline is gone");

  // The revert is itself a revision, so it can be undone.
  const list2 = await c.req("GET", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey },
  });
  const head = list2.json.head;
  assert.equal(head.hash, first.hash);
  assert.equal(head.reverted_from, first.revision_id);
  assert.ok(list2.json.revisions.some((r) => r.hash === compiler.cardHash(beforeRevert)),
    "the pre-revert state is still in history");
});

test("the revert receipt is sealed, listed, and chain-linked", async () => {
  const c = client(api.origin);
  const receipts = await c.req("GET", `/companies/${A.slug}/receipts`, {
    headers: { "x-api-key": companyKey },
  });
  assert.equal(receipts.status, 200);
  assert.equal(receipts.json.receipts.length, 1);
  const r = receipts.json.receipts[0];
  assert.equal(r.verified, true, "receipt hash must match its own content");
  assert.equal(r.previous_receipt_hash, "genesis", "first revert chains from genesis");
  assert.ok(r.changelog_entry, "the revert appended a changelog entry");

  const log = await c.req("GET", `/changelog/${A.slug}`, { headers: { "x-api-key": companyKey } });
  assert.equal(log.status, 200);
  const restored = log.json.entries.filter((e) => e.mutationType === "restored");
  assert.equal(restored.length, 1, "exactly one restored entry");
  assert.equal(log.json.entries[log.json.entries.length - 1].mutationType, "restored");
});

test("an unknown revision is refused and the card is untouched", async () => {
  const c = client(api.origin);
  const before = compiler.cardHash(cardOnDisk());
  const res = await c.req("POST", `/companies/${A.slug}/revert/rev_999_deadbeef`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: {},
  });
  assert.equal(res.status, 404);
  assert.equal(compiler.cardHash(cardOnDisk()), before);
});

test("a tampered revision is refused (fail closed), not reverted to", async () => {
  const c = client(api.origin);
  const list = await c.req("GET", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey },
  });
  const target = list.json.revisions[0];
  const dir = join(api.companies, A.slug, "revisions");
  const file = readdirSync(dir).find((n) => n.includes(target.hash.slice(0, 12)));
  const full = join(dir, file);
  const stored = JSON.parse(readFileSync(full, "utf8"));
  stored.card.identity.name = "Evil Corp";
  writeFileSync(full, JSON.stringify(stored, null, 2));

  const before = compiler.cardHash(cardOnDisk());
  const res = await c.req("POST", `/companies/${A.slug}/revert/${target.revision_id}`, {
    headers: { "x-api-key": companyKey, "x-owner-key": ownerKey },
    body: {},
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.match(res.json.error, /fails its own hash check/);
  assert.equal(compiler.cardHash(cardOnDisk()), before, "a refused revert changes nothing");
});

test("revert needs the owner credential, not just a company key", async () => {
  const c = client(api.origin);
  const list = await c.req("GET", `/companies/${A.slug}/revisions`, {
    headers: { "x-api-key": companyKey },
  });
  const res = await c.req("POST", `/companies/${A.slug}/revert/${list.json.revisions[0].revision_id}`, {
    headers: { "x-api-key": companyKey },
    body: {},
  });
  assert.equal(res.status, 403);
});

test("one company's history is not readable from another company's key", async () => {
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: "Other Co" } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  const otherKey = api.keys(ver.json.company).company;
  const res = await c.req("GET", `/companies/${A.slug}/revisions`, { headers: { "x-api-key": otherKey } });
  assert.equal(res.status, 403);
});
