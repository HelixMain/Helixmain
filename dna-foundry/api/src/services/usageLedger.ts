/**
 * usageLedger.ts — per-company provider cost tracking and usage limits
 * (MASTER §12, economy). Built on the calls the AI gateway already makes:
 * every gateway call that logs a cost (services/costLog.ts) also lands here
 * as a durable per-company ledger row, and is refused BEFORE the provider
 * call when the company is already over its configured limit for the role.
 *
 * Config (JSON file, HELIX_USAGE_FILE, default /etc/helix/usage-limits.json):
 *   { "version": 1,
 *     "prices": { "<provider>/<model>": { "input_per_1m_usd": N, "output_per_1m_usd": N } },
 *     "limits": {
 *       "default_monthly_usd": N | null,
 *       "roles":     { "<role>": N | null },
 *       "companies": { "<slug>": { "<role>": N | null } } },
 *     "max_rows_per_period": N }
 *
 * NO prices are built in. A provider/model with no config price is recorded
 * as cost_usd null with cost_status "unknown_price" — never guessed, never
 * zero. (The legacy in-memory cost log keeps its own built-in table; this
 * ledger is the §12 surface and does not use it.)
 *
 * Limits: resolution order per (company, role) is
 * companies[slug][role] → roles[role] → default_monthly_usd → null.
 * null means no cap. A missing config file means the stated defaults below
 * (empty price table, no limits) — flagged here and in docs/usage-ledger.md
 * as undecided, NOT a silent cap: nothing is refused until an operator
 * writes a limit. A present-but-invalid config refuses to load naming the
 * file and field (boot fails; the gateway never runs unlimited-by-accident
 * on a broken file the operator meant to enforce).
 *
 * Storage, per company under the companies root (the existing per-company
 * data-dir shape):
 *   <slug>/usage/<YYYY-MM>.jsonl   append-only cost rows, bounded per period
 *   <slug>/usage/refusals.jsonl    append-only over-limit refusal rows, bounded
 * Rows carry no secrets, prompts or card content — identifiers and numbers.
 * When a period file reaches max_rows_per_period the row is DROPPED with a
 * named stderr line and an in-memory overflow counter (surfaced as
 * ledger_overflow_rows in the read model): tracking degrades loudly rather
 * than growing without bound. Aggregates are seeded from the period file on
 * first use in a process, so a restart does not refund anyone's limit.
 *
 * NO subscription/payment integration and NO prices beyond the operator's
 * own config table: those are owner decisions and stay out of this code.
 */
import * as fs from "fs";
import * as path from "path";

export interface RoleLimitResolution {
  limit_usd: number | null;
  source: "company_file" | "company" | "role" | "default" | "default_none_undecided";
}

export interface UsageConfig {
  version: 1;
  prices: Record<string, { input_per_1m_usd: number; output_per_1m_usd: number }>;
  limits: {
    default_monthly_usd: number | null;
    roles: Record<string, number | null>;
    companies: Record<string, Record<string, number | null>>;
  };
  max_rows_per_period: number;
}

/** Stated shipping defaults — flagged undecided policy (see header). */
export const DEFAULT_USAGE_CONFIG: UsageConfig = {
  version: 1,
  prices: {},
  limits: { default_monthly_usd: null, roles: {}, companies: {} },
  max_rows_per_period: 50_000,
};

export const MAX_REFUSAL_ROWS_PER_COMPANY = 10_000;
/** Persisted overflow (dropped-row) events per company, across processes. */
export const MAX_OVERFLOW_ROWS_PER_COMPANY = 10_000;

export function usageConfigPath(): string {
  return process.env.HELIX_USAGE_FILE || "/etc/helix/usage-limits.json";
}

function bad(file: string, field: string, why: string): Error {
  return new Error(`usage config ${file}: field "${field}" ${why}`);
}

function checkLimitValue(file: string, field: string, v: unknown): number | null {
  if (v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0)
    throw bad(file, field, "must be a non-negative number or null (no cap)");
  return v;
}

