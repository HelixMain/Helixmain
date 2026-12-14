/**
 * Scoped tokens + audit log (MASTER §13) and the security screen's API (§11).
 *
 * Drives the REAL api including passkey signup: a token is minted by an owner
 * session, used as an x-api-key, rotated inside a grace window, revoked, and
 * expired by editing only its stored expiry. The audit assertions read the
 * JSONL file the server wrote — a refusal that is not on disk did not happen.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

async function signup(origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, `signup ${name}: ${JSON.stringify(ver.json)}`);
  return { c, slug: ver.json.company };
}
const key = (v) => ({ headers: { "x-api-key": v } });

let api, a, b, aKeys;
test.before(async () => {
  api = await startApi();
  a = await signup(api.origin, "Alpha Security");
  b = await signup(api.origin, "Beta Security");
  aKeys = api.keys(a.slug);
});
test.after(async () => { if (api) await api.stop(); });

test("absent, malformed and unknown tokens are 401, name the field, and never echo the value", async () => {
  const c = client(api.origin);
  const absent = await c.req("GET", "/settings");
  assert.equal(absent.status, 401);
  assert.equal(absent.json.code, "auth_missing");
  assert.equal(absent.json.field, "x-api-key");

  const malformed = "has spaces in it";
  const bad = await c.req("GET", "/settings", key(malformed));
  assert.equal(bad.status, 401);
  assert.equal(bad.json.code, "auth_malformed");
  assert.ok(!JSON.stringify(bad.json).includes(malformed), "the presented value must not be echoed");

  const unknown = "hk_" + "ab".repeat(12);
  const unk = await c.req("GET", "/settings", key(unknown));
  assert.equal(unk.status, 401);
  assert.equal(unk.json.code, "auth_invalid");
  assert.ok(!JSON.stringify(unk.json).includes(unknown));
  assert.ok(unk.json.receiptId, "a refusal carries an audit receipt id");
});

test("a company key cannot mint tokens; an owner session can, once, with scope and expiry", async () => {
  const c = client(api.origin);
  const refused = await c.req("POST", "/security/tokens", { ...key(aKeys.company), body: { scopes: ["read"] } });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.code, "tokens_admin_required");

  const minted = await a.c.req("POST", "/security/tokens", { body: { label: "reader", scopes: ["read"], ttlSeconds: 3600 } });
  assert.equal(minted.status, 201, JSON.stringify(minted.json));
  assert.match(minted.json.token, /^hk_sc_[0-9a-f]+_[0-9a-f]+$/);
  assert.deepEqual(minted.json.record.scopes, ["read"]);
  assert.equal(minted.json.record.tenant, a.slug);
  assert.ok(minted.json.record.expiresAt > new Date().toISOString());
  assert.ok(!("tokenHash" in minted.json.record), "the stored hash is not part of the view");

  const list = await a.c.req("GET", "/security/tokens");
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.json).includes(minted.json.token), "a listed token value must never come back");
  const onDisk = readFileSync(join(api.root, "companies", a.slug, "scoped-tokens.json"), "utf8");
  assert.ok(!onDisk.includes(minted.json.token), "only the hash is stored");
  assert.ok(onDisk.includes(minted.json.record.id));

  // The minted token works where its scope covers, and is 403 (not 401) elsewhere.
  const c2 = client(api.origin);
  assert.equal((await c2.req("GET", "/settings", key(minted.json.token))).status, 200);
  const patch = await c2.req("PATCH", "/cards/dna_whatever", { ...key(minted.json.token), body: { identity: { name: "X" } } });
  assert.equal(patch.status, 403);
  assert.equal(patch.json.code, "auth_scope_denied");
  assert.equal(patch.json.scope, "cards:write");
  assert.ok(!JSON.stringify(patch.json).includes(minted.json.token));
  const put = await c2.req("PUT", "/settings", { ...key(minted.json.token), body: {} });
  assert.equal(put.status, 403);
  assert.equal(put.json.scope, "settings:write");
  a.readToken = minted.json.token;
  a.readId = minted.json.record.id;
});

test("expiry and revocation are 401s with their own codes", async () => {
  const mint = await a.c.req("POST", "/security/tokens", { body: { scopes: ["read"], ttlSeconds: 60 } });
  assert.equal(mint.status, 201);
  const file = join(api.root, "companies", a.slug, "scoped-tokens.json");
  const store = JSON.parse(readFileSync(file, "utf8"));
  store.tokens.find((t) => t.id === mint.json.record.id).expiresAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, JSON.stringify(store, null, 2));
  const c = client(api.origin);
  const expired = await c.req("GET", "/settings", key(mint.json.token));
  assert.equal(expired.status, 401);
  assert.equal(expired.json.code, "auth_expired");

  const mint2 = await a.c.req("POST", "/security/tokens", { body: { scopes: ["read"], ttlSeconds: 3600 } });
  const rev = await a.c.req("POST", `/security/tokens/${mint2.json.record.id}/revoke`, { body: {} });
  assert.equal(rev.status, 200);
  const revoked = await c.req("GET", "/settings", key(mint2.json.token));
  assert.equal(revoked.status, 401);
  assert.equal(revoked.json.code, "auth_revoked");
});

test("rotation: grace window works, replay is idempotent, zero grace ends the old token at once", async () => {
  const mint = await a.c.req("POST", "/security/tokens", { body: { label: "rotator", scopes: ["read"], ttlSeconds: 3600 } });
  const oldId = mint.json.record.id;
  const rot = await a.c.req("POST", `/security/tokens/${oldId}/rotate`, { body: { graceSeconds: 3600, idempotencyKey: "rot-1" } });
  assert.equal(rot.status, 200, JSON.stringify(rot.json));
  assert.ok(rot.json.token && rot.json.token !== mint.json.token);

  const c = client(api.origin);
  assert.equal((await c.req("GET", "/settings", key(mint.json.token))).status, 200, "old token lives inside grace");
  assert.equal((await c.req("GET", "/settings", key(rot.json.token))).status, 200, "new token is active immediately");

  const before = (await a.c.req("GET", "/security/tokens")).json.tokens.length;
  const replay = await a.c.req("POST", `/security/tokens/${oldId}/rotate`, { body: { graceSeconds: 3600, idempotencyKey: "rot-1" } });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replay, true);
  assert.ok(!("token" in replay.json), "a replay never re-issues the value");
  assert.equal((await a.c.req("GET", "/security/tokens")).json.tokens.length, before, "a replay creates nothing");

  const mint3 = await a.c.req("POST", "/security/tokens", { body: { scopes: ["read"], ttlSeconds: 3600 } });
  await a.c.req("POST", `/security/tokens/${mint3.json.record.id}/rotate`, { body: { graceSeconds: 0 } });
  assert.equal((await c.req("GET", "/settings", key(mint3.json.token))).status, 401, "zero grace: old token refused at once");
});

test("rotating another company's token is a named foreign-actor refusal", async () => {
  const bMint = await b.c.req("POST", "/security/tokens", { body: { scopes: ["read"], ttlSeconds: 3600 } });
  assert.equal(bMint.status, 201);
  const foreign = await a.c.req("POST", `/security/tokens/${bMint.json.record.id}/rotate`, { body: { graceSeconds: 60 } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.json.code, "TOKEN_ROTATE_FOREIGN");
  // And B's token was not rotated by A.
  const c = client(api.origin);
  assert.equal((await c.req("GET", "/settings", key(bMint.json.token))).status, 200);
});

test("a company-level scoped token cannot escalate itself to owner level", async () => {
  const mint = await a.c.req("POST", "/security/tokens", { body: { scopes: ["tokens:admin", "read"], level: "company", ttlSeconds: 3600 } });
  assert.equal(mint.status, 201);
  const c = client(api.origin);
  const esc = await c.req("POST", "/security/tokens", { ...key(mint.json.token), body: { scopes: ["read"], level: "owner" } });
  assert.equal(esc.status, 403);
  assert.equal(esc.json.code, "owner_level_escalation");
});

test("audit log: decisions are on disk, chained, secret-free, and a repeat-refusal alert fires", async () => {
  const bogus = "hk_" + "cd".repeat(12);
  const c = client(api.origin);
  for (let i = 0; i < 5; i++) await c.req("GET", "/settings", key(bogus));

  const audit = await a.c.req("GET", "/security/audit?limit=1000");
  assert.equal(audit.status, 200, JSON.stringify(audit.json));
  assert.equal(audit.json.chainValid, true);
  const reasons = audit.json.entries.map((e) => e.reason);
  for (const r of ["auth_missing", "auth_invalid", "auth_scope_denied", "auth_expired", "auth_revoked", "ok", "AUTH_REPEAT_REFUSAL", "TOKEN_ROTATE_FOREIGN"]) {
    assert.ok(reasons.includes(r), `audit is missing ${r}`);
  }
  const fileText = readFileSync(join(api.root, "audit.jsonl"), "utf8");
  assert.ok(!fileText.includes(a.readToken), "no token value in the audit log");
  assert.ok(!fileText.includes(bogus));

  // A read-only scoped token may not read the audit log.
  const denied = await client(api.origin).req("GET", "/security/audit", key(a.readToken));
  assert.equal(denied.status, 403);
});

test("a tampered audit log fails the read closed instead of pretending to be empty", async () => {
  appendFileSync(join(api.root, "audit.jsonl"), '{"seq":9999,"id":"aud_forged"}\n');
  const res = await a.c.req("GET", "/security/audit");
  assert.equal(res.status, 500);
  assert.equal(res.json.code, "audit_tampered");
});
