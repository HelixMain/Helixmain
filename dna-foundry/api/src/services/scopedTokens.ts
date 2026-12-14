/**
 * scopedTokens.ts — bearer tokens with a scope, an expiry and a revocation state.
 *
 * Legacy per-company keys (api-keys.json) stay working: they are the pre-scoped
 * credential, bound to their tenant and level, with no expiry. New tokens are
 * minted per company, stored HASHED (sha256) in scoped-tokens.json beside the
 * company keys (0600, outside git). The value is returned once, at mint or at
 * first rotation, and never stored, logged or listed again.
 *
 * Rotation: a new token becomes active immediately; the old one keeps working
 * until a declared grace deadline, then is refused. Rotation can carry an
 * idempotency key: replaying it returns the same new token's metadata and
 * creates nothing. No repo file is edited to rotate: the store lives with the
 * company credentials on the host, and rotation is one API call.
 */
import * as fs from "fs";
import * as path from "path";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { HELIX_COMPANIES, listProvisionedCompanies } from "./companies";

export const SCOPED_TOKEN_SCOPES = [
  "read", "write", "cards:write", "settings:write",
  "tokens:read", "tokens:admin", "audit:read", "call:codes",
] as const;
export type ScopedTokenScope = (typeof SCOPED_TOKEN_SCOPES)[number];
export type ScopedTokenLevel = "company" | "owner";

export interface ScopedTokenRecord {
  id: string;
  tenant: string;
  label: string;
  scopes: string[];
  level: ScopedTokenLevel;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  graceUntil: string | null;
  rotatedTo: string | null;
}

/** What a list/detail response may show. No hash, no value. */
export interface ScopedTokenView {
  id: string;
  tenant: string;
  label: string;
  scopes: string[];
  level: ScopedTokenLevel;
  prefix: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  graceUntil: string | null;
  rotatedTo: string | null;
  state: "active" | "revoked" | "expired" | "grace";
}

interface Store {
  version: 1;
  tokens: ScopedTokenRecord[];
  rotations: Array<{ key: string; tenant: string; oldId: string; newId: string; graceUntil: string; createdAt: string }>;
}

export class ScopedTokenError extends Error {}

const MAX_TTL_SEC = 365 * 24 * 3600;
const MAX_GRACE_SEC = 24 * 3600;
const DEFAULT_TTL_SEC = 30 * 24 * 3600;

function storePath(tenant: string): string {
  return path.join(HELIX_COMPANIES, tenant, "scoped-tokens.json");
}
function loadStore(tenant: string): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(tenant), "utf8")) as Store;
    if (!Array.isArray(raw.tokens)) return { version: 1, tokens: [], rotations: [] };
    return { version: 1, tokens: raw.tokens, rotations: Array.isArray(raw.rotations) ? raw.rotations : [] };
  } catch {
    return { version: 1, tokens: [], rotations: [] };
  }
}
function saveStore(tenant: string, store: Store): void {
  const p = storePath(tenant);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(store, null, 2), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* platform without chmod */ }
}
export function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
export function validateScopes(input: unknown): string[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ScopedTokenError("scopes must be a non-empty list");
  }
  const allowed = new Set<string>(SCOPED_TOKEN_SCOPES);
  for (const s of input) {
    if (typeof s !== "string" || !allowed.has(s)) {
      throw new ScopedTokenError(`unknown scope ${JSON.stringify(s)}; allowed: ${SCOPED_TOKEN_SCOPES.join(", ")}`);
    }
  }
  return [...new Set(input as string[])];
}
function ttlSec(input: unknown): number {
  if (input === undefined || input === null) return DEFAULT_TTL_SEC;
  const n = Number(input);
  if (!Number.isInteger(n) || n < 60 || n > MAX_TTL_SEC) {
    throw new ScopedTokenError(`ttlSeconds must be an integer between 60 and ${MAX_TTL_SEC}`);
  }
  return n;
}
export function tokenState(rec: ScopedTokenRecord, now = Date.now()): ScopedTokenView["state"] {
  if (rec.revokedAt) return "revoked";
  if (Date.parse(rec.expiresAt) <= now) return "expired";
  if (rec.graceUntil && Date.parse(rec.graceUntil) > now) return "grace";
  if (rec.graceUntil && Date.parse(rec.graceUntil) <= now) return "revoked";
  return "active";
}
export function viewOf(rec: ScopedTokenRecord): ScopedTokenView {
  return {
    id: rec.id, tenant: rec.tenant, label: rec.label, scopes: [...rec.scopes],
    level: rec.level, prefix: `hk_sc_${rec.id}_`, createdAt: rec.createdAt,
    expiresAt: rec.expiresAt, revokedAt: rec.revokedAt, graceUntil: rec.graceUntil,
    rotatedTo: rec.rotatedTo, state: tokenState(rec),
  };
}
export function mintToken(tenant: string, opts: { label?: unknown; scopes: unknown; level?: unknown; ttlSeconds?: unknown }): { value: string; record: ScopedTokenRecord } {
  if (!tenant || tenant === "*") throw new ScopedTokenError("a tenant company id is required");
  const scopes = validateScopes(opts.scopes);
  const level: ScopedTokenLevel = opts.level === "owner" ? "owner" : "company";
  if (opts.level !== undefined && opts.level !== "company" && opts.level !== "owner") {
    throw new ScopedTokenError("level must be company or owner");
  }
  const label = typeof opts.label === "string" && opts.label.trim() ? opts.label.trim().slice(0, 80) : "scoped token";
  const id = randomBytes(6).toString("hex");
  const value = `hk_sc_${id}_${randomBytes(24).toString("hex")}`;
  const now = Date.now();
  const rec: ScopedTokenRecord = {
    id, tenant, label, scopes, level, tokenHash: hashToken(value),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlSec(opts.ttlSeconds) * 1000).toISOString(),
    revokedAt: null, graceUntil: null, rotatedTo: null,
  };
  const store = loadStore(tenant);
  store.tokens.push(rec);
  saveStore(tenant, store);
  return { value, record: rec };
}
export function listTokens(tenant: string): ScopedTokenRecord[] {
  return loadStore(tenant).tokens;
}
export function findToken(tenant: string, id: string): ScopedTokenRecord | null {
  return loadStore(tenant).tokens.find((t) => t.id === id) ?? null;
}
/** Which tenant owns this token id, if any — used to name a foreign rotation attempt. */
export function findTokenTenant(id: string): string | null {
  for (const tenant of listProvisionedCompanies()) {
    if (loadStore(tenant).tokens.some((t) => t.id === id)) return tenant;
  }
  return null;
}