export function parseUsageConfig(raw: unknown, file: string): UsageConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw bad(file, "(root)", "must be a JSON object");
  const c = raw as Record<string, unknown>;
  for (const k of Object.keys(c))
    if (!["version", "prices", "limits", "max_rows_per_period"].includes(k))
      throw bad(file, k, "is not a known usage-config field");
  if (c.version !== 1) throw bad(file, "version", `must be 1, got ${JSON.stringify(c.version)}`);

  const prices: UsageConfig["prices"] = {};
  const pricesRaw = c.prices ?? {};
  if (!pricesRaw || typeof pricesRaw !== "object" || Array.isArray(pricesRaw))
    throw bad(file, "prices", "must be an object of provider/model to price");
  for (const [key, val] of Object.entries(pricesRaw as Record<string, unknown>)) {
    if (!/^[a-z0-9][a-z0-9-]*\/\S+$/.test(key))
      throw bad(file, `prices.${key}`, "price keys are <provider>/<model>");
    if (!val || typeof val !== "object" || Array.isArray(val))
      throw bad(file, `prices.${key}`, "must be an object {input_per_1m_usd, output_per_1m_usd}");
    const p = val as Record<string, unknown>;
    for (const k of Object.keys(p))
      if (k !== "input_per_1m_usd" && k !== "output_per_1m_usd")
        throw bad(file, `prices.${key}.${k}`, "is not a known price field");
    for (const k of ["input_per_1m_usd", "output_per_1m_usd"] as const) {
      if (typeof p[k] !== "number" || !Number.isFinite(p[k] as number) || (p[k] as number) < 0)
        throw bad(file, `prices.${key}.${k}`, "must be a non-negative number");
    }
    prices[key] = {
      input_per_1m_usd: p.input_per_1m_usd as number,
      output_per_1m_usd: p.output_per_1m_usd as number,
    };
  }

  const limitsRaw = (c.limits ?? {}) as Record<string, unknown>;
  if (!limitsRaw || typeof limitsRaw !== "object" || Array.isArray(limitsRaw))
    throw bad(file, "limits", "must be an object");
  for (const k of Object.keys(limitsRaw))
    if (!["default_monthly_usd", "roles", "companies"].includes(k))
      throw bad(file, `limits.${k}`, "is not a known limits field");
  const roles: Record<string, number | null> = {};
  const rolesRaw = limitsRaw.roles ?? {};
  if (!rolesRaw || typeof rolesRaw !== "object" || Array.isArray(rolesRaw))
    throw bad(file, "limits.roles", "must be an object of role to limit");
  for (const [role, v] of Object.entries(rolesRaw as Record<string, unknown>))
    roles[role] = checkLimitValue(file, `limits.roles.${role}`, v);
  const companies: UsageConfig["limits"]["companies"] = {};
  const compRaw = limitsRaw.companies ?? {};
  if (!compRaw || typeof compRaw !== "object" || Array.isArray(compRaw))
    throw bad(file, "limits.companies", "must be an object of slug to role limits");
  for (const [slug, v] of Object.entries(compRaw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v))
      throw bad(file, `limits.companies.${slug}`, "must be an object of role to limit");
    const perRole: Record<string, number | null> = {};
    for (const [role, lv] of Object.entries(v as Record<string, unknown>))
      perRole[role] = checkLimitValue(file, `limits.companies.${slug}.${role}`, lv);
    companies[slug] = perRole;
  }

  const maxRows = c.max_rows_per_period ?? DEFAULT_USAGE_CONFIG.max_rows_per_period;
  if (!Number.isInteger(maxRows) || (maxRows as number) <= 0 || (maxRows as number) > 10_000_000)
    throw bad(file, "max_rows_per_period", "must be a positive integer");

  return {
    version: 1,
    prices,
    limits: {
      default_monthly_usd: checkLimitValue(file, "limits.default_monthly_usd", limitsRaw.default_monthly_usd ?? null),
      roles,
      companies,
    },
    max_rows_per_period: maxRows as number,
  };
}

