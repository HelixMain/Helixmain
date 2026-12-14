/**
 * economicApprovals.ts — scoped, single-use approvals for consequential
 * economic actions (MASTER §12): granting credit, refunding credit, and
 * changing a company's usage limit. Built on the scoped-token machinery's
 * pattern (per-company store beside the company keys, values hashed at
 * rest sha256, shown once at mint — services/scopedTokens.ts), but bound
 * tighter than a bearer scope: company + action + amount (credits, or the
 * USD limit) + period + role + approving actor, expiring, single-use.
 *
 * Execution doors (index.ts) charge the approval BEFORE any ledger write
 * or provider call: check, consume (persisted), execute, receipt. A
 * refusal is a named code (approval_missing, approval_malformed,
 * approval_unknown, approval_wrong_tenant, approval_action_mismatch,
 * approval_amount_mismatch, approval_period_mismatch,
 * approval_role_mismatch, approval_expired, approval_replayed,
 * approval_self_approval) written as a receipt row whether granted or
 * refused. Self-approval — executor actor identical to approving actor —
 * is always refused: the credential that approves money movement is never
 * the credential that executes it. (An owner passkey session approving
 * and an admin passkey session executing are different actors; the same
 * session doing both is refused by name.)
 *
 * Amount discipline: credits approvals require a positive integer credit
 * amount — zero, absent, or non-integer is refused at mint
 * (approval_amount_invalid), so an unknown amount can never be approved
 * AS zero. limit.change requires the amount key present: a number >= 0
 * (a $0 cap is an explicit freeze) or explicit null (explicit removal of
 * the cap). Absent is refused, distinct from both.
 *
 * Out of scope by design (user decisions, untouched): payment provider /
 * merchant endpoints, tier prices and quotas, subscription integration,
 * any real charge. Tier changes still arrive only via the Stripe webhook;
 * there is no tier-change approval action.
 */
import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { HELIX_COMPANIES, listProvisionedCompanies } from "./companies";
import { hashToken } from "./scopedTokens";

export const ECONOMIC_ACTIONS = ["credit.topup", "credit.refund", "limit.change"] as const;
export type EconomicAction = (typeof ECONOMIC_ACTIONS)[number];

export interface EconomicApprovalRecord {
  id: string;
  tenant: string;
  action: string;
  credits: number | null;
  amountUsd: number | null;
  amountPresent: boolean;
  role: string | null;
  period: string;
  approver: string;
  tokenHash: string;
  createdAt: string;
  expiresAt: string;
  usedAt: string | null;
  usedBy: string | null;
}

interface Store {
  version: 1;
  approvals: EconomicApprovalRecord[];
}

export class EconomicApprovalError extends Error {
  constructor(readonly code: string, msg: string) {
    super(msg);
    this.name = "EconomicApprovalError";
  }
}

const DEFAULT_TTL_SEC = 900;
const MAX_TTL_SEC = 86_400;
/** Used/expired records are pruned at mint once older than this. */
const PRUNE_AFTER_MS = 30 * 24 * 3600 * 1000;

function storePath(tenant: string): string {
  return path.join(HELIX_COMPANIES, tenant, "economic-approvals.json");
}

function loadStore(tenant: string): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(tenant), "utf8")) as Store;
    if (!Array.isArray(raw.approvals)) return { version: 1, approvals: [] };
    return { version: 1, approvals: raw.approvals };
  } catch {
    return { version: 1, approvals: [] };
  }
}

function saveStore(tenant: string, store: Store): void {
  const p = storePath(tenant);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(store, null, 2), { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* platform without chmod */ }
}

export interface MintInput {
  action: unknown;
  credits?: unknown;
  amountUsd?: unknown;
  hasAmountUsd?: boolean;
  role?: unknown;
  period?: unknown;
  ttlSeconds?: unknown;
}

function checkPeriod(v: unknown): string {
  if (typeof v !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(v))
    throw new EconomicApprovalError("approval_period_invalid", `period must be YYYY-MM, got ${JSON.stringify(v)}`);
  return v;
}

