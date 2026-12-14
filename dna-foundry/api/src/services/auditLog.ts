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
  // Retention may have rotated early segments away: the kept window is
  // verified internally, anchored on its first entry (whose prevHash
  // points into dropped history). A full-history read anchors at GENESIS
  // (seq 1) exactly as before.
  let prev = entries[0]?.prevHash ?? GENESIS;
  entries.forEach((e, i) => {
    if (e.seq !== (entries[0]?.seq ?? 1) + i) throw new AuditTamperedError(`audit seq gap at line ${i + 1}`);
    if (e.prevHash !== prev) throw new AuditTamperedError(`audit chain break at seq ${e.seq}`);
    const { hash, ...rest } = e;
    if (hashOf(rest) !== hash) throw new AuditTamperedError(`audit hash mismatch at seq ${e.seq}`);
    prev = hash;
  });
}

/**
 * Bounded retention (MASTER §14): the active file rotates at
 * HELIX_AUDIT_MAX_BYTES (default 10MB) into `.1`, `.2`, … keeping
 * HELIX_AUDIT_SEGMENTS rotated segments (default 4; 0 = unbounded,
 * legacy behaviour). The hash chain CONTINUES across segments — seq
 * and prevHash carry over — so readAudit verifies one chain over the
 * kept segments; entries older than the kept window are gone by
 * design (the bound is the point), the chain head is not forged.
 */
export function auditMaxBytes(): number {
  const n = Number(process.env.HELIX_AUDIT_MAX_BYTES || 10_000_000);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10_000_000;
}

export function auditSegmentsKept(): number {
  const raw = process.env.HELIX_AUDIT_SEGMENTS;
  if (raw === "0") return 0;
  const n = Number(raw || 4);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4;
}

/** Existing segment files, oldest first (…​.N … .1, active). */
export function auditSegmentPaths(): string[] {
  const p = auditPath();
  const out: string[] = [];
  for (let i = 1; i <= 64; i++) if (fs.existsSync(`${p}.${i}`)) out.push(`${p}.${i}`);
  out.reverse();
  if (fs.existsSync(p)) out.push(p);
  return out;
}

function rotateAuditIfNeeded(): void {
  const keep = auditSegmentsKept();
  if (keep === 0) return;
  const p = auditPath();
  let size = 0;
  try { size = fs.statSync(p).size; } catch { return; }
  if (size < auditMaxBytes()) return;
  try { fs.rmSync(`${p}.${keep}`, { force: true }); } catch { /* oldest segment drops first */ }
  for (let i = keep; i >= 1; i--) {
    const from = i === 1 ? p : `${p}.${i - 1}`;
    const to = `${p}.${i}`;
    try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* best effort */ }
  }
}

export function readAudit(): AuditEntry[] {
  const segments = auditSegmentPaths();
  if (segments.length === 0) return [];
  const raw = segments.map((s) => { try { return fs.readFileSync(s, "utf8"); } catch { return ""; } }).join("\n");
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
  rotateAuditIfNeeded();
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
