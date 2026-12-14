/**
 * No anonymous call page (owner decision 2026-12-14). A caller needs a
 * sign-in or a per-company helix.invite-token/1 code (purpose call-access,
 * identity-key signed, hashed at rest, expiring, revocable, bounded uses,
 * per-IP rate limited). Refusal happens before any provider call, and the
 * unauthenticated page renders no card/bundle content at all.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const CARD = {
  id: "dna_callcode01", format: "business-card/0.2", version: 1,
  identity: { name: "Codeco Pizza", tagline: "Family owned since 1970", phone: "(732) 721-3163", location: "12 Main St" },
  offerings: [{ name: "Classic Cheese Pizza", price: 18.5, internal_note: "dough costs rose in March" }],
  operations: { hours: "Mon-Fri 11am-9pm", channels: ["phone"] },
  owner: { name: "Tony Santino", phone: "(732) 555-0199" },
  internal_policy: { discount_floor: "never below 18 percent margin" },
};
const PRIVATE = ["Tony Santino", "(732) 555-0199", "dough costs rose in March", "never below 18 percent margin", "Codeco Pizza", "Family owned since 1970", "Classic Cheese Pizza", "Mon-Fri 11am-9pm"];

async function company(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  writeFileSync(join(root, "companies", slug, "card.json"), JSON.stringify({ ...CARD, organizationId: slug }, null, 2));
  const promoted = await c.req("POST", `/companies/${slug}/bundle/promote`, { headers: { "x-api-key": keys.company, "x-owner-key": keys.owner }, body: { approve: true } });
  assert.equal(promoted.status, 201, JSON.stringify(promoted.json));
  return { slug, keys, c };
}
const mint = (co, body = {}) => co.c.req("POST", `/call-codes/${co.slug}`, { headers: { "x-api-key": co.keys.owner }, body });

test("no credential: gate page leaks nothing, session and message refused before any provider call", async () => {
  const api = await startApi();
  try {
    const co = await company(api.root, api.origin, "Codeco Pizza");
    const anon = client(api.origin); // fresh jar: the signup client carries an owner session cookie
    const page = await anon.req("GET", `/call/${co.slug}`);
    assert.equal(page.status, 200);
    const html = String(page.json ?? "");
    assert.match(html, /access code/i);
    assert.match(html, /Sign in/);
    assert.ok(!html.includes("msgInput"), "no assistant box before auth");
    for (const s of PRIVATE) assert.ok(!html.includes(s), `gate page leaked: ${s}`);

    const sess = await anon.req("POST", `/call-session/${co.slug}`);
    assert.equal(sess.status, 401); assert.equal(sess.json.code, "call_code_missing");
    const msg = await anon.req("POST", `/call-message/${co.slug}`, { body: { message: "are you open?" } });
    assert.equal(msg.status, 401); assert.equal(msg.json.code, "call_code_missing");
  } finally { await api.stop(); }
});

test("valid code works end to end; hashed at rest; exhausted, revoked, wrong-company and expired refused", async () => {
  const api = await startApi();
  try {
    const co = await company(api.root, api.origin, "Codeco Pizza");
    const other = await company(api.root, api.origin, "Other Pizza");
    const anon = client(api.origin); // fresh cookie jar: code paths only

    const m = await mint(co, { label: "test", maxUses: 1 });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    const code = m.json.code;
    assert.ok(code && !code.includes(" "));

    const atRest = readFileSync(join(api.root, "companies", co.slug, "call-codes.json"), "utf8");
    assert.ok(!atRest.includes(code), "code value must not be stored");
    assert.match(atRest, /"hash": "[0-9a-f]{64}"/);

    // The gate page accepts the code for rendering (validate-only, no use spent).
    const gated = await co.c.req("GET", `/call/${co.slug}?code=${encodeURIComponent(code)}`);
    assert.equal(gated.status, 200);
    assert.match(String(gated.json ?? ""), /Codeco Pizza/);

    const sess = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": code } });
    assert.equal(sess.status, 200, JSON.stringify(sess.json));
    const again = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": code } });
    assert.equal(again.status, 403); assert.equal(again.json.code, "call_code_exhausted");

    const bad = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": "not-a-code" } });
    assert.equal(bad.status, 403);

    const foreign = await mint(other, {});
    const wrongCo = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": foreign.json.code } });
    assert.equal(wrongCo.status, 403); assert.equal(wrongCo.json.code, "call_code_wrong_company");

    const m2 = await mint(co, {});
    const revoked = await co.c.req("POST", `/call-codes/${co.slug}/${m2.json.record.id}/revoke`, { headers: { "x-api-key": co.keys.owner } });
    assert.equal(revoked.status, 200);
    const useRevoked = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": m2.json.code } });
    assert.equal(useRevoked.status, 403); assert.equal(useRevoked.json.code, "call_code_revoked");

    const m3 = await mint(co, {});
    const file = join(api.root, "companies", co.slug, "call-codes.json");
    const store = JSON.parse(readFileSync(file, "utf8"));
    store.codes.find((r) => r.id === m3.json.record.id).expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(file, JSON.stringify(store));
    const expired = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": m3.json.code } });
    assert.equal(expired.status, 403); assert.equal(expired.json.code, "call_code_expired");

    const listed = await co.c.req("GET", `/call-codes/${co.slug}`, { headers: { "x-api-key": co.keys.owner } });
    assert.equal(listed.status, 200);
    assert.ok(!JSON.stringify(listed.json).includes(code), "list must never return a code value");

    // Per-IP rate limit is exercised last (it counts every code attempt above).
    let last;
    for (let i = 0; i < 30; i++) last = await anon.req("POST", `/call-session/${co.slug}`, { headers: { "x-call-code": "bad.bad" } });
    assert.equal(last.status, 429); assert.equal(last.json.code, "call_code_rate_limited");
  } finally { await api.stop(); }
});

test("revocation survives a restart", async () => {
  const first = await startApi();
  let slug, code;
  try {
    const co = await company(first.root, first.origin, "Codeco Pizza");
    slug = co.slug;
    const m = await mint(co, {});
    code = m.json.code;
    const revoked = await co.c.req("POST", `/call-codes/${slug}/${m.json.record.id}/revoke`, { headers: { "x-api-key": co.keys.owner } });
    assert.equal(revoked.status, 200);
  } finally { await first.stop(); }
  const second = await startApi({ HELIX_TEST_ROOT: first.root });
  try {
    const c = client(second.origin);
    const use = await c.req("POST", `/call-session/${slug}`, { headers: { "x-call-code": code } });
    assert.equal(use.status, 403); assert.equal(use.json.code, "call_code_revoked");
    assert.ok(!JSON.stringify(use.json).includes(code), "refusal must not echo the code");
  } finally { await second.stop(); }
});