export function mintApproval(
  tenant: string,
  approver: string,
  input: MintInput,
  now: Date = new Date(),
): { value: string; record: EconomicApprovalRecord } {
  if (!tenant || tenant === "*")
    throw new EconomicApprovalError("approval_tenant_invalid", "a tenant company id is required");
  const action = input.action;
  if (typeof action !== "string" || !(ECONOMIC_ACTIONS as readonly string[]).includes(action))
    throw new EconomicApprovalError("approval_action_invalid", `action must be one of ${ECONOMIC_ACTIONS.join(", ")}`);
  const period = checkPeriod(input.period);
  let credits: number | null = null;
  let amountUsd: number | null = null;
  let amountPresent = false;
  let role: string | null = null;
  if (action === "credit.topup" || action === "credit.refund") {
    const c = input.credits;
    if (typeof c !== "number" || !Number.isInteger(c) || c <= 0 || c > 100_000)
      throw new EconomicApprovalError("approval_amount_invalid", `${action} requires credits as a positive integer (an unknown/zero amount is never approvable)`);
    credits = c;
  } else if (action === "limit.change") {
    if (!input.hasAmountUsd)
      throw new EconomicApprovalError("approval_amount_invalid", "limit.change requires amount_usd present: a number >= 0, or explicit null to remove the cap (absent is not zero)");
    amountPresent = true;
    const a = input.amountUsd;
    if (a === null) amountUsd = null;
    else if (typeof a === "number" && Number.isFinite(a) && a >= 0) amountUsd = a;
    else throw new EconomicApprovalError("approval_amount_invalid", "amount_usd must be a number >= 0 or null");
    if (typeof input.role !== "string" || !/^[a-z0-9-]+$/.test(input.role))
      throw new EconomicApprovalError("approval_role_invalid", "limit.change requires a role (lowercase word)");
    role = input.role;
  }
  const ttlRaw = input.ttlSeconds ?? DEFAULT_TTL_SEC;
  const ttl = Number(ttlRaw);
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > MAX_TTL_SEC)
    throw new EconomicApprovalError("approval_ttl_invalid", `ttlSeconds must be an integer between 60 and ${MAX_TTL_SEC}`);
  const id = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("hex");
  const record: EconomicApprovalRecord = {
    id,
    tenant,
    action,
    credits,
    amountUsd,
    amountPresent,
    role,
    period,
    approver,
    tokenHash: hashToken(secret),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    usedAt: null,
    usedBy: null,
  };
  const store = loadStore(tenant);
  store.approvals = store.approvals.filter(
    (r) => !(r.usedAt && Date.parse(r.usedAt) < now.getTime() - PRUNE_AFTER_MS) && Date.parse(r.expiresAt) > now.getTime() - PRUNE_AFTER_MS,
  );
  store.approvals.push(record);
  saveStore(tenant, store);
  return { value: `hk_econ_${id}_${secret}`, record };
}

export function parseApprovalValue(presented: unknown): { id: string; secret: string } | null {
  if (typeof presented !== "string") return null;
  const m = /^hk_econ_([0-9a-f]{16})_([0-9a-f]{64})$/.exec(presented);
  return m ? { id: m[1], secret: m[2] } : null;
}

export function findApprovalTenant(id: string): string | null {
  for (const tenant of listProvisionedCompanies()) {
    if (loadStore(tenant).approvals.some((r) => r.id === id)) return tenant;
  }
  return null;
}

export interface ExpectedApproval {
  action: string;
  credits?: number | null;
  amountUsdPresent?: boolean;
  amountUsd?: number | null;
  role?: string | null;
  period: string;
}

export type ApprovalCheck =
  | { ok: true; record: EconomicApprovalRecord }
  | { ok: false; code: string; reason: string };

