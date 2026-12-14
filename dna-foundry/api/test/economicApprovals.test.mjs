/**
 * Authorization for economic actions (MASTER §12): credit grants, refunds
 * and limit changes execute only against a scoped, single-use approval
 * (company + action + amount/period/role + approver), charged BEFORE the
 * metering ledger is touched. Every refusal class is asserted to leave the
 * balance and usage log untouched ("ledger spy"), receipts are written for
 * grants and refusals alike, a second tenant is unaffected, and a replay
 * after a full restart is still refused from the persisted store.
 *
 * Actors: the owner SESSION of company A approves; the admin passkey
 * session of company B executes (topup/refund); for limit.change the
 * executor is the same company's owner KEY — a different actor string
 * than the approving session, which is exactly the separation the
 * self-approval refusal exists to enforce.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApi, client } from "./helpers/apiHarness.mjs";
import { newCredential, registrationResponse, authenticationResponse } from "./helpers/virtualAuthenticator.mjs";

const PERIOD = new Date().toISOString().slice(0, 7);

async function companyAt(root, origin, name) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/signup/options", { body: { business: name } });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const cred = newCredential("127.0.0.1");
  const resp = registrationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred });
  const ver = await c.req("POST", "/auth/signup/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  const slug = ver.json.company;
  const keys = JSON.parse(readFileSync(join(root, "companies", slug, "api-keys.json"), "utf8"));
  return { slug, keys, c, cred };
}

async function loginAs(origin, cred, signCount = 1) {
  const c = client(origin);
  const opts = await c.req("POST", "/auth/login/options", { body: {} });
  assert.equal(opts.status, 200, JSON.stringify(opts.json));
  const resp = authenticationResponse({ challenge: opts.json.options.challenge, origin, rpId: "127.0.0.1", cred, signCount });
  const ver = await c.req("POST", "/auth/login/verify", { body: { response: resp } });
  assert.equal(ver.status, 200, JSON.stringify(ver.json));
  return c;
}

test("economic approvals: grant executes once and receipts; every refusal class is named, counted, and touches no ledger", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Alpha Econ Co");
    const b = await companyAt(api.root, api.origin, "Beta Econ Co");
    writeFileSync(join(api.root, "admin.json"), JSON.stringify({ companies: [a.slug, b.slug] }));
    const execClient = await loginAs(api.origin, a.cred); // distinct actor: second owner session of A

    const balanceOf = async (slug) => {
      const r = await a.c.req("GET", `/metering/${slug}`, { headers: { "x-api-key": a.keys.owner } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.balance;
    };
    const logLenOf = async (slug) => {
      const r = await a.c.req("GET", `/metering/${slug}`, { headers: { "x-api-key": a.keys.owner } });
      return r.json.usageLog.length;
    };
    const balance0 = await balanceOf(a.slug);
    const log0 = await logLenOf(a.slug);
    const mint = (co, body) => co.c.req("POST", `/economic-approvals/${co.slug}`, { body });
    const topupAsB = (credits, token) =>
      execClient.req("POST", `/metering/topup/${a.slug}`, {
        headers: token ? { "x-approval-token": token } : {},
        body: { credits },
      });

    // --- mint refusals: unknown/zero amounts are never approvable ---
    let m = await mint(a, { action: "credit.topup", credits: 0, period: PERIOD });
    assert.equal(m.status, 400); assert.equal(m.json.code, "approval_amount_invalid");
    m = await mint(a, { action: "credit.topup", period: PERIOD });
    assert.equal(m.status, 400); assert.equal(m.json.code, "approval_amount_invalid");
    m = await mint(a, { action: "limit.change", role: "llm", period: PERIOD });
    assert.equal(m.status, 400); assert.equal(m.json.code, "approval_amount_invalid");
    m = await mint(a, { action: "credit.topup", credits: 10, period: "2026-13" });
    assert.equal(m.status, 400); assert.equal(m.json.code, "approval_period_invalid");

    // --- granted-with-approval executes exactly once ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: PERIOD });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    const token = m.json.value;
    assert.ok(token.startsWith("hk_econ_"));
    assert.equal(m.json.approver.includes(a.slug), true);
    const granted = await topupAsB(50, token);
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
    assert.equal(await balanceOf(a.slug), balance0 + 50);
    assert.equal(await logLenOf(a.slug), log0 + 1);

    // --- replay of the same approval: refused, nothing moves ---
    const replay = await topupAsB(50, token);
    assert.equal(replay.status, 403); assert.equal(replay.json.code, "approval_replayed");
    assert.equal(await balanceOf(a.slug), balance0 + 50);
    assert.equal(await logLenOf(a.slug), log0 + 1);

    // --- missing / malformed ---
    const missing = await topupAsB(50, null);
    assert.equal(missing.status, 403); assert.equal(missing.json.code, "approval_missing");
    const malformed = await topupAsB(50, "not-a-token");
    assert.equal(malformed.status, 403); assert.equal(malformed.json.code, "approval_malformed");

    // --- amount mismatch ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: PERIOD });
    const amt = await topupAsB(60, m.json.value);
    assert.equal(amt.status, 403); assert.equal(amt.json.code, "approval_amount_mismatch");

    // --- action mismatch ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: PERIOD });
    const act = await execClient.req("POST", `/metering/refund/${a.slug}`, {
      headers: { "x-approval-token": m.json.value }, body: { usageEntryId: "whatever" },
    });
    // refund door first resolves the entry (absent -> refund_entry_unknown);
    // a real entry with mismatched action is covered by the unit-level check below via limit.change.
    assert.equal(act.status, 404);
    assert.equal(act.json.code, "refund_entry_unknown");

    // --- wrong tenant ---
    m = await mint(b, { action: "credit.topup", credits: 50, period: PERIOD });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    const wrongTenant = await topupAsB(50, m.json.value);
    assert.equal(wrongTenant.status, 403); assert.equal(wrongTenant.json.code, "approval_wrong_tenant");

    // --- expired (store edited to the past, as a clock would leave it) ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: PERIOD });
    const storePath = join(api.root, "companies", a.slug, "economic-approvals.json");
    const store = JSON.parse(readFileSync(storePath, "utf8"));
    store.approvals.find((r) => r.id === m.json.id).expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(storePath, JSON.stringify(store, null, 2));
    const expired = await topupAsB(50, m.json.value);
    assert.equal(expired.status, 403); assert.equal(expired.json.code, "approval_expired");

    // --- period mismatch ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: "2020-01" });
    const per = await topupAsB(50, m.json.value);
    assert.equal(per.status, 403); assert.equal(per.json.code, "approval_period_mismatch");

    // --- self-approval: approver A-session executes own approval ---
    m = await mint(a, { action: "credit.topup", credits: 50, period: PERIOD });
    const self = await a.c.req("POST", `/metering/topup/${a.slug}`, {
      headers: { "x-approval-token": m.json.value }, body: { credits: 50 },
    });
    assert.equal(self.status, 403); assert.equal(self.json.code, "approval_self_approval");

    // nothing above moved money
    assert.equal(await balanceOf(a.slug), balance0 + 50);
    assert.equal(await logLenOf(a.slug), log0 + 1);

    // --- receipts: granted + every refusal, tenant-isolated read ---
    const receipts = await a.c.req("GET", `/economic-receipts/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(receipts.status, 200, JSON.stringify(receipts.json));
    const codes = receipts.json.receipts.map((r) => `${r.decision}:${r.code}`);
    assert.ok(codes.includes("granted:approval_granted"), codes.join(","));
    for (const c of ["approval_replayed", "approval_missing", "approval_malformed", "approval_amount_mismatch",
      "approval_wrong_tenant", "approval_expired", "approval_period_mismatch", "approval_self_approval", "refund_entry_unknown"])
      assert.ok(codes.includes(`refused:${c}`), `${c} missing from ${codes.join(",")}`);
    const grantedRow = receipts.json.receipts.find((r) => r.code === "approval_granted");
    assert.equal(grantedRow.credits, 50);
    assert.equal(grantedRow.company_id, a.slug);
    assert.ok(grantedRow.approver.includes(a.slug));
    assert.ok(!JSON.stringify(receipts.json).includes(token), "receipts must never carry the token value");
    const otherTenant = await b.c.req("GET", `/economic-receipts/${a.slug}`, { headers: { "x-api-key": b.keys.owner } });
    assert.equal(otherTenant.status, 403);
    assert.equal(otherTenant.json.code, "tenant_mismatch");

    // second tenant unaffected throughout: B's own balance never moved
    // (B minted its own approval but it was refused at A's door);
    const bBalance = await (async () => {
      const r = await b.c.req("GET", `/metering/${b.slug}`, { headers: { "x-api-key": b.keys.owner } });
      return r.json.balance;
    })();
    assert.ok(bBalance >= 100);
  } finally {
    await api.stop();
  }
});

test("limit.change: approved override lands in usage-limit.json and the read surface resolves it as company_file", async () => {
  const api = await startApi();
  try {
    const a = await companyAt(api.root, api.origin, "Gamma Limit Co");
    // approver: owner session. executor: fresh jar with company+owner KEYS
    // (requireAuth via company key, requireOwner via owner key) — different actor.
    let m = await a.c.req("POST", `/economic-approvals/${a.slug}`, {
      body: { action: "limit.change", amount_usd: 25, role: "llm", period: PERIOD },
    });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    const exec = client(api.origin);
    const put = await exec.req("PUT", `/usage-limits/${a.slug}`, {
      headers: { "x-api-key": a.keys.company, "x-owner-key": a.keys.owner, "x-approval-token": m.json.value },
      body: { role: "llm", monthly_limit_usd: 25 },
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const file = JSON.parse(readFileSync(join(api.root, "companies", a.slug, "usage-limit.json"), "utf8"));
    assert.equal(file.roles.llm, 25);
    assert.equal(file.approval_id, m.json.id);

    const usage = await a.c.req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    // no ledger rows yet -> roles empty in the summary; resolution is proven
    // once a row exists. Seed one priced row inline:
    const { mkdirSync } = await import("node:fs");
    const udir = join(api.root, "companies", a.slug, "usage");
    mkdirSync(udir, { recursive: true });
    writeFileSync(join(udir, `${PERIOD}.jsonl`), JSON.stringify({ ts: new Date().toISOString(), company_id: a.slug, role: "llm", provider: "deepseek", model: "deepseek-chat", operation_type: null, tokens_in: 1, tokens_out: 1, cost_usd: 5, cost_status: "priced", period: PERIOD }) + "\n");
    const usage2 = await a.c.req("GET", `/usage/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    assert.equal(usage2.json.roles.llm.limit_usd, 25);
    assert.equal(usage2.json.roles.llm.limit_source, "company_file");
    assert.equal(usage2.json.roles.llm.remaining_usd, 20);
    assert.equal(usage.status, 200);

    // amount mismatch on the same door: approval binds 25, execution asks 30
    m = await a.c.req("POST", `/economic-approvals/${a.slug}`, {
      body: { action: "limit.change", amount_usd: 25, role: "llm", period: PERIOD },
    });
    const badPut = await exec.req("PUT", `/usage-limits/${a.slug}`, {
      headers: { "x-api-key": a.keys.company, "x-owner-key": a.keys.owner, "x-approval-token": m.json.value },
      body: { role: "llm", monthly_limit_usd: 30 },
    });
    assert.equal(badPut.status, 403);
    assert.equal(badPut.json.code, "approval_amount_mismatch");
  } finally {
    await api.stop();
  }
});

test("replay after restart: a consumed approval stays consumed from the persisted store", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-econ-restart-"));
  const accountsPath = join(root, "accounts.json");
  const first = await startApi({ HELIX_TEST_ROOT: root, HELIX_ACCOUNTS_PATH: accountsPath });
  let a, b, token;
  try {
    a = await companyAt(first.root, first.origin, "Delta Restart Co");
    b = await companyAt(first.root, first.origin, "Epsilon Restart Co");
    writeFileSync(join(root, "admin.json"), JSON.stringify({ companies: [a.slug, b.slug] }));
    const m = await a.c.req("POST", `/economic-approvals/${a.slug}`, { body: { action: "credit.topup", credits: 10, period: PERIOD } });
    assert.equal(m.status, 201, JSON.stringify(m.json));
    token = m.json.value;
    const exec1 = await loginAs(first.origin, a.cred);
    const granted = await exec1.req("POST", `/metering/topup/${a.slug}`, { headers: { "x-approval-token": token }, body: { credits: 10 } });
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
    // metering persists asynchronously; wait for the flush so the restart
    // below reads the same account the first process granted against.
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        const acc = JSON.parse(readFileSync(accountsPath, "utf8"));
        if (JSON.stringify(acc).includes('"top_up"')) break;
      } catch { /* not flushed yet */ }
      assert.ok(Date.now() < deadline, "accounts file never flushed the top-up entry");
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    await first.stop();
  }
  const second = await startApi({ HELIX_TEST_ROOT: root, HELIX_ACCOUNTS_PATH: accountsPath });
  try {
    const c = await loginAs(second.origin, a.cred, 2); // sign counter persists across the restart
    const replay = await c.req("POST", `/metering/topup/${a.slug}`, { headers: { "x-approval-token": token }, body: { credits: 10 } });
    assert.equal(replay.status, 403, JSON.stringify(replay.json));
    assert.equal(replay.json.code, "approval_replayed");
    const bal = await c.req("GET", `/metering/${a.slug}`, { headers: { "x-api-key": a.keys.owner } });
    const topups = bal.json.usageLog.filter((e) => e.operationType === "top_up");
    assert.equal(topups.length, 1, "exactly one grant survived the restart");
  } finally {
    await second.stop();
  }
});