export function loadUsageConfig(file: string = usageConfigPath()): UsageConfig {
  if (!fs.existsSync(file)) return structuredClone(DEFAULT_USAGE_CONFIG);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw bad(file, "(file)", `is not readable JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  return parseUsageConfig(raw, file);
}

export class UsageLimitError extends Error {
  readonly code = "usage_limit_exceeded" as const;
  constructor(
    readonly companyId: string,
    readonly role: string,
    readonly limitUsd: number,
    readonly spentUsd: number,
    readonly period: string,
  ) {
    super(
      `usage_limit_exceeded: company ${companyId} role ${role} has spent $${spentUsd} of its $${limitUsd} monthly limit for ${period}; refusing before any provider call`,
    );
    this.name = "UsageLimitError";
  }
}

export interface CostRowInput {
  companyId: string;
  role: string;
  provider: string;
  model: string;
  operationType?: string;
  tokensIn: number;
  tokensOut: number;
}

export interface CostRow extends Required<Omit<CostRowInput, "operationType">> {
  operationType: string | null;
  cost_usd: number | null;
  cost_status: "priced" | "unknown_price";
  period: string;
  ts: string;
}

interface Aggregate {
  spentUsd: number;
  calls: number;
  unknownPriceCalls: number;
  tokensIn: number;
  tokensOut: number;
  rows: number;
}

export interface RoleUsageSummary {
  cost_usd_known: number;
  cost_complete: boolean;
  unknown_price_calls: number;
  calls: number;
  tokens_in: number;
  tokens_out: number;
  limit_usd: number | null;
  limit_source: RoleLimitResolution["source"];
  remaining_usd: number | null;
}

export interface CustomerAccounting {
  source: "metering_accounts";
  tier: string | null;
  balance_credits: number | null;
  entries_in_period: number;
  credits_deducted_net: number;
  credits_refunded: number;
  /** Metering's own USD-per-credit estimate over non-refunded entries. An
   *  estimate from a different book — labelled, never merged into the
   *  provider-cost totals above. */
  estimated_cost_usd_metering: number;
  operations: Record<string, { calls: number; credits_net: number }>;
}

export interface UsageSummary {
  company_id: string;
  period: string;
  /** Which accounting classes are joined in this view. "agent" = this
   *  provider-cost ledger (the record); "customer" = metering credit
   *  entries read live from the accounts file at request time. */
  classes: ["agent", "customer"];
  roles: Record<string, RoleUsageSummary>;
  refusals: { count: number; by_code: Record<string, number> };
  ledger_overflow_rows: number;
  customer: CustomerAccounting | { source: "metering_accounts"; unavailable: string };
  generated_at: string;
}

export interface ReconcileMismatch {
  field: string;
  expected: unknown;
  actual: unknown;
}

export interface ReconcileReport {
  company_id: string;
  period: string;
  status: "ok" | "mismatch";
  mismatch_count: number;
  mismatches: ReconcileMismatch[];
  rows_checked: number;
  unknown_price_calls: number;
  overflow_rows: number;
}

function periodOf(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export class UsageLedger {
  readonly config: UsageConfig;
  private readonly companiesRoot: string;
  private readonly nowFn: () => Date;
  private aggregates = new Map<string, Aggregate>(); // `${company}\0${role}\0${period}`
  private seeded = new Set<string>(); // `${company}\0${period}`
  /** Drops that could NOT be persisted to overflow.jsonl (its own cap, or a
   *  write fault). Persisted drops are counted from the file; this is only
   *  the unpersisted residue, added on top in summaries/reconciliation. */
  overflowRows = 0;

  constructor(config: UsageConfig, companiesRoot?: string, nowFn: () => Date = () => new Date()) {
    this.config = config;
    this.companiesRoot =
      companiesRoot ||
      process.env.HELIX_USAGE_ROOT ||
      process.env.HELIX_COMPANIES ||
      process.env.HELIX_CARD_ROOT ||
      "/etc/helix/companies";
    this.nowFn = nowFn;
  }

  private limitFileCache = new Map<string, { mtimeMs: number; roles: Record<string, number | null> }>();

  /**
   * Approval-gated runtime override written by PUT /usage-limits/:companyId
   * (services/economicApprovals.ts). Wins over the static config when the
   * role is present in the file (value may be explicit null = cap removed
   * by an approved act). Cached by mtime; a malformed file overrides
   * nothing and resolution falls through to config.
   */
  private fileOverride(companyId: string, role: string): RoleLimitResolution | null {
    const file = path.join(this.companiesRoot, companyId, "usage-limit.json");
    try {
      const st = fs.statSync(file);
      const cached = this.limitFileCache.get(file);
      if (!cached || cached.mtimeMs !== st.mtimeMs) {
        const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { roles?: Record<string, unknown> };
        const roles: Record<string, number | null> = {};
        for (const [k, v] of Object.entries(raw.roles ?? {})) {
          if (v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0)) roles[k] = v as number | null;
        }
        this.limitFileCache.set(file, { mtimeMs: st.mtimeMs, roles });
      }
      const roles = this.limitFileCache.get(file)!.roles;
      if (role in roles) return { limit_usd: roles[role], source: "company_file" };
      return null;
    } catch {
      return null;
    }
  }

  resolveLimit(companyId: string, role: string): RoleLimitResolution {
    const fromFile = this.fileOverride(companyId, role);
    if (fromFile) return fromFile;
    const perCompany = this.config.limits.companies[companyId]?.[role];
    if (perCompany !== undefined) return { limit_usd: perCompany, source: "company" };
    const perRole = this.config.limits.roles[role];
    if (perRole !== undefined) return { limit_usd: perRole, source: "role" };
    if (this.config.limits.default_monthly_usd !== null)
      return { limit_usd: this.config.limits.default_monthly_usd, source: "default" };
    return { limit_usd: null, source: "default_none_undecided" };
  }

  private periodFile(companyId: string, period: string): string {
    return path.join(this.companiesRoot, companyId, "usage", `${period}.jsonl`);
  }

  private refusalsFile(companyId: string): string {
    return path.join(this.companiesRoot, companyId, "usage", "refusals.jsonl");
  }

  private overflowFile(companyId: string): string {
    return path.join(this.companiesRoot, companyId, "usage", "overflow.jsonl");
  }

  /** Persist one dropped-row event so a later process (reconcile job, read
   *  surface after restart) still sees it. Returns true when persisted. */
  private persistOverflow(companyId: string, role: string, period: string, reason: string): boolean {
    try {
      const file = this.overflowFile(companyId);
      if (this.readRows(file).length >= MAX_OVERFLOW_ROWS_PER_COMPANY) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify({ ts: this.nowFn().toISOString(), company_id: companyId, role, period, code: "ledger_overflow", reason }) + "\n");
      return true;
    } catch {
      return false;
    }
  }

  private persistedOverflow(companyId: string, period: string): number {
    return this.readRows(this.overflowFile(companyId)).filter((r) => String(r.period) === period).length;
  }

  /** Total dropped rows for a period: persisted events + unpersisted residue. */
  overflowFor(companyId: string, period: string): number {
    return this.persistedOverflow(companyId, period) + this.overflowRows;
  }

  private readRows(file: string): Record<string, unknown>[] {
    try {
      const text = fs.readFileSync(file, "utf8");
      const rows: Record<string, unknown>[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          rows.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // A torn final line (crash mid-append) is skipped by name in the
          // summary count of rows read; appends are single small writes.
        }
      }
      return rows;
    } catch {
      return [];
    }
  }

  private aggregate(companyId: string, role: string, period: string): Aggregate {
    const seedKey = `${companyId}\0${period}`;
    if (!this.seeded.has(seedKey)) {
      this.seeded.add(seedKey);
      for (const row of this.readRows(this.periodFile(companyId, period))) {
        const r = String(row.role ?? "");
        const key = `${companyId}\0${r}\0${period}`;
        const a = this.aggregates.get(key) ?? { spentUsd: 0, calls: 0, unknownPriceCalls: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
        a.calls += 1;
        a.rows += 1;
        a.tokensIn += Number(row.tokens_in ?? 0) || 0;
        a.tokensOut += Number(row.tokens_out ?? 0) || 0;
        if (row.cost_status === "priced" && typeof row.cost_usd === "number") a.spentUsd += row.cost_usd;
        else a.unknownPriceCalls += 1;
        this.aggregates.set(key, a);
      }
    }
    const key = `${companyId}\0${role}\0${period}`;
    let a = this.aggregates.get(key);
    if (!a) {
      a = { spentUsd: 0, calls: 0, unknownPriceCalls: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
      this.aggregates.set(key, a);
    }
    return a;
  }

  /**
   * Pre-spend gate: throws UsageLimitError (recorded as a refusal row) when
   * the company's known spend for (role, current period) has reached its
   * configured limit. Unknown-priced spend does not count toward the limit
   * (it is unmeasured, and pretending otherwise would be a guessed cap);
   * it is surfaced via cost_complete=false in the read model.
   */
  checkLimit(companyId: string, role: string): void {
    const period = periodOf(this.nowFn());
    const { limit_usd } = this.resolveLimit(companyId, role);
    if (limit_usd === null) return;
    const spent = this.aggregate(companyId, role, period).spentUsd;
    if (spent < limit_usd) return;
    this.recordRefusal(companyId, role, period, limit_usd, spent);
    throw new UsageLimitError(companyId, role, limit_usd, spent, period);
  }

  private recordRefusal(companyId: string, role: string, period: string, limitUsd: number, spentUsd: number): void {
    const file = this.refusalsFile(companyId);
    const existing = this.readRows(file).length;
    if (existing >= MAX_REFUSAL_ROWS_PER_COMPANY) {
      if (!this.persistOverflow(companyId, role, period, "refusal_row_cap_reached")) this.overflowRows += 1;
      console.error(`usage ledger: refusal row cap reached for ${companyId}; refusal not persisted (code usage_limit_exceeded still thrown)`);
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const row = {
      ts: this.nowFn().toISOString(),
      company_id: companyId,
      role,
      code: "usage_limit_exceeded",
      period,
      limit_usd: limitUsd,
      spent_usd_known: spentUsd,
    };
    fs.appendFileSync(file, JSON.stringify(row) + "\n");
  }

  priceFor(provider: string, model: string) {
    return this.config.prices[`${provider}/${model}`] ?? null;
  }

  /**
   * Append one cost row for a completed provider call. Returns the row, or
   * null when the period bound was reached (named degradation, counted).
   */
  recordCall(input: CostRowInput): CostRow | null {
    const now = this.nowFn();
    const period = periodOf(now);
    const price = this.priceFor(input.provider, input.model);
    const costUsd = price
      ? (input.tokensIn / 1_000_000) * price.input_per_1m_usd + (input.tokensOut / 1_000_000) * price.output_per_1m_usd
      : null;
    const row: CostRow = {
      companyId: input.companyId,
      role: input.role,
      provider: input.provider,
      model: input.model,
      operationType: input.operationType ?? null,
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      cost_usd: costUsd,
      cost_status: price ? "priced" : "unknown_price",
      period,
      ts: now.toISOString(),
    };
    const agg = this.aggregate(input.companyId, input.role, period);
    if (agg.rows >= this.config.max_rows_per_period) {
      if (!this.persistOverflow(input.companyId, input.role, period, "period_row_bound_reached")) this.overflowRows += 1;
      console.error(
        `usage ledger: period bound (${this.config.max_rows_per_period} rows) reached for ${input.companyId}/${period}; cost row for ${input.provider}/${input.model} NOT persisted`,
      );
      return null;
    }
    const file = this.periodFile(input.companyId, period);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const stored = {
      ts: row.ts,
      company_id: row.companyId,
      role: row.role,
      provider: row.provider,
      model: row.model,
      operation_type: row.operationType,
      tokens_in: row.tokensIn,
      tokens_out: row.tokensOut,
      cost_usd: row.cost_usd,
      cost_status: row.cost_status,
      period: row.period,
    };
    fs.appendFileSync(file, JSON.stringify(stored) + "\n");
    agg.calls += 1;
    agg.rows += 1;
    agg.tokensIn += input.tokensIn;
    agg.tokensOut += input.tokensOut;
    if (costUsd !== null) agg.spentUsd += costUsd;
    else agg.unknownPriceCalls += 1;
    return row;
  }

  private accountsPath(): string {
    return process.env.HELIX_ACCOUNTS_PATH || "/etc/helix/data/accounts.json";
  }

  /**
   * Customer-class accounting for the joined view: the metering credit
   * account's usageLog entries inside `period`, read LIVE from the
   * persisted accounts file (Array<[companyId, CreditAccount]>) at request
   * time. This ledger does not copy or cache metering state — the accounts
   * file stays metering's record, the usage ledger stays the provider-cost
   * record, and this view joins them without creating a second truth.
   * Refunded entries report under credits_refunded, never netted silently
   * into deductions. Unreadable/missing accounts file = named unavailable,
   * never a fake zero.
   */
  customerAccounting(companyId: string, period: string): UsageSummary["customer"] {
    const file = this.accountsPath();
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return { source: "metering_accounts", unavailable: `accounts file ${file} not readable` };
    }
    if (!Array.isArray(data))
      return { source: "metering_accounts", unavailable: `accounts file ${file} is not an account array` };
    const hit = (data as Array<[string, Record<string, unknown>]>).find(([id]) => id === companyId);
    if (!hit) return { source: "metering_accounts", unavailable: `no metering account for ${companyId}` };
    const account = hit[1];
    const log = Array.isArray(account.usageLog) ? (account.usageLog as Record<string, unknown>[]) : [];
    let net = 0;
    let refunded = 0;
    let est = 0;
    let entries = 0;
    const operations: CustomerAccounting["operations"] = {};
    for (const e of log) {
      const ts = String(e.timestamp ?? "");
      if (!ts.startsWith(period)) continue;
      entries += 1;
      const credits = Number(e.creditsDeducted ?? 0) || 0;
      const op = String(e.operationType ?? "unknown");
      const bucket = (operations[op] ??= { calls: 0, credits_net: 0 });
      bucket.calls += 1;
      if (e.refunded) {
        refunded += credits;
      } else {
        net += credits;
        est += Number(e.costUsd ?? 0) || 0;
        bucket.credits_net += credits;
      }
    }
    return {
      source: "metering_accounts",
      tier: typeof account.tier === "string" ? account.tier : null,
      balance_credits: typeof account.balance === "number" ? account.balance : null,
      entries_in_period: entries,
      credits_deducted_net: net,
      credits_refunded: refunded,
      estimated_cost_usd_metering: Number(est.toFixed(6)),
      operations,
    };
  }

  /**
   * Reconciliation (§12 item 2): recompute the period totals from the RAW
   * ledger rows (parsed fresh here, not via the aggregate cache) and compare
   * them against (a) the in-process aggregate cache the limit gate trusts
   * and (b) an independent re-derivation of the customer block. Every
   * mismatch is reported by field name with expected vs actual — counted,
   * never silent. Overflow drops are reported as a named mismatch
   * (expected 0) so a bounded-away row can never pass unnoticed.
   * Read-only and idempotent: re-running on unchanged inputs returns the
   * identical report (no timestamps inside the compared fields).
   */
  reconcile(companyId: string, period: string = periodOf(this.nowFn())): ReconcileReport {
    const mismatches: ReconcileMismatch[] = [];
    const rows = this.readRows(this.periodFile(companyId, period));
    const raw = new Map<string, Aggregate>();
    let unknown = 0;
    for (const r of rows) {
      const role = String(r.role ?? "unknown");
      const a = raw.get(role) ?? { spentUsd: 0, calls: 0, unknownPriceCalls: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
      a.calls += 1;
      a.rows += 1;
      a.tokensIn += Number(r.tokens_in ?? 0) || 0;
      a.tokensOut += Number(r.tokens_out ?? 0) || 0;
      if (r.cost_status === "priced" && typeof r.cost_usd === "number") a.spentUsd += r.cost_usd;
      else { a.unknownPriceCalls += 1; unknown += 1; }
      raw.set(role, a);
    }
    const cmp = (field: string, expected: number, actual: number) => {
      if (expected !== actual) mismatches.push({ field, expected, actual });
    };
    // Seed the cache (as the gate would) then compare cache vs raw per role.
    for (const role of raw.keys()) this.aggregate(companyId, role, period);
    const rolesToCheck = new Set<string>([...raw.keys()]);
    for (const key of this.aggregates.keys()) {
      const [co, role, per] = key.split("\0");
      if (co === companyId && per === period) rolesToCheck.add(role);
    }
    for (const role of rolesToCheck) {
      const want = raw.get(role) ?? { spentUsd: 0, calls: 0, unknownPriceCalls: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
      const got = this.aggregate(companyId, role, period);
      cmp(`roles.${role}.calls`, want.calls, got.calls);
      cmp(`roles.${role}.tokens_in`, want.tokensIn, got.tokensIn);
      cmp(`roles.${role}.tokens_out`, want.tokensOut, got.tokensOut);
      cmp(`roles.${role}.unknown_price_calls`, want.unknownPriceCalls, got.unknownPriceCalls);
      cmp(`roles.${role}.cost_usd_known`, Number(want.spentUsd.toFixed(6)), Number(got.spentUsd.toFixed(6)));
      cmp(`roles.${role}.rows`, want.rows, got.rows);
    }
    // Customer block: independent re-derivation from the raw accounts file.
    const cust = this.customerAccounting(companyId, period);
    if ("unavailable" in cust) {
      mismatches.push({ field: "customer", expected: "readable metering account", actual: cust.unavailable });
    } else {
      const file = this.accountsPath();
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8")) as Array<[string, Record<string, unknown>]>;
        const hit = data.find(([id]) => id === companyId);
        const log = (hit?.[1]?.usageLog as Record<string, unknown>[]) ?? [];
        let net = 0;
        let entries = 0;
        for (const e of log) {
          if (!String(e.timestamp ?? "").startsWith(period)) continue;
          entries += 1;
          if (!e.refunded) net += Number(e.creditsDeducted ?? 0) || 0;
        }
        cmp("customer.entries_in_period", entries, cust.entries_in_period);
        cmp("customer.credits_deducted_net", net, cust.credits_deducted_net);
      } catch {
        mismatches.push({ field: "customer", expected: "readable metering account", actual: `accounts file ${file} not readable` });
      }
    }
    const overflowTotal = this.overflowFor(companyId, period);
    if (overflowTotal > 0)
      mismatches.push({ field: "ledger_overflow_rows", expected: 0, actual: overflowTotal });
    return {
      company_id: companyId,
      period,
      status: mismatches.length === 0 ? "ok" : "mismatch",
      mismatch_count: mismatches.length,
      mismatches,
      rows_checked: rows.length,
      unknown_price_calls: unknown,
      overflow_rows: overflowTotal,
    };
  }

  /** Durable read model for GET /usage/:companyId — re-reads the files. */
  summary(companyId: string, period: string = periodOf(this.nowFn())): UsageSummary {
    const rows = this.readRows(this.periodFile(companyId, period));
    const byRole = new Map<string, Aggregate & { role: string }>();
    for (const r of rows) {
      const role = String(r.role ?? "unknown");
      const a = byRole.get(role) ?? { role, spentUsd: 0, calls: 0, unknownPriceCalls: 0, tokensIn: 0, tokensOut: 0, rows: 0 };
      a.calls += 1;
      a.rows += 1;
      a.tokensIn += Number(r.tokens_in ?? 0) || 0;
      a.tokensOut += Number(r.tokens_out ?? 0) || 0;
      if (r.cost_status === "priced" && typeof r.cost_usd === "number") a.spentUsd += r.cost_usd;
      else a.unknownPriceCalls += 1;
      byRole.set(role, a);
    }
    const roles: Record<string, RoleUsageSummary> = {};
    for (const [role, a] of byRole) {
      const resolved = this.resolveLimit(companyId, role);
      roles[role] = {
        cost_usd_known: Number(a.spentUsd.toFixed(6)),
        cost_complete: a.unknownPriceCalls === 0,
        unknown_price_calls: a.unknownPriceCalls,
        calls: a.calls,
        tokens_in: a.tokensIn,
        tokens_out: a.tokensOut,
        limit_usd: resolved.limit_usd,
        limit_source: resolved.source,
        remaining_usd:
          resolved.limit_usd === null ? null : Number(Math.max(0, resolved.limit_usd - a.spentUsd).toFixed(6)),
      };
    }
    const byCode: Record<string, number> = {};
    let refusalCount = 0;
    for (const r of this.readRows(this.refusalsFile(companyId))) {
      if (String(r.period) !== period) continue;
      refusalCount += 1;
      const code = String(r.code ?? "unknown");
      byCode[code] = (byCode[code] ?? 0) + 1;
    }
    return {
      company_id: companyId,
      period,
      classes: ["agent", "customer"],
      roles,
      refusals: { count: refusalCount, by_code: byCode },
      ledger_overflow_rows: this.overflowFor(companyId, period),
      customer: this.customerAccounting(companyId, period),
      generated_at: this.nowFn().toISOString(),
    };
  }
}

let singleton: UsageLedger | null = null;

/** Process-wide ledger from config. Loading happens here so a broken config fails loudly at first gateway use / boot warm-up. */
export function usageLedger(): UsageLedger {
  if (!singleton) singleton = new UsageLedger(loadUsageConfig());
  return singleton;
}

export function setUsageLedgerForTest(l: UsageLedger | null): void {
  singleton = l;
}
