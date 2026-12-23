/** Brand-book and draft importers. Run: npm test (no live data, no network). */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { importBrandBook } = require("../brandbook-adapter");
const { importDraftMarkdown } = require("../draft-import");
const { compileCard } = require("../index");
const { emitCardMd } = require("../card-md");
const { parseCardMd, verifyCardMd } = require("../card-md-parse");
export {};

const FIXTURE = path.resolve(__dirname, "../../fixtures/brandbook-sample.json");
const sampleBytes = fs.readFileSync(FIXTURE);
const sampleSha = createHash("sha256").update(sampleBytes).digest("hex");

test("brand-book sample imports as a clean draft card with byte-hash provenance", () => {
  const card = importBrandBook(sampleBytes, { slug: "example-cafe" });

  assert.equal(card.id, "example-cafe");
  assert.equal(card.organization_id, "example-cafe");
  assert.equal(card.version, 1);
  assert.equal(card.previous_version, null);
  assert.equal(card.status, "draft");
  assert.equal(card.identity.name, "Example Cafe");
  assert.equal(card.identity.website, "https://example.invalid");
  assert.deepEqual(card.voice.tone, ["warm"]);
  assert.equal(card.visual.primary_color, "#414042");
  assert.equal(card.visual.secondary_color, "#ffc400");
  assert.deepEqual(
    card.offerings.map((o: any) => o.name),
    ["coffee", "lunch"]
  );
  for (const o of card.offerings) {
    assert.equal(o.price, null, "sample has no prices; never invent one");
    assert.equal(o.orderable, false);
  }
  assert.deepEqual(card.policies, []);
  assert.deepEqual(card.operations, {});

  assert.deepEqual(card.field_provenance["identity.name"].sources, [
    "brandbook:example-only#card",
    `sha256:${sampleSha}`,
  ]);
  assert.equal(card.field_provenance["identity.name"].extractor_agent, "brandbook-import");
  assert.ok(card.field_provenance["identity.website"]);
  assert.ok(card.field_provenance["voice.tone"]);
  assert.ok(card.field_provenance["visual.primary_color"]);
  assert.ok(card.field_provenance.offerings);
  assert.deepEqual(card.field_provenance.brandbook_import.sources[1], `sha256:${sampleSha}`);
});

