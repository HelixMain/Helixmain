/**
 * Company -> agent bindings: the card version/hash the agent is grounded on, the
 * `stale` state that follows a card edit, and tenant isolation.
 *
 * The contract test lives here rather than in a doc because "a binding carries a
 * card hash" is only true if a stale one is refused or flagged: a store that
 * records hashes and never compares them is decoration.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

/** One company signed up, with a card on disk.
 *
 * Each signup comes from its own address: signups are limited to 3/hour per IP, and
 * these are eight different businesses, not one script hammering the door.
 */
let signupSeq = 0;
async function signup(api, business, { withCard = true } = {}) {
  const c = client(api.origin);
  const ip = `10.9.0.${++signupSeq}`;
  const ipHeaders = { "x-real-ip": ip };
  const opts = await c.req("POST", "/auth/signup/options", { headers: ipHeaders, body: { business } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { headers: ipHeaders, body: { response: resp } });
  const slug = ver.json.company;
  const keys = api.keys(slug);
  const cardPath = join(api.companies, slug, "card.json");
  // Signup writes credentials, not a card: a company is "provisioned" before it is
  // "onboarded". Tests that need something to bind to get a compiled card.
  if (withCard && !existsSync(cardPath)) {
    mkdirSync(join(api.companies, slug), { recursive: true });
    writeFileSync(
      cardPath,
      JSON.stringify(
        {
          id: `dna_${slug.replace(/-/g, "_")}`,
          organizationId: slug,
          format: "business-card/0.2",
          version: 1,
          identity: { name: business },
          operations: { channels: ["messaging"] },
        },
        null,
        2,
      ),
    );
  }
  return {
    slug,
    c,
    owner: { "x-api-key": keys.company, "x-owner-key": keys.owner },
    company: { "x-api-key": keys.company },
    cardPath,
  };
}

let api;

test.before(async () => {
  api = await startApi();
});

test.after(async () => {
  if (api) await api.stop();
});

test("a binding records the card version and hash it was grounded on", async () => {
  const a = await signup(api, "Binding Cafe");
  const card = JSON.parse(readFileSync(a.cardPath, "utf8"));

  const res = await a.c.req("POST", `/companies/${a.slug}/agents`, {
    headers: a.owner,
    body: { agent_id: "front-desk-1", runtime: "openbot", role: "front-desk", channels: ["messaging", "phone"] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const binding = res.json.binding;
  assert.match(binding.binding_id, /^bind_[a-z0-9]{8,}$/);
  // The contract makes the record version readable from the record itself.
  assert.equal(binding.version, 1);
  assert.equal(binding.company_id, a.slug);
  assert.equal(binding.status, "active");
  assert.equal(binding.card_version, card.version ?? 1);
  assert.match(binding.card_hash, /^[0-9a-f]{64}$/);

  // The stored file carries the same hash, so a restart cannot lose the pinning.
  const onDisk = JSON.parse(
    readFileSync(join(api.companies, a.slug, "agent-bindings", `${binding.binding_id}.json`), "utf8"),
  );
  assert.equal(onDisk.card_hash, binding.card_hash);
  assert.equal(onDisk.card_version, binding.card_version);
  assert.equal(onDisk.version, 1, "the version is stored, not implied by the file name");
});

test("a binding without a card is refused (nothing to be grounded on)", async () => {
  const cardless = await signup(api, "Cardless Co", { withCard: false });
  const res = await cardless.c.req("POST", `/companies/${cardless.slug}/agents`, {
    headers: cardless.owner,
    body: { agent_id: "a1", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.match(res.json.error, /no card/i);
});

test("a card edit marks the binding stale, and refresh clears it", async () => {
  const b = await signup(api, "Stale Deli");
  const created = await b.c.req("POST", `/companies/${b.slug}/agents`, {
    headers: b.owner,
    body: { agent_id: "counter", runtime: "helix-agent", role: "front-desk", channels: ["messaging"] },
  });
  assert.equal(created.status, 201);
  const id = created.json.binding.binding_id;
  const before = created.json.binding.card_hash;

  // The card moves on (a real edit, so the hash changes).
  const card = JSON.parse(readFileSync(b.cardPath, "utf8"));
  card.version = (card.version ?? 1) + 1;
  card.identity = { ...(card.identity ?? {}), tagline: "Now with a new menu" };
  writeFileSync(b.cardPath, JSON.stringify(card, null, 2));

  const after = await b.c.req("GET", `/companies/${b.slug}/agents/${id}`, { headers: b.company });
  assert.equal(after.status, 200);
  assert.equal(after.json.binding.status, "stale", "a moved card must not read as active");
  assert.equal(after.json.binding.card_hash, before, "the old pin is kept, not overwritten");
  assert.equal(after.json.binding.card_version, 1);

  const listed = await b.c.req("GET", `/companies/${b.slug}/agents`, { headers: b.company });
  assert.equal(listed.json.bindings[0].status, "stale");

  const refreshed = await b.c.req("POST", `/companies/${b.slug}/agents/${id}/refresh`, { headers: b.owner });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal(refreshed.json.binding.status, "active");
  assert.notEqual(refreshed.json.binding.card_hash, before);
  assert.equal(refreshed.json.binding.card_version, card.version);

  // And it is not stale after a reload either.
  const again = await b.c.req("GET", `/companies/${b.slug}/agents/${id}`, { headers: b.company });
  assert.equal(again.json.binding.status, "active");
});

test("re-binding the same agent updates one binding instead of stacking them", async () => {
  const d = await signup(api, "One Binding Bagels");
  const first = await d.c.req("POST", `/companies/${d.slug}/agents`, {
    headers: d.owner,
    body: { agent_id: "agent-x", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  assert.equal(first.status, 201);

  const second = await d.c.req("POST", `/companies/${d.slug}/agents`, {
    headers: d.owner,
    body: { agent_id: "agent-x", runtime: "openbot", role: "owner-manager", channels: ["messaging", "phone"] },
  });
  assert.equal(second.status, 200, "an update, not a duplicate");
  assert.equal(second.json.binding.binding_id, first.json.binding.binding_id);
  assert.equal(second.json.binding.role, "owner-manager");
  assert.deepEqual(second.json.binding.channels, ["messaging", "phone"]);

  const list = await d.c.req("GET", `/companies/${d.slug}/agents`, { headers: d.company });
  assert.equal(list.json.bindings.length, 1);
});

test("a revoked binding stays revoked even after the card moves", async () => {
  const e = await signup(api, "Revoked Ribs");
  const created = await e.c.req("POST", `/companies/${e.slug}/agents`, {
    headers: e.owner,
    body: { agent_id: "old-bot", runtime: "acp-custom", role: "content", channels: ["messaging"] },
  });
  const id = created.json.binding.binding_id;
  const revoked = await e.c.req("POST", `/companies/${e.slug}/agents/${id}/revoke`, { headers: e.owner });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.json.binding.status, "revoked");

  const card = JSON.parse(readFileSync(e.cardPath, "utf8"));
  card.version = 9;
  writeFileSync(e.cardPath, JSON.stringify(card, null, 2));

  const after = await e.c.req("GET", `/companies/${e.slug}/agents/${id}`, { headers: e.company });
  assert.equal(after.json.binding.status, "revoked", "a decision outranks a stale card");

  const refresh = await e.c.req("POST", `/companies/${e.slug}/agents/${id}/refresh`, { headers: e.owner });
  assert.equal(refresh.status, 409);
});

test("bindings are tenant-isolated in both directions", async () => {
  const a = await signup(api, "Tenant A Bistro");
  const b = await signup(api, "Tenant B Bistro");

  const aBind = await a.c.req("POST", `/companies/${a.slug}/agents`, {
    headers: a.owner,
    body: { agent_id: "shared-name", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  const bBind = await b.c.req("POST", `/companies/${b.slug}/agents`, {
    headers: b.owner,
    body: { agent_id: "shared-name", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  assert.equal(aBind.status, 201);
  assert.equal(bBind.status, 201);
  assert.notEqual(aBind.json.binding.binding_id, bBind.json.binding.binding_id);

  // B's key cannot read A's list, A's binding, or write into A.
  assert.equal((await b.c.req("GET", `/companies/${a.slug}/agents`, { headers: b.company })).status, 403);
  assert.equal(
    (await b.c.req("GET", `/companies/${a.slug}/agents/${aBind.json.binding.binding_id}`, { headers: b.company })).status,
    403,
  );
  assert.equal(
    (await b.c.req("POST", `/companies/${a.slug}/agents/${aBind.json.binding.binding_id}/refresh`, {
      headers: b.owner,
    })).status,
    403,
  );
  assert.equal(
    (await b.c.req("POST", `/companies/${a.slug}/agents`, {
      headers: b.owner,
      body: { agent_id: "intruder", runtime: "openbot", role: "sales", channels: ["messaging"] },
    })).status,
    403,
  );

  // And A's binding is untouched by any of that.
  const aList = await a.c.req("GET", `/companies/${a.slug}/agents`, { headers: a.company });
  assert.equal(aList.json.bindings.length, 1);
  assert.equal(aList.json.bindings[0].agent_id, "shared-name");
  assert.equal(aList.json.bindings[0].company_id, a.slug);

  // A binding id from one company is not addressable through the other's path.
  const crossed = await a.c.req("GET", `/companies/${a.slug}/agents/${bBind.json.binding.binding_id}`, {
    headers: a.company,
  });
  assert.equal(crossed.status, 404);
});

test("invalid input is refused with a reason, not stored", async () => {
  const f = await signup(api, "Validation Vegan");
  const cases = [
    [{ agent_id: "", runtime: "openbot", role: "sales", channels: ["messaging"] }, /agent_id/],
    [{ agent_id: "x", runtime: "made-up", role: "sales", channels: ["messaging"] }, /runtime/],
    [{ agent_id: "x", runtime: "openbot", role: "chef", channels: ["messaging"] }, /role/],
    [{ agent_id: "x", runtime: "openbot", role: "sales", channels: [] }, /channel/],
    [{ agent_id: "x", runtime: "openbot", role: "sales", channels: ["telepathy"] }, /unknown channels/],
  ];
  for (const [body, pattern] of cases) {
    const res = await f.c.req("POST", `/companies/${f.slug}/agents`, { headers: f.owner, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match(res.json.error, pattern);
  }
  const list = await f.c.req("GET", `/companies/${f.slug}/agents`, { headers: f.company });
  assert.deepEqual(list.json.bindings, []);
});

test("a company key cannot bind (that is an owner act)", async () => {
  const g = await signup(api, "Owner Only Oyster");
  const res = await g.c.req("POST", `/companies/${g.slug}/agents`, {
    headers: g.company,
    body: { agent_id: "x", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  assert.equal(res.status, 403);
});

test("a stored binding that claims an unknown version is refused, not guessed at", async () => {
  const h = await signup(api, "Version Veg");
  const created = await h.c.req("POST", `/companies/${h.slug}/agents`, {
    headers: h.owner,
    body: { agent_id: "v-bot", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  assert.equal(created.status, 201);
  const id = created.json.binding.binding_id;

  const file = join(api.companies, h.slug, "agent-bindings", `${id}.json`);
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, version: 2 }, null, 2));

  const res = await h.c.req("GET", `/companies/${h.slug}/agents/${id}`, { headers: h.company });
  assert.equal(res.status, 500, "a shape this build does not know must not be served");
  assert.match(JSON.stringify(res.json), /version/i);
});

test("a stored binding with no version at all is refused the same way", async () => {
  const i = await signup(api, "Versionless Veg");
  const created = await i.c.req("POST", `/companies/${i.slug}/agents`, {
    headers: i.owner,
    body: { agent_id: "v-bot", runtime: "openbot", role: "sales", channels: ["messaging"] },
  });
  const id = created.json.binding.binding_id;
  const file = join(api.companies, i.slug, "agent-bindings", `${id}.json`);
  const record = JSON.parse(readFileSync(file, "utf8"));
  delete record.version;
  writeFileSync(file, JSON.stringify(record, null, 2));

  const res = await i.c.req("GET", `/companies/${i.slug}/agents/${id}`, { headers: i.company });
  assert.equal(res.status, 500);
  assert.match(JSON.stringify(res.json), /version/i);
});
