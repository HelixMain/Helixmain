/**
 * callCodes.ts — per-company call access codes (owner decision 2026-12-14:
 * NO anonymous use of the public call page).
 *
 * A code is a helix.invite-token/1 token: purpose "call-access" inside the
 * signed body, signed Ed25519 with the PER-COMPANY identity key
 * (HELIX_IDENTITY_KEY family: /etc/helix/identity/<company>.ed25519.key,
 * 0600; never the bundle key). At rest only sha256(code) is stored, with
 * expiry, revocation and a bounded use count, in <company>/call-codes.json
 * (0600, outside git), so revocation and exhaustion survive a restart.
 * Code values are returned once at mint and never logged or listed.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export const CALL_CODE_SCHEMA = "helix.invite-token/1";
export const CALL_CODE_PURPOSE = "call-access";

export class CallCodeError extends Error {
  code: string; status: number;
  constructor(code: string, message: string, status = 403) { super(message); this.code = code; this.status = status; }
}

export interface CallCodeRecord {
  id: string; hash: string; label: string; createdAt: string;
  expiresAt: string; revokedAt: string | null; uses: number; maxUses: number;
}
interface Store { version: 1; codes: CallCodeRecord[] }

function storePath(companiesRoot: string, company: string): string {
  return path.join(companiesRoot, company, "call-codes.json");
}
function loadStore(companiesRoot: string, company: string): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(companiesRoot, company), "utf8")) as Store;
    if (!Array.isArray(raw.codes)) return { version: 1, codes: [] };
    return { version: 1, codes: raw.codes };
  } catch { return { version: 1, codes: [] }; }
}
function saveStore(companiesRoot: string, company: string, store: Store): void {
  const file = storePath(companiesRoot, company);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
const hashOf = (code: string) => crypto.createHash("sha256").update(code).digest("hex");

// ── per-company identity key (HELIX_IDENTITY_KEY) ──────────────────────────
let cached: { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject } | null = null;
let cachedFor = "";

export function identityKeyPath(company: string): string {
  const explicit = process.env.HELIX_IDENTITY_KEY?.trim();
  if (explicit && fs.existsSync(explicit) && !explicit.endsWith(".pub")) return explicit;
  const dir = process.env.HELIX_IDENTITY_KEY_DIR || "/etc/helix/identity";
  return path.join(dir, company + ".ed25519.key");
}
function identityKey(company: string) {
  const p = identityKeyPath(company);
  if (cached && cachedFor === p) return cached;
  let pem: string | null = null;
  try {
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.isSymbolicLink()) throw new CallCodeError("call_code_key_invalid", "identity key for this company is not a regular file", 500);
    if ((st.mode & 0o077) !== 0) throw new CallCodeError("call_code_key_invalid", "identity key for this company is group/world-readable; refusing (chmod 0600)", 500);
    pem = fs.readFileSync(p, "utf8");
  } catch (e) {
    if (e instanceof CallCodeError) throw e;
    pem = null;
  }
  if (!pem) {
    const kp = crypto.generateKeyPairSync("ed25519");
    pem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o750 });
    fs.writeFileSync(p, pem, { mode: 0o600 });
    fs.chmodSync(p, 0o600);
  }
  let privateKey: crypto.KeyObject;
  try { privateKey = crypto.createPrivateKey(pem); }
  catch { throw new CallCodeError("call_code_key_invalid", "identity key for this company is not a valid Ed25519 PEM", 500); }
  cached = { privateKey, publicKey: crypto.createPublicKey(privateKey) };
  cachedFor = p;
  return cached;
}
export function _resetIdentityKeyCache(): void { cached = null; cachedFor = ""; }

// ── mint / list / revoke ───────────────────────────────────────────────────
export function mintCallCode(companiesRoot: string, company: string, opts: { label?: unknown; ttlSeconds?: unknown; maxUses?: unknown }) {
  const label = typeof opts.label === "string" && opts.label.trim() ? opts.label.trim().slice(0, 80) : "call access";
  const ttl = Number(opts.ttlSeconds);
  const ttlSec = Number.isFinite(ttl) && ttl > 0 ? Math.min(ttl, 90 * 24 * 3600) : 7 * 24 * 3600;
  const mu = Number(opts.maxUses);
  const maxUses = Number.isFinite(mu) && mu >= 1 ? Math.min(Math.floor(mu), 10000) : 25;
  const now = Date.now();
  const body = {
    schema: CALL_CODE_SCHEMA, purpose: CALL_CODE_PURPOSE, company,
    jti: crypto.randomBytes(16).toString("hex"),
    iat: Math.floor(now / 1000), exp: Math.floor((now + ttlSec * 1000) / 1000), max_uses: maxUses,
  };
  const payload = Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), identityKey(company).privateKey).toString("base64url");
  const code = payload + "." + sig;
  const rec: CallCodeRecord = {
    id: body.jti, hash: hashOf(code), label, createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSec * 1000).toISOString(), revokedAt: null, uses: 0, maxUses,
  };
  const store = loadStore(companiesRoot, company);
  store.codes.push(rec);
  saveStore(companiesRoot, company, store);
  return { code, record: rec };
}

export function listCallCodes(companiesRoot: string, company: string) {
  return loadStore(companiesRoot, company).codes.map((r) => ({
    id: r.id, label: r.label, createdAt: r.createdAt, expiresAt: r.expiresAt,
    revokedAt: r.revokedAt, uses: r.uses, maxUses: r.maxUses,
    state: r.revokedAt ? "revoked" : Date.parse(r.expiresAt) <= Date.now() ? "expired" : r.uses >= r.maxUses ? "exhausted" : "active",
  }));
}

export function revokeCallCode(companiesRoot: string, company: string, id: string): CallCodeRecord | null {
  const store = loadStore(companiesRoot, company);
  const rec = store.codes.find((c) => c.id === id);
  if (!rec) return null;
  if (!rec.revokedAt) rec.revokedAt = new Date().toISOString();
  saveStore(companiesRoot, company, store);
  return rec;
}

// ── validation ─────────────────────────────────────────────────────────────
const attempts = new Map<string, number[]>();
export function callCodeAttemptAllowed(ip: string, perMin = 20): boolean {
  const now = Date.now();
  const arr = (attempts.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (arr.length >= perMin) { attempts.set(ip, arr); return false; }
  arr.push(now); attempts.set(ip, arr); return true;
}
export function _resetCallCodeAttempts(): void { attempts.clear(); }

function fail(code: string, msg: string, status = 403): never { throw new CallCodeError(code, msg, status); }

/** Validate without consuming (for rendering the page). */
export function validateCallCode(companiesRoot: string, company: string, code: unknown): CallCodeRecord {
  if (typeof code !== "string" || !code.trim()) fail("call_code_missing", "a call access code or sign-in is required", 401);
  const presented = code.trim();
  if (presented.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(presented)) fail("call_code_malformed", "call access code is malformed");
  const [payload, sig] = presented.split(".");
  let body: any;
  try { body = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")); }
  catch { fail("call_code_malformed", "call access code is malformed"); }
  if (!body || body.schema !== CALL_CODE_SCHEMA) fail("call_code_malformed", "call access code schema is not helix.invite-token/1");
  if (body.purpose !== CALL_CODE_PURPOSE) fail("call_code_purpose", "call access code purpose does not cover a call");
  if (body.company !== company) fail("call_code_wrong_company", "call access code was issued for another company");
  const key = identityKey(company);
  let okSig = false;
  try { okSig = crypto.verify(null, Buffer.from(payload, "utf8"), key.publicKey, Buffer.from(sig, "base64url")); } catch { okSig = false; }
  if (!okSig) fail("call_code_bad_signature", "call access code signature does not verify");
  const rec = loadStore(companiesRoot, company).codes.find((c) => c.id === body.jti);
  if (!rec) fail("call_code_unknown", "call access code is not recognised for this company");
  const given = Buffer.from(hashOf(presented)), want = Buffer.from(rec.hash);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) fail("call_code_unknown", "call access code is not recognised for this company");
  if (rec.revokedAt) fail("call_code_revoked", "call access code has been revoked");
  if (Date.parse(rec.expiresAt) <= Date.now() || (typeof body.exp === "number" && body.exp * 1000 <= Date.now())) fail("call_code_expired", "call access code has expired");
  if (rec.uses >= rec.maxUses) fail("call_code_exhausted", "call access code has no uses left");
  return rec;
}

/** Validate and spend one use (for minting a call session). */
export function consumeCallCode(companiesRoot: string, company: string, code: unknown): CallCodeRecord {
  const rec = validateCallCode(companiesRoot, company, code);
  const store = loadStore(companiesRoot, company);
  const fresh = store.codes.find((c) => c.id === rec.id);
  if (!fresh || fresh.revokedAt || fresh.uses >= fresh.maxUses) fail("call_code_exhausted", "call access code has no uses left");
  fresh.uses += 1;
  saveStore(companiesRoot, company, store);
  return fresh;
}
