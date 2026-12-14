/**
 * Public bundle tests — the projection an anonymous caller is allowed to read.
 *
 * The important ones are the leak tests: they fail if a private value reaches the
 * bundle by ANY route, including embedded inside an otherwise public string.
 * A fast unit test is the only way this boundary stays real.
 */
export {}; // module scope: test files must not share globals

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  compilePublicBundle,
  bundleHashOf,
  findLeaks,
  diffBundles,
  bundleSystemPrompt,
  collectPrivatePaths,
} = require("../public-bundle");

const CARD = {
  id: "dna_pizza0001",
  organization_id: "santinos",
  version: 3,
  created_at: "2026-10-01T00:00:00Z",
  identity: {
    name: "Santino's Pizza",
    tagline: "Family owned and operated since 1970.",
    elevator_pitch: "Hand-tossed pies in Parlin, NJ.",
    type: "restaurant",
    location: "499 Ernston Rd, Parlin, NJ",
    phone: "(732) 721-3163",
    website: "https://santinospizzanj.com",
    socials: { instagram: "@santinospizza" },
  },
  voice: { tone: ["warm"], personality: "Like family.", sample_phrases: ["Mangia!"] },
  offerings: [
    {
      name: "Classic Cheese Pizza",
      kind: "pizza",
      orderable: true,
      price: null,
      cost: 3.2,
      margin_pct: 62,
      confidence: 0.8,
      internal_note: "dough costs rose in March, keep an eye on it",
    },
    { name: "Pepperoni Pizza", kind: "pizza", price: null, cost: 3.9 },
  ],
  specials: [{ name: "Friday Family Deal", description: "2 large pies + salad", price: 24.99 }],
  operations: {
    hours: "Mon-Fri 11am-9pm",
    channels: ["phone"],
    human_confirm: ["large orders"],
    pipeline_stages: ["new", "contacted"],
    financials: { monthly_revenue: 41250, rent: 3200 },
  },
  policies: [{ topic: "Refunds", rule: "ask-human" }, { topic: "Suppliers", rule: "Rent is 3200 and our food cost is 31 percent" }],
  policy_donts: ["Never quote a price for a custom order"],
  handoff: { channel: "phone", open_hours: "11-9", after_hours: "take a message" },
  knowledge: [{ title: "Menu", ref: "https://santinospizzanj.com/menu", kind: "page", chunks: 4 }],
  strategy: {
    positioning: "The only family pizzeria left in Parlin",
    swot: { weaknesses: ["thin crust margin is 12 percent"], threats: ["chain across the street"] },
  },
  customers: { personas: [{ name: "Parlin regular", description: "Friday pizza night family" }] },
  competitors: [{ name: "Big Chain", positioning: "cheaper, faster" }],
  insights: [{ text: "Owner works 70 hours a week and is looking to sell in 2027" }],
  internal_policy: { discount_floor: "never below 18 percent margin" },
  owner: { name: "Tony Santino", phone: "(732) 555-0199", email: "tony@example.test" },
  staff: { count: 7, names: ["Marco", "Lena"] },
  field_provenance: { "identity.name": { sources: ["index"], confidence: 0.85 } },
};

const OPTS = { companyId: "santinos", now: "2026-12-14T00:00:00Z" };

test("the bundle carries the public facts", () => {
  const b = compilePublicBundle(CARD, OPTS);
  assert.equal(b.schema, "helix.public-bundle/1");
  assert.equal(b.company_id, "santinos");
  assert.equal(b.card_version, 3);
  assert.equal(b.sections.identity.name, "Santino's Pizza");
  assert.equal(b.sections.identity.phone, "(732) 721-3163");
  assert.equal(b.sections.operations.hours, "Mon-Fri 11am-9pm");
  assert.equal(b.sections.offerings.length, 2);
  assert.equal(b.sections.offerings[0].price, null);
  assert.deepEqual(b.sections.policy_donts, ["Never quote a price for a custom order"]);
});

test("LEAK: no private root reaches the bundle", () => {
  const b = compilePublicBundle(CARD, OPTS);
  const json = JSON.stringify(b.sections);
  for (const key of ["strategy", "customers", "competitors", "insights", "internal_policy", "owner", "staff", "field_provenance", "financials"]) {
    assert.ok(!json.includes(`"${key}"`), `${key} must not appear in the bundle`);
  }
  assert.deepEqual(findLeaks(b, CARD), []);
});

test("LEAK: private values do not appear even inside public strings", () => {
  const b = compilePublicBundle(CARD, OPTS);
  const json = JSON.stringify(b);
  for (const secret of [
    "Tony Santino",
    "(732) 555-0199",
    "tony@example.test",
    "looking to sell in 2027",
    "never below 18 percent margin",
    "monthly_revenue",
    "41250",
    "dough costs rose in March",
    "12 percent",
  ]) {
    assert.ok(!json.includes(secret), `leaked: ${secret}`);
  }
  // A policy whose free-text rule contains financials is DROPPED, not sanitised.
  assert.ok(!b.sections.policies.some((p: any) => p.topic === "Suppliers"));
  assert.equal(b.sections.policies.length, 1);
});

