/**
 * Per-company voice/communication config (§3): persisted in ai.json,
 * read back through the company API the doors consume, references only,
 * unknown fields and literal keys refused by field name, no invented
 * provider/voice default, independent per company/provider.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

async function signup(api, business) {
  const c = client(api.origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin: api.origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200);
  const slug = ver.json.company;
  const keys = api.keys(slug);
  return { slug, headers: { "x-api-key": keys.owner } };
}

test("voice config: absent is null (no invented default), saved per company, survives restart", async () => {
  const first = await startApi();
  let a, b;
  try {
    a = await signup(first, "Voice Alpha");
    b = await signup(first, "Voice Beta");
    const c = client(first.origin);

    const unset = await c.req("GET", `/settings/${a.slug}`, { headers: a.headers });
    assert.equal(unset.status, 200);
    assert.equal(unset.json.voice.voice_profile, null);
    assert.equal(unset.json.voice.language, null);
    assert.equal(unset.json.voice.greeting_enabled, null);
    assert.deepEqual(unset.json.voice.channels, []);
    assert.equal(unset.json.voice.credential_ref, null);

    const putA = await c.req("PUT", `/settings/${a.slug}`, {
      headers: a.headers,
      body: { voice: {
        voice_profile: "kokoro:af_bella", language: "en-GB", greeting_enabled: true,
        channels: ["phone", "chat"],
        door_endpoints: { voice: "npub1qqtestvoiceendpoint", chat: "sid_voice-alpha-chat" },
        credential_ref: "env:ELEVENLABS_API_KEY",
      } },
    });
    assert.equal(putA.status, 200, JSON.stringify(putA.json));
    assert.equal(putA.json.voice.voice_profile, "kokoro:af_bella");

    const putB = await c.req("PUT", `/settings/${b.slug}`, {
      headers: b.headers,
      body: { voice: { voice_profile: "elevenlabs:21m00Tcm4TlvDq8ikWAM", language: "de", greeting_enabled: false, channels: ["messaging"] } },
    });
    assert.equal(putB.status, 200, JSON.stringify(putB.json));

    const gotA = await c.req("GET", `/settings/${a.slug}`, { headers: a.headers });
    assert.equal(gotA.json.voice.language, "en-GB");
    assert.deepEqual(gotA.json.voice.channels, ["phone", "chat"]);
    assert.equal(gotA.json.voice.door_endpoints.voice, "npub1qqtestvoiceendpoint");
    const gotB = await c.req("GET", `/settings/${b.slug}`, { headers: b.headers });
    assert.equal(gotB.json.voice.voice_profile, "elevenlabs:21m00Tcm4TlvDq8ikWAM");
    assert.equal(gotB.json.voice.language, "de");
    assert.equal(gotB.json.voice.credential_ref, null, "B never inherits A's ref");

    const onDisk = readFileSync(join(first.root, "companies", a.slug, "ai.json"), "utf8");
    assert.ok(onDisk.includes("env:ELEVENLABS_API_KEY"), "the reference is stored");
    assert.ok(!onDisk.includes("sk-"), "no literal key material on disk");
  } finally { await first.stop(); }

  const second = await startApi({ HELIX_TEST_ROOT: first.root });
  try {
    const c = client(second.origin);
    const got = await c.req("GET", `/settings/${a.slug}`, { headers: a.headers });
    assert.equal(got.json.voice.voice_profile, "kokoro:af_bella", "voice config survives restart");
  } finally { await second.stop(); }
});

test("voice config refuses literal keys and unknown fields by name, echoing nothing", async () => {
  const api = await startApi();
  try {
    const co = await signup(api, "Voice Gamma");
    const c = client(api.origin);
    const LITERAL = "test-literal-secret-value-do-not-echo";

    const litRef = await c.req("PUT", `/settings/${co.slug}`, { headers: co.headers, body: { voice: { credential_ref: LITERAL } } });
    assert.equal(litRef.status, 400); assert.equal(litRef.json.field, "voice.credential_ref");
    assert.ok(!JSON.stringify(litRef.json).includes(LITERAL));

    const litKey = await c.req("PUT", `/settings/${co.slug}`, { headers: co.headers, body: { voice: { api_key: LITERAL } } });
    assert.equal(litKey.status, 400); assert.equal(litKey.json.field, "voice.api_key");
    assert.ok(!JSON.stringify(litKey.json).includes(LITERAL));

    const unknown = await c.req("PUT", `/settings/${co.slug}`, { headers: co.headers, body: { voice: { volume: 3 } } });
    assert.equal(unknown.status, 400); assert.equal(unknown.json.field, "voice.volume");

    const badChannel = await c.req("PUT", `/settings/${co.slug}`, { headers: co.headers, body: { voice: { channels: ["carrier-pigeon"] } } });
    assert.equal(badChannel.status, 400); assert.equal(badChannel.json.field, "voice.channels");

    const badDoor = await c.req("PUT", `/settings/${co.slug}`, { headers: co.headers, body: { voice: { door_endpoints: { fax: "sid_fax" } } } });
    assert.equal(badDoor.status, 400);

    const after = await c.req("GET", `/settings/${co.slug}`, { headers: co.headers });
    assert.equal(after.json.voice.voice_profile, null, "refused saves wrote nothing");
    const aiFile = join(api.root, "companies", co.slug, "ai.json");
    assert.ok(!existsSync(aiFile) || !readFileSync(aiFile, "utf8").includes(LITERAL), "no literal on disk");
  } finally { await api.stop(); }
});
