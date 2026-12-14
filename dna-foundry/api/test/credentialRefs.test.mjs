/**
 * The reference grammar and resolver, unit-tested against the built module.
 *
 * These are the rules the whole credential story rests on: a literal is refused, a
 * refusal names the field and never the value, an env reference names its variable,
 * a file reference can read a dotted path, and vault/kms are refused loudly rather
 * than resolving to undefined (which would send a provider call with no credential
 * and call the resulting 401 an auth problem).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { parseRef, resolveRef, isRef, describeRef, redact, CredentialRefError, CredentialUnresolvedError } =
  require("../dist/services/credentials.js");

const SECRET = "sk-test-abcdef0123456789";

test("each scheme parses into a kind and a target", () => {
  assert.deepEqual(parseRef("env:OPENAI_API_KEY", "keys.openai"), {
    kind: "env", target: "OPENAI_API_KEY", raw: "env:OPENAI_API_KEY",
  });
  const file = parseRef("file:/etc/helix/secrets.json#providers.openai", "keys.openai");
  assert.equal(file.kind, "file");
  assert.equal(file.target, "/etc/helix/secrets.json");
  assert.equal(file.field, "providers.openai");
  const vault = parseRef("vault:helix/acme#openai", "keys.openai");
  assert.equal(vault.target, "helix/acme");
  assert.equal(vault.field, "openai");
  assert.equal(parseRef("kms:alias/openai", "keys.openai").kind, "kms");
});

test("a literal is refused with the field named and the value absent", () => {
  for (const literal of [SECRET, "OPENAI_API_KEY", "  ", "Bearer xyz"]) {
    let err;
    try {
      parseRef(literal, "keys.openai");
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof CredentialRefError, `${literal} should be refused`);
    assert.equal(err.field, "keys.openai");
    assert.match(err.message, /credential reference/);
    if (literal.trim()) assert.ok(!err.message.includes(literal.trim()), "the refusal echoed the value");
  }
});

test("malformed references are refused by shape, not repaired", () => {
  for (const bad of ["env:lower", "env:", "file:relative", "file:/a/../b", "vault:item", "kms:"]) {
    assert.throws(() => parseRef(bad, "keys.x"), CredentialRefError, bad);
  }
});

test("an env reference resolves to the variable, and a missing one names the variable", () => {
  const ref = parseRef("env:MY_TEST_KEY", "keys.groq");
  assert.equal(resolveRef(ref, { field: "keys.groq", env: { MY_TEST_KEY: SECRET } }), SECRET);
  assert.throws(
    () => resolveRef(ref, { field: "keys.groq", env: {} }),
    (e) => e instanceof CredentialUnresolvedError && /MY_TEST_KEY/.test(e.message) && !e.message.includes(SECRET),
  );
});

test("a file reference reads plain content or a dotted path, and never guesses", () => {
  const dir = mkdtempSync(join(tmpdir(), "creds-"));
  const plain = join(dir, "plain");
  writeFileSync(plain, SECRET + "\n", { mode: 0o600 });
  assert.equal(resolveRef(parseRef(`file:${plain}`, "f"), { field: "f" }), SECRET);

  const json = join(dir, "secrets.json");
  writeFileSync(json, JSON.stringify({ providers: { openai: SECRET } }), { mode: 0o600 });
  assert.equal(resolveRef(parseRef(`file:${json}#providers.openai`, "f"), { field: "f" }), SECRET);

  for (const ref of [`file:${json}#providers.missing`, `file:${json}#providers`, `file:${dir}/nope`]) {
    assert.throws(
      () => resolveRef(parseRef(ref, "f"), { field: "f" }),
      (e) => e instanceof CredentialUnresolvedError && !e.message.includes(SECRET),
      ref,
    );
  }
});

test("vault and kms are refused until an adapter exists, not resolved to nothing", () => {
  for (const ref of ["vault:helix/acme#openai", "kms:alias/openai"]) {
    const parsed = parseRef(ref, "keys.openai");
    assert.throws(
      () => resolveRef(parsed, { field: "keys.openai" }),
      (e) => e instanceof CredentialUnresolvedError && /no adapter/.test(e.message),
      ref,
    );
  }
});

test("the public description is the reference, and redact is one word", () => {
  assert.deepEqual(describeRef(parseRef("env:OPENAI_API_KEY", "f")), { kind: "env", target: "OPENAI_API_KEY" });
  assert.equal(redact(SECRET), "[redacted]");
  assert.equal(redact(undefined), "[redacted]");
  assert.equal(isRef("env:A_B"), true);
  assert.equal(isRef(SECRET), false);
});
