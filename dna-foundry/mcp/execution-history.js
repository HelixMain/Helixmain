"use strict";
/**
 * execution-history.js — the MCP-side ledger for tool calls.
 *
 * One JSON line per call, append-only, hash-chained: each entry's `hash` covers its
 * own body plus the previous entry's hash. A reader recomputes the chain, so a line
 * edited or removed after the fact is *detected* rather than silently believed.
 *
 * What is intentionally NOT stored:
 *   - the tool arguments. A hash and the sorted key names are enough to tell two
 *     calls apart and to see which fields were used; an email, a card field, or a
 *     customer note never lands on disk here.
 *   - the card body. A tenant id is an identifier, not card content.
 *
 * Outcomes mean the same thing everywhere in OMO:
 *   allowed  the call ran and its result was usable
 *   refused  it was stopped before the work happened (unknown tool, missing arg,
 *            no grant); refusing is a normal answer, not a failure
 *   failed   it was attempted and did not produce a usable result, with a
 *            reason_code that says *which* failure: downstream_unreachable,
 *            downstream_timeout, downstream_malformed_result, downstream_error,
 *            invalid_arguments, handler_failed
 *
 * Honest limits (also in docs/execution-history.md): an attacker with write access
 * to the file can rewrite the whole chain, not just one line. Detection works for
 * partial tampering, which is what an operator actually hits. There is no signing
 * key here; the gatekeeper's SQLite ledger is the authoritative record for /invoke.
 *
 * Env:
 *   HELIX_EXECUTION_HISTORY  path to the JSONL file (default dna-foundry/mcp/data/
 *                            execution-history.jsonl, created on first write)
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const GENESIS = "0".repeat(64);
const DEFAULT_FILE =
  process.env.HELIX_EXECUTION_HISTORY ||
  path.join(__dirname, "data", "execution-history.jsonl");

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

/** Deterministic JSON: sorted keys at every level, so a hash is stable across
 *  processes and Node versions. */
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Serialise appends across processes. Two MCP servers share one ledger, so an
 *  unlocked append could fork the chain. Bounded wait, then a named error rather
 *  than silence. */
function withLock(file, fn) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx");
      try {
        return fn();
      } finally {
        fs.closeSync(fd);
        try {
          fs.unlinkSync(lock);
        } catch {
          /* another process may have cleaned a stale lock; nothing to do */
        }
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() > deadline) throw new Error("execution history is locked by another writer");
      sleep(10);
    }
  }
}

/** Read and parse every complete line. A trailing partial line (a concurrent
 *  append) is ignored, not treated as corruption. */
function readLines(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  if (!raw.trim()) return [];
  const parts = raw.split("\n");
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i].trim();
    if (!line) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A partial last line is a write in flight, not a broken record.
      if (i === parts.length - 1) break;
      entries.push({ __unparsable: true, __line: i + 1 });
    }
  }
  return entries;
}

function lastEntry(file) {
  const entries = readLines(file);
  for (let i = entries.length - 1; i >= 0; i--) {
    if (!entries[i].__unparsable) return entries[i];
  }
  return null;
}

/**
 * Append one call. Returns `{ok:true, entry}` or `{ok:false, error}`; it never
 * throws, because a ledger problem must not turn a completed tool call into a
 * client-visible failure. Callers report `ok:false` on stderr and continue.
 */