test("brand-book bytes and string are deterministic and compile through the existing compiler", () => {
  const fromBytes = importBrandBook(new Uint8Array(sampleBytes), { slug: "example-cafe" });
  const fromString = importBrandBook(sampleBytes.toString("utf8"), { slug: "example-cafe" });
  assert.deepEqual(fromBytes, fromString);

  const a = compileCard(fromBytes, "2026-01-01T00:00:00.000Z");
  const b = compileCard(fromString, "2026-01-01T00:00:00.000Z");
  assert.equal(JSON.stringify(a), JSON.stringify(b), "same input compiles byte-identically");
  assert.match(a.systemPrompt, /Example Cafe/);
  assert.match(a.systemPrompt, /Tone: warm/);
  assert.match(a.systemPrompt, /Colors: #414042 \/ #ffc400/);
  assert.match(a.systemPrompt, /coffee/);
  assert.equal(a.policySeed.card_id, "example-cafe");
  assert.match(a.cardMd, /# Example Cafe/);
});

test("brand-book card emits and verifies as CARD.md, preserving provenance and visual", () => {
  const card = importBrandBook(sampleBytes, { slug: "example-cafe" });
  const md = emitCardMd(card, []);
  const verified = verifyCardMd(md);
  assert.equal(verified.ok, true, verified.reason);
  const parsed = parseCardMd(md).card;
  assert.deepEqual(parsed.field_provenance, card.field_provenance);
  assert.equal(parsed.visual.primary_color, "#414042");
  assert.equal(parsed.visual.secondary_color, "#ffc400");
  assert.equal(parsed.offerings[0].price, null);
});

test("brand-book writes only present fields and never invents values", () => {
  const minimal = Buffer.from(JSON.stringify({ source: "minimal-test", name: "Only A Name" }), "utf8");
  const card = importBrandBook(minimal, { slug: "only-name" });
  assert.equal(card.identity.name, "Only A Name");
  assert.equal(card.identity.website ?? null, null);
  assert.equal(card.voice?.tone, undefined);
  assert.equal(card.visual, undefined);
  assert.deepEqual(card.offerings, []);
  assert.equal(card.field_provenance["identity.website"], undefined);
  assert.equal(card.field_provenance["voice.tone"], undefined);
  assert.equal(card.field_provenance["visual.primary_color"], undefined);
  const md = emitCardMd(card, []);
  assert.equal(verifyCardMd(md).ok, true);
});

test("owner-confirmed fields survive a later brand-book import", () => {
  const prior = {
    version: 2,
    identity: { name: "Confirmed Name", website: "https://confirmed.example" },
    field_provenance: {
      "identity.name": { state: "owner_confirmed" },
      "identity.website": { state: "owner_confirmed" },
    },
  };
  const next = importBrandBook(sampleBytes, { slug: "example-cafe", prior });
  assert.equal(next.version, 3);
  assert.equal(next.previous_version, 2);
  assert.equal(next.identity.name, "Confirmed Name");
  assert.equal(next.identity.website, "https://confirmed.example");
  assert.deepEqual(next.field_provenance["identity.name"], { state: "owner_confirmed" });
});

test("versioned brand-book import chains to the prior canonical hash", () => {
  const first = importBrandBook(sampleBytes, { slug: "example-cafe" });
  const firstMd = emitCardMd(first, []);
  const firstHash = firstMd.match(/^hash: sha256:([0-9a-f]{64})$/m)![1];
  const second = importBrandBook(sampleBytes, { slug: "example-cafe", prior: { ...first, hash: firstHash } });
  assert.equal(second.version, 2);
  assert.equal(second.previous_version, 1);
  assert.equal(second.previous_hash, firstHash);
  const md = emitCardMd(second, []);
  const verified = verifyCardMd(md);
  assert.equal(verified.ok, true, verified.reason);
  assert.equal(parseCardMd(md).card.previous_hash, firstHash);
});

test("brand-book refuses invalid input with named errors", () => {
  assert.throws(() => importBrandBook("not json", { slug: "x" }), /not valid JSON/);
  assert.throws(() => importBrandBook("[]", { slug: "x" }), /must be a JSON object/);
  assert.throws(() => importBrandBook("{}", { slug: "x" }), /empty/);
  assert.throws(() => importBrandBook('{"source":"s"}', { slug: "x" }), /name is required/);
  assert.throws(() => importBrandBook('{"name":"N"}', { slug: "" }), /slug is required/);
  assert.throws(() => importBrandBook(Buffer.from("{}"), { slug: "x" }), /empty/);
});

test("draft-import port maps marked DRAFT markdown and round-trips canonically", () => {
  const draft = [
    "# CARD.md — Example Draft Business (DRAFT)",
    "",
    "| Field | Value |",
    "| --- | --- |",
    "| Website | `https://draft.example` |",
    "| `card_version` | `1` |",
    "| `last_mutation_at` | `2026-12-22T00:00:00Z` |",
    "",
    "Everything else is still a draft.",
  ].join("\n");
  const card = importDraftMarkdown(draft, "example-draft");
  assert.equal(card.identity.name, "Example Draft Business");
  assert.equal(card.identity.website, "https://draft.example");
  assert.equal(card.status, "draft");
  assert.deepEqual(card.offerings, []);
  assert.deepEqual(card.operations, {});
  const draftSha = createHash("sha256").update(draft, "utf8").digest("hex");
  assert.ok(card.field_provenance["identity.name"].sources.includes(`sha256:${draftSha}`));
  assert.ok(card.field_provenance.draft_import.sources.includes(`sha256:${draftSha}`));
  const md = emitCardMd(card, []);
  const verified = verifyCardMd(md);
  assert.equal(verified.ok, true, verified.reason);
  assert.deepEqual(parseCardMd(md).card.field_provenance, card.field_provenance);
  assert.throws(() => importDraftMarkdown("# CARD.md — Final Business", "x"), /not marked DRAFT/);
});
