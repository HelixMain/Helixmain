#!/usr/bin/env node
/**
 * Reconciliation job (MASTER §12 item 2): recompute one company's period
 * totals from the raw usage ledger rows (+ metering accounts file) and
 * report every mismatch by name. Read-only and idempotent — running it
 * twice on unchanged data prints the identical report and writes nothing.
 *
 * Usage: node infra/reconcile-usage.mjs <companyId> [YYYY-MM]
 * Env:   HELIX_COMPANIES / HELIX_CARD_ROOT (companies root),
 *        HELIX_USAGE_FILE (limits/prices config), HELIX_ACCOUNTS_PATH.
 *        Requires a built API (dna-foundry/api/dist) — it imports the same
 *        UsageLedger the server uses, so there is one implementation.
 * Exit:  0 = reconciled clean, 2 = mismatches found, 1 = job could not run.
 * Limits: per-host files only; no cross-host aggregation (see
 * docs/usage-ledger.md).
 */
import { UsageLedger, loadUsageConfig } from "../dna-foundry/api/dist/services/usageLedger.js";

const [companyId, periodArg] = process.argv.slice(2);
if (!companyId) {
  console.error("usage: reconcile-usage.mjs <companyId> [YYYY-MM]");
  process.exit(1);
}
try {
  const ledger = new UsageLedger(loadUsageConfig());
  const report = ledger.reconcile(companyId, periodArg);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.status === "ok" ? 0 : 2);
} catch (e) {
  console.error(`usage reconcile failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
