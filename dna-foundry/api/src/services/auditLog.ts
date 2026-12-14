/**
 * auditLog.ts — append-only, hash-chained record of auth decisions.
 *
 * One JSON line per decision: actor (tenant, level, via, token id — never a
 * token VALUE), action, decision, stable reason code, scope, route, receipt
 * id, timestamp. No secrets, no card contents, no prompt text: those fields
 * cannot be put in, because the callers never pass them and the writer only
 * serialises the fields named here.
 *
 * The chain: each entry carries prevHash and hash = sha256(prevHash + body).
 * Reading verifies the whole chain; a tampered or malformed line fails the
 * read closed (the route answers 500 audit_tampered) instead of pretending
 * the log is empty.
 *
 * Gatekeeper tool refusals are recorded by the gatekeeper in its own
 * append-only execution-history ledger (spark-gatekeeper, commits 513c06e /
 * 380df9b) with dispatch receipts; this log covers API auth decisions, token
 * mint/rotate/revoke and security alerts. The two ledgers name records that
 * cross-reference by receipt id in their own responses.
 */
import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";

export function auditPath(): string {
  return process.env.HELIX_AUDIT_PATH || "/etc/helix/audit.jsonl";
}

export interface AuditEntry {
  seq: number;
  id: string;
  ts: string;
  actor: { tenant: string | null; level: string | null; via: string | null; tokenId: string | null; fingerprint: string | null };
  action: string;
  decision: "granted" | "refused" | "alert";
  reason: string;
  scope: string | null;
  route: string | null;
  receiptId: string;
  prevHash: string;
  hash: string;
}

export class AuditTamperedError extends Error {
  constructor(msg: string) { super(msg); this.name = "AuditTamperedError"; }
}

const GENESIS = "0".repeat(64);
let cachedTail: { seq: number; hash: string } | null = null;

function bodyOf(e: Omit<AuditEntry, "hash">): string {
  return JSON.stringify(e);
}
function hashOf(e: Omit<AuditEntry, "hash">): string {
  return createHash("sha256").update(e.prevHash + bodyOf(e)).digest("hex");
}

export function verifyChain(entries: AuditEntry[]): void {
  let prev = GENESIS;
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) throw new AuditTamperedError(`audit seq gap at line ${i + 1}`);
    if (e.prevHash !== prev) throw new AuditTamperedError(`audit chain break at seq ${e.seq}`);
    const { hash, ...rest } = e;
    if (hashOf(rest) !== hash) throw new AuditTamperedError(`audit hash mismatch at seq ${e.seq}`);
    prev = hash;
  });
}

export function readAudit(): AuditEntry[] {
  const p = auditPath();
  let raw: string;
  try { raw = fs.readFileSync(p, "utf8"); } catch { return []; }
  const lines = raw.split("\n").filter((l) => l.trim() !== "");
  const entries: AuditEntry[] = lines.map((l, i) => {
    try { return JSON.parse(l) as AuditEntry; }
    catch { throw new AuditTamperedError(`audit line ${i + 1} is not valid JSON`); }
  });
  verifyChain(entries);
  return entries;
}

function tail(): { seq: number; hash: string } {
  if (cachedTail) return cachedTail;
  const entries = readAudit();
  const last = entries[entries.length - 1];
  cachedTail = last ? { seq: last.seq, hash: last.hash } : { seq: 0, hash: GENESIS };
  return cachedTail;
}

export interface AuditInput {
  actor?: Partial<AuditEntry["actor"]>;
  action: string;
  decision: AuditEntry["decision"];
  reason: string;
  scope?: string | null;
  route?: string | null;
}

export function appendAudit(input: AuditInput): AuditEntry {
  const t = tail();
  const id = `aud_${randomUUID().replace(/-/g, "")}`;
  const entry: Omit<AuditEntry, "hash"> = {
    seq: t.seq + 1,
    id,
    ts: new Date().toISOString(),
    actor: {
      tenant: input.actor?.tenant ?? null,
      level: input.actor?.level ?? null,
      via: input.actor?.via ?? null,
      tokenId: input.actor?.tokenId ?? null,
      fingerprint: input.actor?.fingerprint ?? null,
    },
    action: input.action,
    decision: input.decision,
    reason: input.reason,
    scope: input.scope ?? null,
    route: input.route ?? null,
    receiptId: id,
    prevHash: t.hash,
  };
  const full: AuditEntry = { ...entry, hash: hashOf(entry) };
  const p = auditPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(full) + "\n", { mode: 0o600 });
  cachedTail = { seq: full.seq, hash: full.hash };
  return full;
}

// ---------------------------------------------------------------------------
// Repeated-refusal alert: 5 refusals for one actor fingerprint in 60s raises
// ONE alert entry (and one distinct log line) per window, not one per hit.

const refusalWindows = new Map<string, { hits: number[]; alertedAt: number }>();

export function noteRefusal(fingerprint: string, route: string | null): AuditEntry | null {
  const now = Date.now();
  const w = refusalWindows.get(fingerprint) ?? { hits: [], alertedAt: 0 };
  w.hits = w.hits.filter((t) => now - t < 60_000);
  w.hits.push(now);
  refusalWindows.set(fingerprint, w);
  if (w.hits.length >= 5 && now - w.alertedAt > 60_000) {
    w.alertedAt = now;
    console.warn(`[security-alert] code=AUTH_REPEAT_REFUSAL actor=${fingerprint} route=${route ?? "-"}`);
    return appendAudit({
      actor: { fingerprint }, action: "security.alert", decision: "alert",
      reason: "AUTH_REPEAT_REFUSAL", route,
    });
  }
  return null;
}

/** Actor fingerprint for an refused credential: a short hash, never the value. */
export function actorFingerprint(presented: unknown): string {
  if (typeof presented !== "string" || presented === "") return "absent";
  return createHash("sha256").update(presented).digest("hex").slice(0, 16);
}
