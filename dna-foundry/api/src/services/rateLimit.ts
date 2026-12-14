/**
 * rateLimit.ts — config-driven admission control for the API's consequential
 * doors (MASTER §13): extraction (spends provider calls), call-session mint
 * (spends a call credential/code use), bundle promote (publishes a signed
 * projection), and signup (creates companies). A door over its limit is
 * refused with a named, counted code BEFORE any execution, provider call,
 * spend or approval token is touched.
 *
 * Config shape (JSON file, HELIX_RATE_LIMITS_FILE, default
 * /etc/helix/rate-limits.json):
 *   { "version": 1,
 *     "defaults": { "max_requests": N, "window_seconds": S },
 *     "doors":    { "<door>": { "max_requests": N, "window_seconds": S } },
 *     "max_keys": N }
 * A missing file means the stated defaults below. A file that is present but
 * invalid refuses to load (boot fails naming file and field): silently
 * running unlimited because the limits file is broken would be the exact
 * failure this door exists to prevent.
 *
 * The DEFAULT numbers are shipping defaults, NOT decided policy. No owner
 * choice was available when they were written, so they are deliberately
 * visible here and in docs/rate-limits.md, and changing them is a config
 * edit, not a code edit.
 *
 * State is in-process and per-instance: fixed-window counters in a bounded
 * map (expired windows reset on access; the map never exceeds max_keys —
 * expired buckets go first, then the oldest window). A restart clears it.
 * This is abuse friction, not a network DDoS defence; that belongs to the
 * host/network layer in front of the loopback listener.
 */
import * as fs from "fs";

export interface RateLimitRule {
  max_requests: number;
  window_seconds: number;
}

export interface RateLimitConfig {
  version: 1;
  defaults: RateLimitRule;
  doors: Record<string, RateLimitRule>;
  max_keys: number;
}

/** Stated shipping defaults — flagged undecided policy (see header). */
export const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  version: 1,
  defaults: { max_requests: 600, window_seconds: 60 },
  doors: {
    // Extraction spends provider calls (5 credits each against the daily
    // meter); 10/hour/company sits under that meter's daily cap.
    extract: { max_requests: 10, window_seconds: 3600 },
    // Minting a call session spends a credential/code use each time. This is
    // the volume guard; the tighter per-code attempt limiter in callCodes.ts
    // still owns code-guessing refusals (call_code_rate_limited).
    "call-session": { max_requests: 120, window_seconds: 60 },
    // Promote publishes a signed projection; an owner clicking twice in a
    // panic should not be able to mint a stream of bundles.
    "bundle-promote": { max_requests: 10, window_seconds: 60 },
    // Signup options+verify per caller address.
    signup: { max_requests: 10, window_seconds: 60 },
  },
  max_keys: 10000,
};

export function rateLimitConfigPath(): string {
  return process.env.HELIX_RATE_LIMITS_FILE || "/etc/helix/rate-limits.json";
}

function bad(file: string, field: string, why: string): Error {
  return new Error(`rate-limit config ${file}: field "${field}" ${why}`);
}

function checkRule(file: string, field: string, raw: unknown): RateLimitRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw bad(file, field, "must be an object {max_requests, window_seconds}");
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r))
    if (k !== "max_requests" && k !== "window_seconds")
      throw bad(file, `${field}.${k}`, "is not a known rate-limit field");
  const max = r.max_requests;
  const win = r.window_seconds;
  if (!Number.isInteger(max) || (max as number) <= 0 || (max as number) > 1_000_000)
    throw bad(file, `${field}.max_requests`, "must be a positive integer");
  if (!Number.isInteger(win) || (win as number) <= 0 || (win as number) > 31_536_000)
    throw bad(file, `${field}.window_seconds`, "must be a positive integer");
  return { max_requests: max as number, window_seconds: win as number };
}

