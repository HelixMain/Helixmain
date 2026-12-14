"use strict";
/**
 * execution-history.test.js — the MCP ledger records once, names failures, and
 * detects a rewritten file.
 *
 * The unit half drives the module directly. The integration half starts the real
 * helix-mcp process and reads the file it wrote, so a wiring mistake (recording
 * before the answer, or not at all) fails here rather than being invisible.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const history = require("./execution-history");

function tempFile() {
  return path.join(
    os.tmpdir(),
    `helix-hist-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`
  );
}

function lines(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("entries are appended in order and the chain verifies", () => {
  const file = tempFile();
  try {
    for (const tool of ["a", "b", "c"]) {
      const r = history.record(
        { server: "helix-mcp", tool, outcome: "allowed", reasonCode: "ok", reason: "done" },
        file
      );
      assert.equal(r.ok, true, r.error);
    }
    const page = history.list({}, file);
    assert.equal(page.chain_ok, true);
    assert.deepEqual(page.entries.map((e) => e.tool), ["c", "b", "a"]);
    assert.deepEqual(page.entries.map((e) => e.seq), [3, 2, 1]);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("editing one line is detected, and the broken seq is named", () => {
  const file = tempFile();
  try {
    for (const tool of ["a", "b", "c"]) {
      history.record(
        { server: "helix-mcp", tool, outcome: "allowed", reasonCode: "ok", reason: "done" },
        file
      );
    }
    const all = lines(file);
    all[1].reason = "nothing to see here";
    fs.writeFileSync(file, all.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const page = history.list({}, file);
    assert.equal(page.chain_ok, false);
    assert.equal(page.chain.broken_at, 2);
    assert.match(page.chain.reason, /hash does not match/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("removing a middle line is detected as a seq gap", () => {
  const file = tempFile();
  try {
    for (const tool of ["a", "b", "c"]) {
      history.record(
        { server: "helix-mcp", tool, outcome: "allowed", reasonCode: "ok", reason: "done" },
        file
      );
    }
    const all = lines(file);
    fs.writeFileSync(file, [all[0], all[2]].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const page = history.list({}, file);
    assert.equal(page.chain_ok, false);
    assert.equal(page.chain.broken_at, 3);
    assert.match(page.chain.reason, /removed or reordered/);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("arguments are hashed, never stored, and keys are kept for debugging", () => {
  const file = tempFile();
  try {
    const secret = "test-ceo-private@example.invalid";
    const note = "do not store this sentence";
    const r = history.record(
      {
        server: "helix-mcp",
        tool: "voice_call",
        outcome: "allowed",
        reasonCode: "ok",
        reason: "the tool completed",
        tenant: "demo-barber",
        args: { companyId: "demo-barber", message: secret, note },
      },
      file
    );
    assert.equal(r.ok, true, r.error);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes(secret), "an argument value must not reach the ledger");
    assert.ok(!raw.includes(note), "an argument value must not reach the ledger");
    const [entry] = lines(file);
    assert.deepEqual(entry.arg_keys, ["companyId", "message", "note"]);
    assert.match(entry.args_hash, /^[0-9a-f]{64}$/);
    assert.equal(entry.tenant, "demo-barber");
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test("filters and the before_seq cursor are exact and cannot repeat a row", () => {
  const file = tempFile();
  try {
    history.record(
      { server: "helix-mcp", tool: "a", outcome: "failed", reasonCode: "downstream_timeout", reason: "slow" },
      file
    );
    history.record(
      { server: "helix-mcp", tool: "b", outcome: "allowed", reasonCode: "ok", reason: "done" },
      file
    );
    history.record(
      { server: "helix-mcp", tool: "c", outcome: "failed", reasonCode: "downstream_unreachable", reason: "down" },
      file
    );

    const failed = history.list({ outcome: "failed" }, file);
    assert.deepEqual(failed.entries.map((e) => e.tool), ["c", "a"]);
    assert.equal(failed.chain_ok, true);

    const older = history.list({ beforeSeq: 3 }, file);
    assert.deepEqual(older.entries.map((e) => e.seq), [2, 1]);
    assert.ok(older.entries.every((e) => e.seq < 3));

    const byTool = history.list({ tool: "b" }, file);
    assert.deepEqual(byTool.entries.map((e) => e.tool), ["b"]);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

// ── integration: the real server writes the ledger ─────────────────────────

function spawnHelix(file) {
  const proc = spawn(process.execPath, [path.join(__dirname, "helix-mcp.js")], {
    env: { ...process.env, HELIX_EXECUTION_HISTORY: file, HELIX_API_URL: "http://127.0.0.1:1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = [];
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (c) => {
    buf += c;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const msg = JSON.parse(line);
      const next = pending.shift();
      if (next) next(msg);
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
      proc.on("exit", () => res());
    });
  return { rpc, close };
}

test("a refused call is recorded once and history_list does not include itself", async () => {
  const file = tempFile();
  const { rpc, close } = spawnHelix(file);
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const refused = await rpc("tools/call", {
      name: "no_such_tool",
      arguments: { secret: "test-marker-do-not-store-0001" },
    });
    assert.ok(refused.error, "unknown tool is a JSON-RPC refusal");

    const first = await rpc("tools/call", { name: "history_list", arguments: {} });
    const page = JSON.parse(first.result.content[0].text);
    assert.equal(page.count, 1);
    assert.equal(page.entries[0].tool, "no_such_tool");
    assert.equal(page.entries[0].outcome, "refused");
    assert.equal(page.entries[0].reason_code, "unknown_tool");
    assert.equal(page.chain_ok, true);
    assert.equal(page.entries[0].args_hash !== undefined, true);

    // The read itself is recorded after its answer, so the second read sees it and
    // the first did not. This is the proof that history_list cannot see its own
    // answer into existence.
    const second = await rpc("tools/call", { name: "history_list", arguments: {} });
    const page2 = JSON.parse(second.result.content[0].text);
    assert.equal(page2.count, 2);
    assert.equal(page2.entries[0].tool, "history_list");
    assert.equal(page2.entries[0].outcome, "allowed");

    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes("test-marker-do-not-store-0001"), "an argument value reached the ledger");
  } finally {
    await close();
    fs.rmSync(file, { force: true });
  }
});

test("the tool is published read-only, so it cannot be classified as a write", async () => {
  const file = tempFile();
  const { rpc, close } = spawnHelix(file);
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    const { result } = await rpc("tools/list", {});
    const tool = result.tools.find((t) => t.name === "history_list");
    assert.ok(tool, "history_list is advertised");
    assert.equal(tool.annotations.readOnlyHint, true);
  } finally {
    await close();
    fs.rmSync(file, { force: true });
  }
});