export type ScopedLookup =
  | { record: ScopedTokenRecord; reason: "ok" }
  | { record: ScopedTokenRecord; reason: "expired" | "revoked" }
  | { record: null; reason: "unknown" };

/** Constant-time over every stored hash: no early exit, so no narrowing by timing. */
export function lookupScoped(presented: unknown): ScopedLookup {
  if (typeof presented !== "string" || !presented.startsWith("hk_sc_")) return { record: null, reason: "unknown" };
  const digest = Buffer.from(hashToken(presented), "hex");
  let hit: ScopedTokenRecord | null = null;
  for (const tenant of listProvisionedCompanies()) {
    for (const rec of loadStore(tenant).tokens) {
      const stored = Buffer.from(rec.tokenHash, "hex");
      if (stored.length === digest.length && timingSafeEqual(stored, digest)) hit = rec;
    }
  }
  if (!hit) return { record: null, reason: "unknown" };
  const now = Date.now();
  if (hit.revokedAt) return { record: hit, reason: "revoked" };
  if (hit.graceUntil && Date.parse(hit.graceUntil) <= now) return { record: hit, reason: "revoked" };
  if (Date.parse(hit.expiresAt) <= now) return { record: hit, reason: "expired" };
  return { record: hit, reason: "ok" };
}

export function revokeToken(tenant: string, id: string): ScopedTokenRecord | null {
  const store = loadStore(tenant);
  const rec = store.tokens.find((t) => t.id === id);
  if (!rec) return null;
  if (!rec.revokedAt) rec.revokedAt = new Date().toISOString();
  saveStore(tenant, store);
  return rec;
}

export function rotateToken(
  tenant: string, id: string, opts: { graceSeconds?: unknown; idempotencyKey?: unknown },
): { replay: boolean; old: ScopedTokenRecord; fresh: ScopedTokenRecord; value?: string } {
  const store = loadStore(tenant);
  const old = store.tokens.find((t) => t.id === id);
  if (!old) throw new ScopedTokenError("no such token for this tenant");
  const key = typeof opts.idempotencyKey === "string" && opts.idempotencyKey.trim() ? opts.idempotencyKey.trim().slice(0, 128) : null;
  if (key) {
    const prior = store.rotations.find((r) => r.key === key && r.oldId === id);
    if (prior) {
      const fresh = store.tokens.find((t) => t.id === prior.newId);
      if (fresh) return { replay: true, old, fresh };
    }
  }
  let grace = 3600;
  if (opts.graceSeconds !== undefined && opts.graceSeconds !== null) {
    grace = Number(opts.graceSeconds);
    if (!Number.isInteger(grace) || grace < 0 || grace > MAX_GRACE_SEC) {
      throw new ScopedTokenError(`graceSeconds must be an integer between 0 and ${MAX_GRACE_SEC}`);
    }
  }
  if (old.revokedAt) throw new ScopedTokenError("a revoked token cannot be rotated");
  const ttl = Math.max(60, Math.floor((Date.parse(old.expiresAt) - Date.now()) / 1000));
  const { value, record: fresh } = mintToken(tenant, { label: `${old.label} (rotated)`, scopes: old.scopes, level: old.level, ttlSeconds: ttl });
  const refreshed = loadStore(tenant);
  const prev = refreshed.tokens.find((t) => t.id === id)!;
  const graceUntil = new Date(Date.now() + grace * 1000).toISOString();
  prev.graceUntil = graceUntil;
  prev.rotatedTo = fresh.id;
  if (key) refreshed.rotations.push({ key, tenant, oldId: id, newId: fresh.id, graceUntil, createdAt: new Date().toISOString() });
  saveStore(tenant, refreshed);
  return { replay: false, old: prev, fresh, value };
}
