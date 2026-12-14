/**
 * The server half of "a failed save must not look successful".
 *
 * The dashboard can only show an error if the API refuses visibly, so this file pins
 * the status codes the Cards tab depends on: a bad proposal is 400, an unknown card
 * or proposal is 404, and a second confirm of the same proposal is 409 — not a 200
 * that quietly did nothing. That last one matters most: an editor that retries after
 * a timeout would double-apply a change if a re-confirm "succeeded".
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

let seq = 0;
async function signup(api, business) {
  const c = client(api.origin);
  const ip = { "x-real-ip": `10.44.0.${++seq}` };
  const opts = await c.req("POST", "/auth/signup/options", { headers: ip, body: { business } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { headers: ip, body: { response: resp } });
  const slug = ver.json.company;
  const keys = api.keys(slug);
  const card = api.seedCard(slug, { name: business });
  return { c, slug, card, owner: { "x-api-key": keys.company, "x-owner-key": keys.owner } };
}

test("a save that the server refuses is a non-2xx, never a 200", async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const h = await signup(api, "Save Refusal Ltd");

  await t.test("a body with no patch object is 400", async () => {
    const res = await h.c.req("PATCH", `/cards/${h.slug}`, { headers: h.owner, body: {} });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.match(res.json.error, /patch object required/);
  });

  await t.test("an unknown card is 404", async () => {
    const res = await h.c.req("PATCH", `/cards/dna_does_not_exist`, {
      headers: h.owner,
      body: { patch: { identity: { name: "x" } } },
    });
    assert.equal(res.status, 404);
  });

  await t.test("confirming an unknown proposal is 404", async () => {
    const res = await h.c.req("POST", `/cards/${h.slug}/proposals/prp_deadbeef/confirm`, {
      headers: h.owner,
      body: {},
    });
    assert.equal(res.status, 404);
  });

  await t.test("a malformed proposal id is 400", async () => {
    const res = await h.c.req("POST", `/cards/${h.slug}/proposals/not-a-proposal/confirm`, {
      headers: h.owner,
      body: {},
    });
    assert.equal(res.status, 400);
  });

  await t.test("a read-only company key cannot save at all (403), so the UI sees a refusal", async () => {
    const keys = api.keys(h.slug);
    const res = await h.c.req("PATCH", `/cards/${h.slug}`, {
      headers: { "x-api-key": keys.company },
      body: { patch: { identity: { name: "x" } } },
    });
    assert.equal(res.status, 403);
  });

  await t.test("re-confirming an applied proposal is 409, not a silent 200", async () => {
    const made = await h.c.req("PATCH", `/cards/${h.slug}`, {
      headers: h.owner,
      body: { patch: { identity: { name: "Save Refusal Two" } }, confirm: ["identity.name"], summary: "rename" },
    });
    assert.equal(made.status, 202, "a proposal is pending, not applied");
    const pid = made.json.proposal.id;
    const first = await h.c.req("POST", `/cards/${h.slug}/proposals/${pid}/confirm`, {
      headers: h.owner,
      body: {},
    });
    assert.ok(first.status >= 200 && first.status < 300, `first confirm should apply, got ${first.status}`);
    const second = await h.c.req("POST", `/cards/${h.slug}/proposals/${pid}/confirm`, {
      headers: h.owner,
      body: {},
    });
    assert.equal(second.status, 409, "a second confirm must be refused, or a retry double-applies");
    assert.match(second.json.error, /applied|confirmed|pending/);
    const card = JSON.parse(readFileSync(join(api.companies, h.slug, "card.json"), "utf8"));
    assert.equal(card.identity.name, "Save Refusal Two", "the applied value is the one that was confirmed");
  });
});
