"use strict";
/**
 * Rate limiting at MCP dispatch (MASTER §13). The door charges per tenant
 * BEFORE the handler runs: the control calls reach the stub API, the refused
 * call does not (stub call count does not move), and a second tenant is
 * unaffected. Window expiry is proven with a 1-second window.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const { spawn } = require("node:child_process");
const path = require("node:path");

async function setup(rules) {
  const calls = [];
  const api = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ path: req.url, body: body ? JSON.parse(body) : {} });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, reply: "hello" }));
    });
  });
  await new Promise((res) => api.listen(0, "127.0.0.1", res));
  const apiUrl = `http://127.0.0.1:${api.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helix-mcp-rates-"));
  const limits = path.join(dir, "rate-limits.json");
  fs.writeFileSync(limits, JSON.stringify({
    version: 1,
    defaults: { max_requests: 600, window_seconds: 60 },
    doors: { "tools-call": rules },
    max_keys: 10000,
  }));
  const proc = spawn(process.execPath, [path.join(__dirname, "helix-mcp.js")], {
    env: { ...process.env, HELIX_API_URL: apiUrl, HELIX_MCP_RATE_LIMITS: limits },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = [];
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const next = pending.shift();
      if (next) next(JSON.parse(line));
    }
  });
  let seq = 0;
  const rpc = (method, params) => {
    const id = ++seq;
    const p = new Promise((res) => pending.push(res));
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  };
  const close = () =>
    new Promise((res) => {
      proc.stdin.end();
      proc.on("exit", () => api.close(() => res()));
    });
  const call = (companyId) =>
    rpc("tools/call", { name: "voice_call", arguments: { companyId, message: "hi" } });
  return { calls, close, call };
}

test("dispatch door: excess refused by name before the handler/API, second tenant unaffected", async () => {
  const { calls, close, call } = await setup({ max_requests: 2, window_seconds: 60 });
  try {
    for (let i = 0; i < 2; i++) {
      const { result } = await call("demo-barber");
      assert.equal(result.isError, false, JSON.stringify(result));
    }
    assert.equal(calls.length, 2);
    const refused = await call("demo-barber");
    assert.equal(refused.result.isError, true);
    const body = JSON.parse(refused.result.content[0].text);
    assert.equal(body.code, "rate_limit_exceeded");
    assert.equal(body.door, "tools-call");
    assert.ok(body.retry_after_seconds > 0);
    assert.equal(calls.length, 2, "a refused dispatch must not reach the handler/API");
    // second tenant: different bucket, admitted
    const other = await call("cafe");
    assert.equal(other.result.isError, false, JSON.stringify(other.result));
    assert.equal(calls.length, 3);
  } finally {
    await close();
  }
});

test("dispatch door: window expiry readmits the tenant", async () => {
  const { calls, close, call } = await setup({ max_requests: 1, window_seconds: 1 });
  try {
    const first = await call("demo-barber");
    assert.equal(first.result.isError, false);
    const refused = await call("demo-barber");
    assert.equal(refused.result.isError, true);
    assert.equal(calls.length, 1);
    await new Promise((r) => setTimeout(r, 1100));
    const after = await call("demo-barber");
    assert.equal(after.result.isError, false, JSON.stringify(after.result));
    assert.equal(calls.length, 2);
  } finally {
    await close();
  }
});
