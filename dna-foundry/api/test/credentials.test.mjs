/**
 * Credentials are REFERENCES. The settings files hold a pointer, the value lives
 * somewhere that exists to hold it, and a literal is refused rather than stored.
 *
 * The tests that matter here are the refusals: a settings endpoint that accepts any
 * string is a settings endpoint that will eventually accept an API key, and a
 * validation error that quotes the rejected value has logged it.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const api = await startApi();
test.after(() => api.stop());

let seq = 0;
async function signup(business) {
  const c = client(api.origin);
  const ip = { "x-real-ip": `10.31.0.${++seq}` };
  const opts = await c.req("POST", "/auth/signup/options", { headers: ip, body: { business } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({
    challenge: opts.json.options.challenge,
    origin: api.origin,
    rpId: "127.0.0.1",
    cred,
  });
  const ver = await c.req("POST", "/auth/signup/verify", { headers: ip, body: { response: resp } });
  return { c, slug: ver.json.company, keys: api.keys(ver.json.company) };
}

const secret = "sk-test-not-a-real-key-0123456789";

test("a literal key is refused, with the field named and the value absent", async () => {
  const h = await signup("Refuse Literals Ltd");
  const res = await h.c.req("PUT", "/settings", {
    headers: { "x-api-key": h.keys.company },
    body: { keys: { openai: secret } },
  });
  assert.equal(res.status, 400);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.field, "keys.openai", "the error names the field an operator must fix");
  assert.match(res.json.error, /credential reference/);
  // The whole point: the refusal must not echo what it refused.
  assert.ok(!JSON.stringify(res.json).includes(secret), "the refusal echoed the key");
  // And nothing was written: the file may not exist, and must not contain the value.
  const file = join(api.root, "settings.json");
  if (existsSync(file)) assert.ok(!readFileSync(file, "utf8").includes(secret));
});

test("a reference is stored as a reference, and the file never holds a secret", async () => {
  const h = await signup("Refs Only Ltd");
  const res = await h.c.req("PUT", "/settings", {
    headers: { "x-api-key": h.keys.company },
    body: { keys: { openai: "env:OPENAI_API_KEY", deepseek: "file:/etc/helix/secrets.json#providers.deepseek" } },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.providers.openai.ref, "env:OPENAI_API_KEY");
  assert.equal(res.json.providers.openai.refKind, "env");
  assert.equal(res.json.providers.deepseek.refKind, "file");
  assert.equal(res.json.providers.openai.legacy, false);
  // `hint` used to be seven characters of the key. It must be gone.
  assert.ok(!("hint" in res.json.providers.openai), "the public view still exposes a key hint");

  const onDisk = JSON.parse(readFileSync(join(api.root, "settings.json"), "utf8"));
  assert.equal(onDisk.key_refs.openai, "env:OPENAI_API_KEY");
  assert.equal(onDisk.keys, undefined, "the legacy keys map must not be written back");
  assert.ok(!readFileSync(join(api.root, "settings.json"), "utf8").includes("sk-"));
});

test("a vault or kms reference is accepted to store but not used until an adapter exists", async () => {
  const h = await signup("Vault Agency");
  const put = await h.c.req("PUT", "/settings", {
    headers: { "x-api-key": h.keys.company },
    body: { keys: { openai: "vault:helix/acme#openai", groq: "kms:alias/groq" } },
  });
  assert.equal(put.status, 200, "a reference we cannot resolve is still a valid reference to store");
  assert.equal(put.json.providers.openai.refKind, "vault");
  assert.equal(put.json.providers.groq.refKind, "kms");
  assert.equal(put.json.providers.openai.hasKey, false, "an unresolvable reference must not claim a usable key");
});

test("a malformed reference is refused with a reason about the reference, not a guess", async () => {
  const h = await signup("Malformed Ltd");
  for (const bad of ["env:lower", "file:relative/path", "vault:no-field", "OPENAI_API_KEY"]) {
    const res = await h.c.req("PUT", "/settings", {
      headers: { "x-api-key": h.keys.company },
      body: { keys: { openai: bad } },
    });
    assert.equal(res.status, 400, `${bad} should be refused`);
    assert.ok(!JSON.stringify(res.json).includes(bad), `${bad} was echoed back`);
  }
});

test("a literal key left in a legacy settings file is reported and refused, not used", async () => {
  const h = await signup("Legacy File Ltd");
  // This is the pre-migration shape, written the way an old deployment left it.
  const file = join(api.root, "settings.json");
  const legacy = { provider: "openai", model: "gpt-4o-mini", keys: { openai: secret } };
  // A restart is how the loader sees it; write then restart cheaply by re-using boot path.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(file, JSON.stringify(legacy, null, 2), { mode: 0o600 });

  // A running process has its own copy of the file, so the rule is asserted through a
  // fresh boot: that is the state an operator's next restart will see.
  const fresh = await startApi({ HELIX_TEST_ROOT: api.root });
  try {
    const c2 = client(fresh.origin);
    const get = await c2.req("GET", "/settings", { headers: { "x-api-key": h.keys.company } });
    assert.equal(get.status, 200);
    assert.equal(get.json.providers.openai.legacy, true, "the literal must be reported as legacy");
    assert.equal(get.json.legacy.count, 1);
    assert.deepEqual(get.json.legacy.providers, ["openai"]);
    assert.equal(get.json.providers.openai.hasKey, false, "a legacy literal must not be treated as a usable key");
    assert.ok(!JSON.stringify(get.json).includes(secret), "the public view leaked the legacy key");
    assert.match(get.json.legacy.reason, /migrate-settings-keys\.py/);
  } finally {
    await fresh.stop();
  }
});

test("a business credential is a reference too, and a refused one writes nothing", async () => {
  const h = await signup("Business Refs Ltd");
  const put = await h.c.req("PUT", `/settings/${h.slug}`, {
    headers: { "x-api-key": h.keys.company },
    body: { keys: { openai: secret } },
  });
  assert.equal(put.status, 400);
  assert.equal(put.json.field, "keys.openai");
  const aiPath = join(api.companies, h.slug, "ai.json");
  if (existsSync(aiPath)) assert.ok(!readFileSync(aiPath, "utf8").includes(secret));

  const ok = await h.c.req("PUT", `/settings/${h.slug}`, {
    headers: { "x-api-key": h.keys.company },
    body: { keys: { openai: "env:OPENAI_API_KEY" } },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.keys.openai.ref, "env:OPENAI_API_KEY");
  assert.ok(!("hint" in ok.json.keys.openai));
  const mode = statSync(aiPath).mode & 0o777;
  assert.equal(mode, 0o600, "a tenant file that names credentials stays owner-readable only");
});