export function parseRateLimitConfig(raw: unknown, file: string): RateLimitConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw bad(file, "(root)", "must be a JSON object");
  const c = raw as Record<string, unknown>;
  for (const k of Object.keys(c))
    if (!["version", "defaults", "doors", "max_keys"].includes(k))
      throw bad(file, k, "is not a known rate-limit field");
  if (c.version !== 1) throw bad(file, "version", `must be 1, got ${JSON.stringify(c.version)}`);
  const defaults = checkRule(file, "defaults", c.defaults ?? DEFAULT_RATE_LIMIT_CONFIG.defaults);
  const doorsRaw = c.doors ?? {};
  if (!doorsRaw || typeof doorsRaw !== "object" || Array.isArray(doorsRaw))
    throw bad(file, "doors", "must be an object of door name to rule");
  const doors: Record<string, RateLimitRule> = {};
  for (const [name, rule] of Object.entries(doorsRaw as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw bad(file, `doors.${name}`, "door names are lowercase words with hyphens");
    doors[name] = checkRule(file, `doors.${name}`, rule);
  }
  const maxKeys = c.max_keys ?? DEFAULT_RATE_LIMIT_CONFIG.max_keys;
  if (!Number.isInteger(maxKeys) || (maxKeys as number) <= 0 || (maxKeys as number) > 1_000_000)
    throw bad(file, "max_keys", "must be a positive integer");
  return { version: 1, defaults, doors, max_keys: maxKeys as number };
}

export function loadRateLimitConfig(file: string = rateLimitConfigPath()): RateLimitConfig {
  if (!fs.existsSync(file)) return structuredClone(DEFAULT_RATE_LIMIT_CONFIG);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw bad(file, "(file)", `is not readable JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  return parseRateLimitConfig(raw, file);
}

export type RateDecision =
  | { allowed: true; remaining: number }
  | {
      allowed: false;
      code: "rate_limit_exceeded";
      door: string;
      retry_after_seconds: number;
      limit: number;
      window_seconds: number;
    };

interface Bucket {
  count: number;
  windowStart: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  /** Every refusal ever handed out by this instance. Counted, never per-key persisted. */
  refusals = 0;
  private readonly nowFn: () => number;

  constructor(
    readonly config: RateLimitConfig,
    nowFn: () => number = () => Date.now(),
  ) {
    this.nowFn = nowFn;
  }

  ruleFor(door: string): RateLimitRule {
    return this.config.doors[door] ?? this.config.defaults;
  }

  private evict(now: number): void {
    if (this.buckets.size < this.config.max_keys) return;
    // Expired windows first (they carry no protection anyway), then oldest.
    for (const [k, b] of this.buckets) {
      if (this.buckets.size < this.config.max_keys) break;
      if (now - b.windowStart >= this.config.defaults.window_seconds * 1000) this.buckets.delete(k);
    }
    if (this.buckets.size < this.config.max_keys) return;
    const oldestFirst = [...this.buckets.entries()].sort((a, b) => a[1].windowStart - b[1].windowStart);
    for (const [k] of oldestFirst) {
      if (this.buckets.size < this.config.max_keys) break;
      this.buckets.delete(k);
    }
  }

  /** Charge one attempt against (door, key). Refusal happens here, before the caller runs anything. */
  check(door: string, key: string): RateDecision {
    const rule = this.ruleFor(door);
    const now = this.nowFn();
    const windowMs = rule.window_seconds * 1000;
    const id = `${door}\0${key}`;
    let b = this.buckets.get(id);
    if (!b || now - b.windowStart >= windowMs) {
      this.evict(now);
      b = { count: 0, windowStart: now };
      this.buckets.set(id, b);
    }
    b.count += 1;
    if (b.count > rule.max_requests) {
      this.refusals += 1;
      return {
        allowed: false,
        code: "rate_limit_exceeded",
        door,
        retry_after_seconds: Math.max(1, Math.ceil((b.windowStart + windowMs - now) / 1000)),
        limit: rule.max_requests,
        window_seconds: rule.window_seconds,
      };
    }
    return { allowed: true, remaining: rule.max_requests - b.count };
  }

  stats(): { keys_tracked: number; refusals: number } {
    return { keys_tracked: this.buckets.size, refusals: this.refusals };
  }
}

let singleton: RateLimiter | null = null;

/** Process-wide limiter from config. Loaded once (boot); a broken config file fails boot loudly. */
export function rateLimiter(): RateLimiter {
  if (!singleton) singleton = new RateLimiter(loadRateLimitConfig());
  return singleton;
}

/** Test hook: swap the process limiter (the harness boots a fresh process per suite anyway). */
export function setRateLimiterForTest(l: RateLimiter | null): void {
  singleton = l;
}