function hashEqual(a: string, b: string): boolean {
  // Both are sha256 hex of fixed length; compare without early exit.
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Verify (without consuming) that `presented` is a live approval for
 * exactly this tenant/action/amount/period/role, approved by someone other
 * than the executor. Pure check: consumption is a separate persisted step
 * the door performs only when the check passes, before executing.
 */
export function checkApproval(
  tenant: string,
  presented: unknown,
  expected: ExpectedApproval,
  executorActor: string,
  now: Date = new Date(),
): ApprovalCheck {
  if (presented === undefined || presented === null || presented === "") {
    return { ok: false, code: "approval_missing", reason: "an economic approval token is required (x-approval-token)" };
  }
  const parsed = parseApprovalValue(presented);
  if (!parsed) return { ok: false, code: "approval_malformed", reason: "approval token does not match hk_econ_<id>_<secret>" };
  const store = loadStore(tenant);
  const rec = store.approvals.find((r) => r.id === parsed.id);
  if (!rec) {
    const elsewhere = findApprovalTenant(parsed.id);
    if (elsewhere && elsewhere !== tenant)
      return { ok: false, code: "approval_wrong_tenant", reason: `approval belongs to a different company` };
    return { ok: false, code: "approval_unknown", reason: "no such approval for this company" };
  }
  if (!hashEqual(hashToken(parsed.secret), rec.tokenHash))
    return { ok: false, code: "approval_unknown", reason: "no such approval for this company" };
  if (rec.usedAt) return { ok: false, code: "approval_replayed", reason: `approval already used at ${rec.usedAt} by ${rec.usedBy}` };
  if (Date.parse(rec.expiresAt) <= now.getTime())
    return { ok: false, code: "approval_expired", reason: `approval expired at ${rec.expiresAt}` };
  if (rec.action !== expected.action)
    return { ok: false, code: "approval_action_mismatch", reason: `approval is for ${rec.action}, this door executes ${expected.action}` };
  if (expected.credits !== undefined && rec.credits !== expected.credits)
    return { ok: false, code: "approval_amount_mismatch", reason: `approval binds ${rec.credits} credits, this execution is ${expected.credits}` };
  if (expected.amountUsdPresent) {
    if (!rec.amountPresent || rec.amountUsd !== (expected.amountUsd ?? null))
      return { ok: false, code: "approval_amount_mismatch", reason: `approval binds $${rec.amountUsd} (present=${rec.amountPresent}), this execution is $${expected.amountUsd ?? null}` };
  }
  if (expected.role !== undefined && rec.role !== expected.role)
    return { ok: false, code: "approval_role_mismatch", reason: `approval binds role ${rec.role}, this execution is role ${expected.role}` };
  if (rec.period !== expected.period)
    return { ok: false, code: "approval_period_mismatch", reason: `approval binds period ${rec.period}, this execution is ${expected.period}` };
  if (rec.approver === executorActor)
    return { ok: false, code: "approval_self_approval", reason: "the approving actor may not execute their own approval" };
  return { ok: true, record: rec };
}

/** Consume a checked approval (persisted single-use). Call before executing. */
export function consumeApproval(tenant: string, id: string, executorActor: string, now: Date = new Date()): EconomicApprovalRecord | null {
  const store = loadStore(tenant);
  const rec = store.approvals.find((r) => r.id === id);
  if (!rec || rec.usedAt) return null;
  rec.usedAt = now.toISOString();
  rec.usedBy = executorActor;
  saveStore(tenant, store);
  return rec;
}

// --- receipts ------------------------------------------------------------------

export interface EconomicReceipt {
  ts: string;
  company_id: string;
  decision: "granted" | "refused";
  code: string;
  action: string;
  credits: number | null;
  amount_usd: number | null;
  role: string | null;
  period: string;
  approval_id: string | null;
  approver: string | null;
  actor: string;
}

function receiptsPath(tenant: string): string {
  return path.join(HELIX_COMPANIES, tenant, "economic-receipts.jsonl");
}

export function writeReceipt(receipt: EconomicReceipt): void {
  const p = receiptsPath(receipt.company_id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify(receipt) + "\n");
}

export function readReceipts(tenant: string, period?: string): EconomicReceipt[] {
  try {
    const text = fs.readFileSync(receiptsPath(tenant), "utf8");
    const rows: EconomicReceipt[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line) as EconomicReceipt;
        if (!period || r.period === period) rows.push(r);
      } catch { /* torn line skipped */ }
    }
    return rows;
  } catch {
    return [];
  }
}
