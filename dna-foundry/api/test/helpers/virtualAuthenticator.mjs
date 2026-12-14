/**
 * Virtual passkey authenticator for tests — a real WebAuthn "none" attestation,
 * built by hand so the API's ACTUAL signup routes can be exercised without a
 * browser. Nothing here is a mock of our own code: the server runs the real
 * @simplewebauthn verification against these bytes.
 *
 * CBOR is implemented minimally (the subset a "none" attestation needs).
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

/** Minimal CBOR encoder: unsigned/negative ints, bytes, text, maps. */
function cborHead(major, value) {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 0x100) return Buffer.from([(major << 5) | 24, value]);
  if (value < 0x10000) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(value, 1);
  return b;
}

function cborInt(n) {
  return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n);
}

function cborBytes(buf) {
  return Buffer.concat([cborHead(2, buf.length), buf]);
}

function cborText(str) {
  const b = Buffer.from(str, "utf8");
  return Buffer.concat([cborHead(3, b.length), b]);
}

/** Map with insertion order preserved; keys are strings or ints. */
function cborMap(entries) {
  const parts = [cborHead(5, entries.length)];
  for (const [k, v] of entries) {
    parts.push(typeof k === "number" ? cborInt(k) : cborText(k));
    parts.push(v);
  }
  return Buffer.concat(parts);
}

const b64u = (buf) => Buffer.from(buf).toString("base64url");

/** One P-256 credential, the shape a platform authenticator would produce. */
export function newCredential(rpId) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = randomBytes(32);
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  // COSE_Key: {1:kty=2, 3:alg=-7, -1:crv=1, -2:x, -3:y}
  const coseKey = cborMap([
    [1, cborInt(2)],
    [3, cborInt(-7)],
    [-1, cborInt(1)],
    [-2, cborBytes(x)],
    [-3, cborBytes(y)],
  ]);
  return { privateKey, credId, coseKey };
}

/**
 * Registration response for `POST /auth/signup/verify`.
 * origin/RP id must match what the server was started with.
 */
export function registrationResponse({ challenge, origin, rpId, cred }) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.create",
      challenge,
      origin,
      crossOrigin: false,
    }),
    "utf8",
  );

  const rpIdHash = createHash("sha256").update(rpId).digest();
  // flags: UP (0x01) | UV (0x04) | AT (0x40) — user verification is required
  const flags = Buffer.from([0x45]);
  const counter = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16);
  const credIdLen = Buffer.alloc(2);
  credIdLen.writeUInt16BE(cred.credId.length);
  const authData = Buffer.concat([
    rpIdHash,
    flags,
    counter,
    aaguid,
    credIdLen,
    cred.credId,
    cred.coseKey,
  ]);

  const attestationObject = cborMap([
    ["fmt", cborText("none")],
    ["attStmt", cborMap([])],
    ["authData", cborBytes(authData)],
  ]);

  return {
    id: b64u(cred.credId),
    rawId: b64u(cred.credId),
    type: "public-key",
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
    response: {
      clientDataJSON: b64u(clientDataJSON),
      attestationObject: b64u(attestationObject),
    },
  };
}

/** Sign-in response for `POST /auth/login/verify` (assertion, no attestation). */
export function authenticationResponse({ challenge, origin, rpId, cred, signCount = 1 }) {
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge,
      origin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const rpIdHash = createHash("sha256").update(rpId).digest();
  const flags = Buffer.from([0x05]); // UP | UV
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount);
  const authData = Buffer.concat([rpIdHash, flags, counter]);

  const clientDataHash = createHash("sha256").update(clientDataJSON).digest();
  const signature = sign("sha256", Buffer.concat([authData, clientDataHash]), cred.privateKey);

  return {
    id: b64u(cred.credId),
    rawId: b64u(cred.credId),
    type: "public-key",
    clientExtensionResults: {},
    authenticatorAttachment: "platform",
    response: {
      clientDataJSON: b64u(clientDataJSON),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
      userHandle: null,
    },
  };
}
