/**
 * toolInventory.test.js — the published tool list cannot drift from the servers.
 *
 * `docs/mcp-tool-inventory.md` is generated (`infra/gen_mcp_tool_inventory.mjs`), so the
 * only honest way to check it is to regenerate and compare. These tests do that, and
 * they also prove the comparison BITES: a copy with a tool removed must differ, and an
 * unclassified tool must publish as consequential.
 */
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..", "..");
const DOC = path.join(ROOT, "docs", "mcp-tool-inventory.md");
const GEN = pathToFileURL(
  path.join(ROOT, "infra", "gen_mcp_tool_inventory.mjs")
).href;

async function gen() {
  return import(GEN);
}

test("the published inventory matches the servers, tool for tool", async () => {
  const g = await gen();
  const generated = await g.realDoc();
  const onDisk = fs.readFileSync(DOC, "utf8");

  // Compare line sets so a trailing-newline difference is not a false failure while a
  // missing or added tool still is.
  const a = generated.trim().split("\n");
  const b = onDisk.trim().split("\n");
  const missingFromDoc = a.filter((line) => !b.includes(line));
  const extraInDoc = b.filter((line) => !a.includes(line));
  assert.deepEqual(
    { missingFromDoc, extraInDoc },
    { missingFromDoc: [], extraInDoc: [] },
    "docs/mcp-tool-inventory.md is stale — run: node infra/gen_mcp_tool_inventory.mjs --write"
  );
});

test("every tool has a purpose, a schema, a unique name, and an effect", async () => {
  const g = await gen();
  const inventory = await g.collect();
  const seen = new Set();
  for (const server of inventory) {
    assert.ok(server.tools.length > 0, `${server.label} declares no tools`);
    for (const tool of server.tools) {
      assert.ok(!seen.has(tool.name), `duplicate tool name across servers: ${tool.name}`);
      seen.add(tool.name);
      assert.ok(tool.purpose && tool.purpose !== "(no description)", `${tool.name}: no purpose`);
      assert.ok(tool.hasSchema, `${tool.name}: no usable object inputSchema`);
      assert.ok(
        tool.effect === "read-only" || tool.effect === "consequential",
        `${tool.name}: effect must be one of the two`
      );
      assert.ok(tool.why, `${tool.name}: no reason recorded for its effect`);
      assert.ok(
        !tool.unclassified,
        `${tool.name} is unclassified: add it to EFFECT in infrastructure/gen_mcp_tool_inventory.mjs ` +
          "with a reason, or mark it read-only in the server. It publishes as consequential until then."
      );
    }
  }
});

test("the check bites: removing a tool changes the page, an unclassified tool is consequential", async () => {
  const g = await gen();
  const inventory = await g.collect();
  const published = await g.realDoc();

  const trimmed = JSON.parse(JSON.stringify(inventory));
  const dropped = trimmed[0].tools.pop();
  assert.notEqual(g.render(trimmed), published, "a removed tool must change the page");
  assert.ok(
    !g.render(trimmed).includes(`| \`${dropped.name}\` |`),
    `${dropped.name} still appears after removal`
  );

  const classification = g.classify("brand_new_tool", { name: "brand_new_tool" });
  assert.equal(classification.effect, "consequential", "unknown tools must default to consequential");
  assert.equal(classification.unclassified, true);
});

test("the counts in the page are the counts the servers report", async () => {
  const g = await gen();
  const inventory = await g.collect();
  const page = fs.readFileSync(DOC, "utf8");
  for (const server of inventory) {
    const row = page.match(new RegExp(`\\| \`${server.label}\` \\| (\\d+) \\|`));
    assert.ok(row, `no counts row for ${server.label}`);
    assert.equal(
      Number(row[1]),
      server.tools.length,
      `${server.label}: page says ${row[1]}, server says ${server.tools.length}`
    );
  }
});
