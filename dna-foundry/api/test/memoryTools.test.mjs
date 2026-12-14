/**
 * Memory/knowledge + tools catalogue endpoints (MASTER section 11).
 *
 * Memory: GET /companies/:id/memory is tenant-isolated (foreign owner
 * 403 tenant_mismatch), returns the registry memory block + card
 * knowledge refs (metadata only), null memory when unconfigured (scope
 * never defaulted), and a named 500 when the block is invalid.
 * Tools: GET /tools/catalogue parses the published generated inventory
 * (docs/mcp-tool-inventory.md) — no second list; read-only only where
 * declared, unclassified publishes as consequential; a missing
 * inventory file is a named 503. Unauthenticated requests are 401.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const require = createRequire(import.meta.url);
const { parseToolInventory } = require("../dist/services/toolCatalogue.js");

async function companyAt(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  return { slug, keys, c };
}

test("unit: inventory parser — read-only only where declared, unclassified is consequential, escaped pipes survive", () => {
  const md = [
    "## `srv` (2 tools)", "",
    "| tool | purpose | input keys | required | effect |",
    "| --- | --- | --- | --- | --- |",
    "| `look` | read a \\| thing | `id` | `id` | read-only |",
    "| `mystery` | no effect declared | `x` | — | — |",
  ].join("\n");
  const cat = parseToolInventory(md);
  assert.equal(cat.total, 2);
  assert.equal(cat.readOnly, 1);
  assert.equal(cat.consequential, 1);
  assert.equal(cat.servers[0].tools[0].purpose, "read a | thing");
  assert.equal(cat.servers[0].tools[1].effect, "consequential");
  assert.deepEqual(cat.servers[0].tools[1].required, []);
  assert.throws(() => parseToolInventory("# nothing here\n"), /declares no servers/);
});

test("GET /companies/:id/memory: tenant-isolated read of memory block + knowledge refs; invalid block named", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Memory Co");
    const b = await companyAt(api.root, api.origin, "Beta Memory Co");
    const card = api.seedCard(a.slug, { name: "Alpha" });
    const cardPath = join(api.root, "companies", a.slug, "card.json");
    writeFileSync(cardPath, JSON.stringify({ ...card, knowledge: [{ ref: "kb:pricing", kind: "doc", title: "Pricing", chunks: 7 }] }, null, 2));
    writeFileSync(join(api.root, "companies", a.slug, "providers.json"), JSON.stringify({
      schema: "helix.provider-registry/1", tenant: a.slug, providers: {},
      memory: { scope: "private", namespace: a.slug, retention: "ttl:30d", adapter: "sqlite" },
    }));

    const mine = await a.c.req("GET", `/companies/${a.slug}/memory`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.equal(mine.json.memory.scope, "private");
    assert.equal(mine.json.memory.namespace, a.slug);
    assert.equal(mine.json.memory.retention, "ttl:30d");
    assert.equal(mine.json.knowledge[0].title, "Pricing");
    assert.equal(mine.json.cardFound, true);

    const foreign = await b.c.req("GET", `/companies/${a.slug}/memory`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.json.code, "tenant_mismatch");

    const unauth = await client(api.origin).req("GET", `/companies/${a.slug}/memory`);
    assert.equal(unauth.status, 401);

    const ownEmpty = await b.c.req("GET", `/companies/${b.slug}/memory`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(ownEmpty.status, 200, JSON.stringify(ownEmpty.json));
    assert.equal(ownEmpty.json.memory, null);

    writeFileSync(join(api.root, "companies", a.slug, "providers.json"), JSON.stringify({
      schema: "helix.provider-registry/1", tenant: a.slug, providers: {},
      memory: { namespace: a.slug },
    }));
    const invalid = await a.c.req("GET", `/companies/${a.slug}/memory`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(invalid.status, 500, JSON.stringify(invalid.json));
    assert.equal(invalid.json.code, "memory_config_invalid");
  } finally {
    await api.stop();
  }
});

test("GET /tools/catalogue: published inventory parsed live; missing file is a named 503", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Tools Co");
    const res = await a.c.req("GET", "/tools/catalogue", { headers: { "x-api-key": a.keys.owner } });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 400));
    const cat = res.json.catalogue;
    const names = cat.servers.map((s) => s.name);
    assert.ok(names.includes("helix-mcp"), names.join(","));
    const tools = cat.servers.flatMap((s) => s.tools);
    assert.equal(cat.total, tools.length);
    assert.equal(cat.readOnly + cat.consequential, cat.total);
    const dnaGet = tools.find((t) => t.name === "dna_get");
    assert.equal(dnaGet.effect, "read-only");
    assert.ok(dnaGet.purpose.length > 0);
    const invoke = tools.find((t) => t.name === "invoke");
    assert.equal(invoke.effect, "consequential");
    const unauth = await client(api.origin).req("GET", "/tools/catalogue");
    assert.equal(unauth.status, 401);
  } finally {
    await api.stop();
  }

  const broken = await startApi({ HELIX_TOOL_INVENTORY: "/nonexistent/helix/no-inventory.md" });
  try {
    const a = await companyAt(broken.root, broken.origin, "Beta Tools Co");
    const res = await a.c.req("GET", "/tools/catalogue", { headers: { "x-api-key": a.keys.owner } });
    assert.equal(res.status, 503, JSON.stringify(res.json));
    assert.equal(res.json.code, "tool_inventory_unavailable");
  } finally {
    await broken.stop();
  }
});