test("LEAK guard actually catches a leak (it is not a no-op)", () => {
  const b = compilePublicBundle(CARD, OPTS);
  // Simulate the exact mistake a future edit could make: a whitelist entry that
  // pulls a private field through.
  const broken = JSON.parse(JSON.stringify(b));
  broken.sections.offerings[0].cost = 3.2;
  const leaks = findLeaks(broken, CARD);
  assert.ok(leaks.some((l: string) => l.includes("cost")), leaks.join("; "));

  const sneaky = JSON.parse(JSON.stringify(b));
  sneaky.sections.identity.about = "Owner Tony Santino runs it with 7 staff";
  const leaks2 = findLeaks(sneaky, CARD);
  assert.ok(leaks2.some((l: string) => l.includes("private value")), leaks2.join("; "));
});

test("the omitted list is paths only, never values", () => {
  const b = compilePublicBundle(CARD, OPTS);
  assert.ok(b.omitted.includes("strategy"));
  assert.ok(b.omitted.includes("owner"));
  assert.ok(b.omitted.some((p: string) => p.startsWith("offerings[0].cost") || p.includes("cost")));
  for (const path of b.omitted) {
    assert.ok(!/\s/.test(path), `omitted entry has whitespace: ${path}`);
    assert.ok(!path.includes("Tony"), `omitted entry carries a value: ${path}`);
  }
  assert.deepEqual(b.omitted, collectPrivatePaths(CARD));
});

test("the bundle is deterministic and hash-verifiable", () => {
  const a = compilePublicBundle(CARD, OPTS);
  const b = compilePublicBundle(CARD, OPTS);
  assert.equal(a.hash, b.hash);
  assert.equal(a.hash, bundleHashOf(a));
  // A private-only change moves the CARD hash the bundle pins (provenance), but
  // must not change a single projected fact — that is what `sections` is for.
  const cheaperCost = JSON.parse(JSON.stringify(CARD));
  cheaperCost.offerings[0].cost = 9.99;
  const privateOnly = compilePublicBundle(cheaperCost, OPTS);
  assert.deepEqual(privateOnly.sections, a.sections, "no projected fact changes");
  assert.notEqual(privateOnly.card_hash, a.card_hash, "the card it pins did change");
  assert.equal(privateOnly.hash, bundleHashOf(privateOnly), "and the bundle hash is still self-consistent");
  const renamed = JSON.parse(JSON.stringify(CARD));
  renamed.identity.name = "Santino's Pizzeria";
  assert.notEqual(compilePublicBundle(renamed, OPTS).hash, a.hash);
});

test("projection diff between two versions names exactly what moved", () => {
  const v1 = compilePublicBundle(CARD, { ...OPTS, bundleVersion: 1 });
  const next = JSON.parse(JSON.stringify(CARD));
  next.version = 4;
  next.identity.tagline = "Family owned since 1970, now delivering.";
  next.offerings[0].price = 18.5;
  next.policies.push({ topic: "Delivery", rule: "allow" });
  const v2 = compilePublicBundle(next, { ...OPTS, bundleVersion: 2 });

  const d = diffBundles(v1, v2);
  assert.equal(d.from_version, 1);
  assert.equal(d.to_version, 2);
  assert.ok(d.changed.some((c: any) => c.path.endsWith("identity.tagline")));
  assert.ok(d.changed.some((c: any) => c.path.endsWith("offerings[0].price")));
  assert.ok(d.added.some((p: string) => p.endsWith("policies[1].topic")));
  assert.deepEqual(d.removed, []);
  // A private change alone produces an EMPTY diff: it is not part of the bundle.
  const priv = JSON.parse(JSON.stringify(CARD));
  priv.strategy.positioning = "changed my mind";
  assert.deepEqual(diffBundles(v1, compilePublicBundle(priv, { ...OPTS, bundleVersion: 2 })).changed, []);
});

test("the system prompt is built from the bundle and contains no private fact", () => {
  const b = compilePublicBundle(CARD, OPTS);
  const prompt = bundleSystemPrompt(b);
  assert.match(prompt, /Santino's Pizza/);
  assert.match(prompt, /Classic Cheese Pizza/);
  assert.match(prompt, /Never quote a price for a custom order/);
  assert.match(prompt, /only from the facts below/);
  for (const secret of ["Tony", "555-0199", "41250", "12 percent", "2027", "cost"]) {
    assert.ok(!prompt.includes(secret), `prompt leaked: ${secret}`);
  }
});

test("a card with no public sections still yields a safe bundle", () => {
  const bare = { id: "dna_bare", version: 1, strategy: { positioning: "secret plan here" } };
  const b = compilePublicBundle(bare, { companyId: "bare", now: OPTS.now });
  assert.equal(b.sections.identity, undefined);
  assert.deepEqual(findLeaks(b, bare), []);
  assert.match(bundleSystemPrompt(b), /this business/);
});
