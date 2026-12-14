/**
 * The dashboard must store no credential in web storage (owner decision
 * 2026-12-14, completing the earlier localStorage migration). Source may
 * not call localStorage/sessionStorage at all; the built bundle, when
 * present, must not contain a web-storage write of a credential.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
}

test("dashboard source never writes to web storage", () => {
  const files = walk(join(root, "src")).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.length > 10);
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    assert.ok(!/(localStorage|sessionStorage)\s*\.\s*(setItem|getItem|removeItem)/.test(src), `${f} uses web storage`);
    assert.ok(!/localStorage\s*\[\s*['"`]/.test(src), `${f} indexes localStorage`);
  }
});

test("built dashboard bundle stores no credential in web storage", () => {
  const dist = join(root, "dist", "assets");
  if (!existsSync(dist)) return; // npm run build produces it; source test above always runs
  for (const f of walk(dist).filter((x) => x.endsWith(".js"))) {
    const js = readFileSync(f, "utf8");
    assert.ok(!/localStorage/.test(js) || !/setItem/.test(js), "built bundle writes to localStorage");
    assert.ok(!/(api[_-]?key|authorization|bearer)[^;]{0,80}localStorage/i.test(js), "credential near web storage in bundle");
  }
});
