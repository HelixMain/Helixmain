/**
 * Durable public-call state: sessions, and the spend allowance behind them.
 *
 * Why this is on disk and not in a Map: the allowance is a business's money
 * going into an anonymous conversation. In memory, a `systemctl restart` (or a
 * crash, or a deploy) forgave every unfinished session, and a caller who simply
 * opened a new session started from zero. Both are reset bugs, so the state is
 * files under the company directory, written atomically, mode 0600.
 *
 * Two records, two jobs:
 *   call-sessions/<id>.json  — one conversation: history, turns, what it cost.
 *   call-budget/<key>.json   — the per-caller allowance that SPANS sessions, so
 *                              reconnecting does not mint a fresh budget.
 *
 * The caller key is a hash of the client address. It is deliberately not
 * cookie-based: a cookie is trivially cleared, and clearing it would be the same
 * reset bug in a different costume. The cost of that choice is that callers
 * behind one NAT share an allowance, which is the honest trade for a public door.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export interface CallSession {
  sessionId: string;
  companyId: string;
  history: string[];
  createdAt: number;
  updatedAt: number;
  spentUsd: number;
  turns: number;
  /** How this session was authorized: api-key | session | call-code | ... */
  accessVia?: string;
}

export interface CallBudget {
  companyId: string;
  callerKey: string;
  spentUsd: number;
  turns: number;
  sessions: number;
  firstSeenAt: number;
  updatedAt: number;
  /** Records expire so an old visitor is not punished forever. */
  expiresAt: number;
}

/** Allowance lifetime. Long enough to stop a scripted loop, short enough to forgive. */
function budgetTtlMs(): number {
  const hours = Number(process.env.HELIX_CALL_BUDGET_TTL_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3_600_000;
}

function budgetRoot(companiesRoot: string, companyId: string): string {
  return process.env.HELIX_CALL_BUDGET_DIR_OVERRIDE
    ? path.join(process.env.HELIX_CALL_BUDGET_DIR_OVERRIDE, companyId, "call-budget")
    : path.join(companiesRoot, companyId, "call-budget");
}

function sessionsRoot(companiesRoot: string, companyId: string): string {
  return process.env.HELIX_CALL_SESSIONS_DIR_OVERRIDE
    ? path.join(process.env.HELIX_CALL_SESSIONS_DIR_OVERRIDE, companyId)
    : path.join(companiesRoot, companyId, "call-sessions");
}

/** Write a JSON record so a reader never sees half a file. */
function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * The caller's budget key: a hash of the client address.
 *
 * `x-real-ip` first because the process sits behind a proxy that sets it; `req.ip`
 * is the fallback, and "unknown" is a shared bucket rather than a free pass.
 */
export function callerKey(req: { headers: Record<string, unknown>; ip?: string }): string {
  const raw = (req.headers["x-real-ip"] as string) || req.ip || "unknown";
  return crypto.createHash("sha256").update(String(raw)).digest("hex").slice(0, 32);
}

export function newCallSessionId(companyId: string): string {
  return `call-${companyId}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function sessionPath(companiesRoot: string, companyId: string, sessionId: string): string {
  // A session id is server-minted, but the path is still built from it, so the
  // charset is re-checked here: this function must be safe for any caller.
  if (!/^[A-Za-z0-9._-]{1,96}$/.test(sessionId)) throw new Error("invalid session id");
  return path.join(sessionsRoot(companiesRoot, companyId), `${sessionId}.json`);
}

export function readCallSession(
  companiesRoot: string,
  companyId: string,
  sessionId: string,
): CallSession | undefined {
  const rec = readJson<CallSession>(sessionPath(companiesRoot, companyId, sessionId));
  if (!rec || rec.companyId !== companyId) return undefined;
  return rec;
}

export function writeCallSession(companiesRoot: string, session: CallSession): void {
  writeAtomic(sessionPath(companiesRoot, session.companyId, session.sessionId), session);
}

/** Drop session files older than `ttlMs` (default 2h) so the directory cannot grow forever. */
export function pruneCallSessions(companiesRoot: string, companyId: string, ttlMs = 2 * 60 * 60 * 1000): number {
  const dir = sessionsRoot(companiesRoot, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return 0;
  }
  const cutoff = Date.now() - ttlMs;
  let removed = 0;
  for (const n of names) {
    const rec = readJson<CallSession>(path.join(dir, n));
    if (!rec || (rec.updatedAt ?? rec.createdAt) < cutoff) {
      try {
        fs.unlinkSync(path.join(dir, n));
        removed += 1;
      } catch {
        /* already gone */
      }
    }
  }
  return removed;
}

function budgetPath(companiesRoot: string, companyId: string, key: string): string {
  return path.join(budgetRoot(companiesRoot, companyId), `${key}.json`);
}

/** The caller's allowance record, or a fresh one. Expired records start over. */
export function readBudget(companiesRoot: string, companyId: string, key: string): CallBudget {
  const now = Date.now();
  const rec = readJson<CallBudget>(budgetPath(companiesRoot, companyId, key));
  if (rec && rec.companyId === companyId && rec.expiresAt > now) return rec;
  return {
    companyId,
    callerKey: key,
    spentUsd: 0,
    turns: 0,
    sessions: 0,
    firstSeenAt: now,
    updatedAt: now,
    expiresAt: now + budgetTtlMs(),
  };
}

/** Count a session against the caller's allowance. Called when a session is minted. */
export function countSession(companiesRoot: string, companyId: string, key: string): CallBudget {
  const b = readBudget(companiesRoot, companyId, key);
  b.sessions += 1;
  b.updatedAt = Date.now();
  writeAtomic(budgetPath(companiesRoot, companyId, key), b);
  return b;
}

/**
 * Add what a turn cost. Written AFTER the turn, so a crash mid-turn under-counts
 * one turn rather than blocking a caller who was never served.
 */
export function chargeBudget(
  companiesRoot: string,
  companyId: string,
  key: string,
  usd: number,
): CallBudget {
  const b = readBudget(companiesRoot, companyId, key);
  b.spentUsd = Number((b.spentUsd + Math.max(0, usd)).toFixed(6));
  b.turns += 1;
  b.updatedAt = Date.now();
  writeAtomic(budgetPath(companiesRoot, companyId, key), b);
  return b;
}