function record(fields, file = DEFAULT_FILE) {
  try {
    return withLock(file, () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const prev = lastEntry(file);
      const prevHash = prev ? prev.hash : GENESIS;
      const seq = (prev ? prev.seq : 0) + 1;
      const args = fields.args === undefined ? {} : fields.args;
      const body = {
        v: 1,
        seq,
        id: crypto.randomUUID(),
        at: new Date().toISOString(),
        server: fields.server || "unknown",
        tool: fields.tool || null,
        outcome: fields.outcome,
        reason_code: fields.reasonCode || "unknown",
        reason: String(fields.reason || "").slice(0, 240),
        tenant: fields.tenant || null,
        session: fields.session || null,
        action_id: fields.actionId || null,
        receipt_ref: fields.receiptRef || null,
        http_status: Number.isInteger(fields.httpStatus) ? fields.httpStatus : null,
        arg_keys: args && typeof args === "object" && !Array.isArray(args) ? Object.keys(args).sort() : [],
        args_hash: sha256(canonical(args)),
        duration_ms: Number.isFinite(fields.durationMs) ? fields.durationMs : null,
        prev: prevHash,
      };
      const entry = { ...body, hash: sha256(`${prevHash}\n${canonical(body)}`) };
      fs.appendFileSync(file, `${canonical(entry)}\n`, { mode: 0o600 });
      return { ok: true, entry };
    });
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

/** Verify the chain from the first line. Returns {ok, broken_at, reason}. */
function verify(entries) {
  let prevHash = GENESIS;
  let expectedSeq = 1;
  for (const entry of entries) {
    if (entry.__unparsable) {
      return { ok: false, broken_at: entry.__line, reason: "a line is not valid JSON" };
    }
    // Seq before the link: a removed row breaks both, and the gap is the clearer
    // diagnosis. A reordered row is caught here too, before its prev is checked.
    if (entry.seq !== expectedSeq) {
      return {
        ok: false,
        broken_at: entry.seq,
        reason: `expected seq ${expectedSeq}, found ${entry.seq} (a row was removed or reordered)`,
      };
    }
    if (entry.prev !== prevHash) {
      return {
        ok: false,
        broken_at: entry.seq,
        reason: "the link to the previous entry does not match",
      };
    }
    const { hash, ...body } = entry;
    if (sha256(`${prevHash}\n${canonical(body)}`) !== hash) {
      return { ok: false, broken_at: entry.seq, reason: "the entry hash does not match its body" };
    }
    prevHash = hash;
    expectedSeq += 1;
  }
  return { ok: true, broken_at: null, reason: null };
}

/**
 * A page of history, newest first. Filters are exact; `before_seq` is exclusive,
 * so paging with the last seq you saw cannot repeat or skip a row.
 */
function list(opts = {}, file = DEFAULT_FILE) {
  const entries = readLines(file);
  const chain = verify(entries);
  const good = entries.filter((e) => !e.__unparsable);
  const filtered = good
    .filter((e) => (opts.tool ? e.tool === opts.tool : true))
    .filter((e) => (opts.outcome ? e.outcome === opts.outcome : true))
    .filter((e) => (opts.beforeSeq ? e.seq < opts.beforeSeq : true))
    .sort((a, b) => b.seq - a.seq);
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
  return {
    entries: filtered.slice(0, limit),
    count: Math.min(filtered.length, limit),
    total: good.length,
    chain_ok: chain.ok,
    chain: chain.ok ? null : { broken_at: chain.broken_at, reason: chain.reason },
    order: "seq_desc",
    file,
  };
}

module.exports = { record, list, verify, canonical, sha256, DEFAULT_FILE, GENESIS };

// Operator CLI: `node execution-history.js list|verify [--limit N] [--tool X]
// [--outcome Y] [--before N] [--file PATH]`. The MCP tool is the agent surface;
// this exists so a person can read the same ledger without an MCP client.
if (require.main === module) {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const file = flag("file") || DEFAULT_FILE;
  const cmd = argv[0] === "verify" ? "verify" : "list";
  const page = list(
    {
      limit: flag("limit"),
      tool: flag("tool"),
      outcome: flag("outcome"),
      beforeSeq: flag("before"),
    },
    file
  );
  if (cmd === "verify") {
    process.stdout.write(
      JSON.stringify(
        { chain_ok: page.chain_ok, chain: page.chain, entries: page.total, file },
        null,
        2
      ) + "\n"
    );
    process.exit(page.chain_ok ? 0 : 1);
  }
  process.stdout.write(JSON.stringify(page, null, 2) + "\n");
}
