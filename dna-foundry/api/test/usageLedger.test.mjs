/**
 * Per-company provider cost tracking + usage limits (MASTER §12).
 *
 * Proven end to end at the gateway: a priced call lands a durable ledger
 * row; the next call from a company already over its configured limit is
 * refused by name (usage_limit_exceeded) with NO provider fetch and NO new
 * cost row; a second company is unaffected; a provider/model with no
 * configured price is recorded unknown_price with cost null — never guessed
 * and never zero. Plus the joined GET /usage/:companyId read surface with
 * its tenant-isolation test.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse } from "./helpers/virtualAuthenticator.mjs";

const require = createRequire(import.meta.url);

// --- in-process gateway setup (env must precede the dynamic import) ----------
const companies = mkdtempSync(join(tmpdir(), "helix-usage-"));
process.env.HELIX_COMPANIES = companies;
process.env.HELIX_COMPANIES_DIR = companies;
process.env.HELIX_CARD_ROOT = companies;
const settingsDir = mkdtempSync(join(tmpdir(), "helix-usage-settings-"));
process.env.HELIX_SETTINGS_FILE = join(settingsDir, "settings.json");
writeFileSync(process.env.HELIX_SETTINGS_FILE, JSON.stringify({ provider: "deepseek" }));
process.env.DEEPSEEK_API_KEY = "sk-test-deepseek";
process.env.OPENAI_API_KEY = "sk-test-openai";
delete process.env.HELIX_PROVIDER_REGISTRY;
delete process.env.HELIX_PROVIDER_REGISTRY_DEFAULTS;

const usageDir = mkdtempSync(join(tmpdir(), "helix-usage-config-"));
const usageFile = join(usageDir, "usage-limits.json");
writeFileSync(usageFile, JSON.stringify({
  version: 1,
  prices: { "deepseek/deepseek-chat": { input_per_1m_usd: 0.2, output_per_1m_usd: 0.4 } },
  limits: { default_monthly_usd: null, roles: { llm: 0.000001 }, companies: {} },
  max_rows_per_period: 50000,
}));
process.env.HELIX_USAGE_FILE = usageFile;

const { AiGateway, setGatewaySleepForTests } = await import("../dist/services/aiGateway.js");
const { UsageLedger, parseUsageConfig, loadUsageConfig, DEFAULT_USAGE_CONFIG, UsageLimitError } =
  require("../dist/services/usageLedger.js");

setGatewaySleepForTests(async () => {});
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });
test.after(() => setGatewaySleepForTests(null));

function okAnswer(text = "hello") {
  return {
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    text: async () => "",
  };
}

function stubFetch() {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init?.method });
    return okAnswer();
  };
  return seen;
}

const periodNow = () => {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};
const ledgerLines = (slug) => {
  const f = join(companies, slug, "usage", `${periodNow()}.jsonl`);
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
};

test("gateway: priced call is ledgered; over-limit call refused by name with no fetch and no cost row; second tenant unaffected", async () => {
  const seen = stubFetch();
  const gw = new AiGateway();
  const call = (orgId, n) => gw.call({
    prompt: `hello ${n}`, provider: "deepseek", model: "deepseek-chat",
    orgId, cacheKey: `usage-test-${orgId}-${n}-${Date.now()}-${Math.random()}`,
  });

  const first = await call("co-a", 1);
  assert.equal(first.text, "hello");
  assert.equal(seen.length, 1);
  let rows = ledgerLines("co-a");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].company_id, "co-a");
  assert.equal(rows[0].role, "llm");
  assert.equal(rows[0].provider, "deepseek");
  assert.equal(rows[0].model, "deepseek-chat");
  assert.equal(rows[0].tokens_in, 3);
  assert.equal(rows[0].tokens_out, 2);
  assert.equal(rows[0].cost_status, "priced");
  // (3 * 0.2 + 2 * 0.4) / 1e6 = 1.4e-6 — already over the 1e-6 limit.
  assert.ok(Math.abs(rows[0].cost_usd - 0.0000014) < 1e-12, `cost ${rows[0].cost_usd}`);

  await assert.rejects(call("co-a", 2), (e) => e instanceof UsageLimitError && e.code === "usage_limit_exceeded");
  assert.equal(seen.length, 1, "over-limit refusal must not reach the provider");
  assert.equal(ledgerLines("co-a").length, 1, "over-limit refusal must not write a cost row");
  const refusals = readFileSync(join(companies, "co-a", "usage", "refusals.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0].code, "usage_limit_exceeded");

  // Second company on the same host: unaffected.
  await call("co-b", 1);
  assert.equal(seen.length, 2);
  assert.equal(ledgerLines("co-b").length, 1);
});

test("gateway: a provider/model with no configured price is recorded unknown, never guessed or zeroed", async () => {
  stubFetch();
  const gw = new AiGateway();
  await gw.call({
    prompt: "unpriced hello", provider: "openai", model: "gpt-4o-mini",
    orgId: "co-c", cacheKey: `usage-unknown-${Date.now()}-${Math.random()}`,
  });
  const rows = ledgerLines("co-c");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cost_status, "unknown_price");
  assert.equal(rows[0].cost_usd, null);
  // And the summary says so honestly instead of reporting a fake total.
  const ledger = new UsageLedger(loadUsageConfig(usageFile), companies);
  const s = ledger.summary("co-c");
  assert.equal(s.roles.llm.unknown_price_calls, 1);
  assert.equal(s.roles.llm.cost_complete, false);
  assert.equal(s.roles.llm.cost_usd_known, 0);
});

test("unit: config validation refuses by name; missing file means the stated (undecided) defaults", () => {
  assert.throws(() => parseUsageConfig({ version: 2 }, "/x/u.json"), /field "version"/);
  assert.throws(() => parseUsageConfig({ version: 1, bogus: 1 }, "/x/u.json"), /field "bogus"/);
  assert.throws(
    () => parseUsageConfig({ version: 1, limits: { roles: { llm: -5 } } }, "/x/u.json"),
    /limits\.roles\.llm/,
  );
  assert.throws(
    () => parseUsageConfig({ version: 1, prices: { "nope": { input_per_1m_usd: 1, output_per_1m_usd: 1 } } }, "/x/u.json"),
    /prices\.nope/,
  );
  const cfg = loadUsageConfig("/nonexistent/helix/usage-limits.json");
  assert.deepEqual(cfg, DEFAULT_USAGE_CONFIG);
  const ledger = new UsageLedger(cfg, companies);
  const res = ledger.resolveLimit("anyone", "llm");
  assert.equal(res.limit_usd, null);
  assert.equal(res.source, "default_none_undecided");
});

test("unit: per-period row bound drops loudly instead of growing forever", () => {
  const root = mkdtempSync(join(tmpdir(), "helix-usage-bound-"));
  const cfg = { ...structuredClone(DEFAULT_USAGE_CONFIG), max_rows_per_period: 2 };
  const ledger = new UsageLedger(cfg, root);
  const row = { companyId: "co-bound", role: "llm", provider: "deepseek", model: "deepseek-chat", tokensIn: 1, tokensOut: 1 };
  assert.ok(ledger.recordCall(row) !== null);
  assert.ok(ledger.recordCall(row) !== null);
  assert.equal(ledger.recordCall(row), null);
  assert.equal(ledger.overflowRows, 1);
  const lines = readFileSync(join(root, "co-bound", "usage", `${periodNow()}.jsonl`), "utf8").trim().split("\n");
  assert.equal(lines.length, 2);
});

// --- joined read surface -----------------------------------------------------

async function companyAt(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  return { slug, keys, c };
}

test("GET /usage/:companyId: joined per-role cost/limit/remaining/refusals, tenant-isolated, no secrets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helix-usage-route-"));
  const file = join(dir, "usage-limits.json");
  writeFileSync(file, JSON.stringify({
    version: 1,
    prices: {},
    limits: { default_monthly_usd: null, roles: { llm: 25 }, companies: {} },
    max_rows_per_period: 50000,
  }));
  const api = await startApi({ HELIX_USAGE_FILE: file });
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Usage Co");
    const b = await companyAt(api.root, api.origin, "Beta Usage Co");
    const period = periodNow();
    const udir = join(api.root, "companies", a.slug, "usage");
    mkdirSync(udir, { recursive: true });
    const priced = (cost) => ({ ts: new Date().toISOString(), company_id: a.slug, role: "llm", provider: "deepseek", model: "deepseek-chat", operation_type: null, tokens_in: 100, tokens_out: 50, cost_usd: cost, cost_status: "priced", period });
    const unknown = { ...priced(null), cost_status: "unknown_price", model: "gpt-4o-mini", provider: "openai" };
    writeFileSync(join(udir, `${period}.jsonl`), [priced(1.5), priced(2.5), unknown].map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(udir, "refusals.jsonl"), JSON.stringify({ ts: new Date().toISOString(), company_id: a.slug, role: "llm", code: "usage_limit_exceeded", period, limit_usd: 25, spent_usd_known: 25 }) + "\n");

    const mine = await a.c.req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.equal(mine.json.company_id, a.slug);
    assert.equal(mine.json.period, period);
    assert.equal(mine.json.roles.llm.calls, 3);
    assert.equal(mine.json.roles.llm.cost_usd_known, 4);
    assert.equal(mine.json.roles.llm.unknown_price_calls, 1);
    assert.equal(mine.json.roles.llm.cost_complete, false);
    assert.equal(mine.json.roles.llm.limit_usd, 25);
    assert.equal(mine.json.roles.llm.limit_source, "role");
    assert.equal(mine.json.roles.llm.remaining_usd, 21);
    assert.equal(mine.json.refusals.count, 1);
    assert.equal(mine.json.refusals.by_code.usage_limit_exceeded, 1);
    assert.ok(!JSON.stringify(mine.json).includes(a.keys.owner), "read surface must carry no secret values");

    const otherTenant = await b.c.req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(otherTenant.status, 403);
    assert.equal(otherTenant.json.code, "tenant_mismatch");

    const operator = await b.c.req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": api.operatorKey } });
    assert.equal(operator.status, 200, JSON.stringify(operator.json));

    const past = await a.c.req("GET", `/usage/${a.slug}?period=2020-01`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(past.status, 200);
    assert.deepEqual(past.json.roles, {});
    assert.equal(past.json.refusals.count, 0);
  } finally {
    await api.stop();
  }
});
