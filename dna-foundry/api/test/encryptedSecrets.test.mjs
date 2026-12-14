/**
 * Encrypted credential store (owner decision 2026-12-14): AES-256-GCM,
 * env-held 32-byte master key, fail closed, plaintext legacy never read,
 * and no secret value in any error message.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { API_DIR } from "./helpers/apiHarness.mjs";

const load = createRequire(join(API_DIR, "test/encryptedSecrets.test.mjs"));
const store = load(join(API_DIR, "dist/services/secretStore.js"));
const registry = load(join(API_DIR, "dist/services/providerRegistry.js"));

const SECRET = "sk-encrypted-store-test-value-0123456789";
const REF = "secret://llm/deepseek#api_key";
const KEY_A = "ab".repeat(32);
const KEY_B = "cd".repeat(32);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "helix-secrets-"));
  const enc = join(root, "secrets.enc.json");
  const plain = join(root, "secrets.json");
  process.env.HELIX_SECRETS_ENC_FILE = enc;
  process.env.HELIX_SECRETS_FILE = plain;
  process.env.HELIX_SECRETS_KEY = KEY_A;
  writeFileSync(plain, JSON.stringify({ [REF]: SECRET }));
  return { root, enc, plain };
}

test("encrypt/decrypt round-trip; the file on disk holds no value", () => {
  const { enc } = setup();
  store.writeEncryptedStore({ [REF]: SECRET });
  const onDisk = readFileSync(enc, "utf8");
  assert.ok(!onDisk.includes(SECRET), "ciphertext file must not contain the value");
  assert.equal(store.readSecretStore()[REF], SECRET);
  assert.equal(registry.hasCredential(REF), true);
  assert.equal(registry.resolveCredential(REF), SECRET);
});

test("missing master key refuses and names the ref, never a value", () => {
  setup();
  store.writeEncryptedStore({ [REF]: SECRET });
  delete process.env.HELIX_SECRETS_KEY;
  assert.equal(store.hasSecretRef(REF), false);
  assert.equal(registry.hasCredential(REF), false);
  assert.throws(() => registry.resolveCredential(REF), (e) => {
    assert.match(e.message, /HELIX_SECRETS_KEY/); assert.ok(e.message.includes(REF));
    assert.ok(!e.message.includes(SECRET)); return true;
  });
});

test("wrong key and tampered ciphertext are refused, fail closed", () => {
  const { enc } = setup();
  store.writeEncryptedStore({ [REF]: SECRET });
  process.env.HELIX_SECRETS_KEY = KEY_B;
  assert.equal(store.hasSecretRef(REF), false);
  assert.throws(() => store.resolveSecretRef(REF), /could not be decrypted/);
  process.env.HELIX_SECRETS_KEY = KEY_A;
  const env = JSON.parse(readFileSync(enc, "utf8"));
  env.ciphertext = Buffer.from("tampered-tampered").toString("base64");
  writeFileSync(enc, JSON.stringify(env));
  assert.equal(store.hasSecretRef(REF), false);
  assert.throws(() => registry.resolveCredential(REF), (e) => !e.message.includes(SECRET));
});

test("the legacy plaintext file is never read as a fallback", () => {
  const { enc } = setup(); // plaintext exists with the value; no encrypted file yet
  void enc;
  assert.equal(store.hasSecretRef(REF), false);
  assert.throws(() => store.resolveSecretRef(REF), (e) => {
    assert.ok(e.message.includes(REF)); assert.ok(!e.message.includes(SECRET)); return true;
  });
});
