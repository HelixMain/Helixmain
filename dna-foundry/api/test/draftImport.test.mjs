import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { importCanonicalDraft, canonicalJson, mayWriteDraft } = require("../dist/services/draftImport.js");
const source = "# CARD.md — Example (DRAFT)\n";
const payload = { identity: { name: "Example", public_email: null } };
const fieldProvenance = {
  "identity.name": { value: "Example", status: "PROPOSED", source_ref: "fixture#name", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 },
  "identity.public_email": { value: null, status: "UNKNOWN", source_ref: "fixture#email", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0, reason: "not supplied" },
};

test("API import keeps null/provenance, is idempotent, and chains deterministic record hashes", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-draft-api-"));
  const first = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload, fieldProvenance });
  assert.equal(first.ok, true);
  assert.equal(first.card.version, 1);
  assert.equal(first.card.previous_version, null);
  assert.equal(first.card.previous_hash, null);
  assert.equal(first.card.canonical_payload.identity.public_email, null);
  assert.equal(first.card.field_provenance["identity.name"].status, "PROPOSED");
  assert.equal(first.card.field_provenance["identity.public_email"].status, "UNKNOWN");
  assert.equal(first.card.record_hash, createHash("sha256").update(canonicalJson(first.card.canonical_payload)).digest("hex"));

  const again = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload, fieldProvenance });
  assert.equal(again.unchanged, true);
  assert.equal(again.card.version, 1);
  assert.equal(again.card.record_hash, first.card.record_hash);

  const second = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: `${source}revision 2\n`, payload, fieldProvenance });
  assert.equal(second.card.version, 2);
  assert.equal(second.card.previous_version, 1);
  assert.equal(second.card.previous_hash, first.card.record_hash);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "example", "card.json"), "utf8")), second.card);
});

test("API import refuses incomplete field provenance and invalid null status", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-draft-api-invalid-"));
  const missing = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload, fieldProvenance: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /provenance missing/);
  const invalid = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload,
    fieldProvenance: { ...fieldProvenance, "identity.public_email": { ...fieldProvenance["identity.public_email"], status: "PROPOSED" } } });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /null fields must have UNKNOWN/);
});

test("API import detects a tampered prior canonical payload and refuses to advance the hash chain", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-draft-tamper-"));
  const first = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload, fieldProvenance: fieldProvenance });
  const cardPath = join(root, "example", "card.json");
  const tampered = JSON.parse(readFileSync(cardPath, "utf8"));
  tampered.canonical_payload.identity.name = "Changed without rehash";
  writeFileSync(cardPath, JSON.stringify(tampered, null, 2));
  const next = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: `${source}revision\n`, payload, fieldProvenance });
  assert.equal(next.ok, false, JSON.stringify(next));
  assert.match(next.error, /existing card record hash mismatch/);
  assert.equal(JSON.parse(readFileSync(cardPath, "utf8")).version, first.card.version);
  assert.equal(JSON.parse(readFileSync(cardPath, "utf8")).record_hash, first.card.record_hash);
});

test("write authorization is owner-only and tenant/portfolio scoped", () => {
  assert.equal(mayWriteDraft(undefined, "acme"), false);
  assert.equal(mayWriteDraft({ companyId: "acme", level: "company", via: "key" }, "acme"), false);
  assert.equal(mayWriteDraft({ companyId: "acme", level: "owner", via: "key" }, "acme"), true);
  assert.equal(mayWriteDraft({ companyId: "acme", level: "owner", via: "key" }, "other"), false);
  assert.equal(mayWriteDraft({ companyId: "acme", level: "owner", via: "session" }, "other", ["other"]), true);
});

test("separate processes serialize concurrent identical imports to one version", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-draft-race-"));
  const service = new URL("../dist/services/draftImport.js", import.meta.url).pathname;
  const script = `const {importCanonicalDraft}=require(process.argv[1]); const input=JSON.parse(process.argv[4]); importCanonicalDraft({companiesRoot:process.argv[2],companyId:'raceco',sourceMarkdown:process.argv[3],payload:input.payload,fieldProvenance:input.fieldProvenance}).then(x=>process.stdout.write(JSON.stringify(x))).catch(e=>{process.stderr.write(String(e));process.exit(1)});`;
  const input = JSON.stringify({ payload, fieldProvenance });
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, service, root, source, input], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.on("data", chunk => stderr += chunk);
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr)));
  });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(result => result.ok), [true, true]);
  assert.deepEqual(results.map(result => result.unchanged).sort(), [false, true]);
  assert.equal(results[0].card.record_hash, results[1].card.record_hash);
  assert.equal(JSON.parse(readFileSync(join(root, "raceco", "card.json"), "utf8")).version, 1);
});

test("API and MCP writers share the same envelope/hash in both write orders", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — NostLink (DRAFT)\nInternal fixture only.\n";
  const nostPayload = { business_name: "NostLink", public_domain: null, monthly_lean_amount: 299 };
  const nostProvenance = {
    business_name: { value: "NostLink", status: "PROPOSED", source_ref: "fixture#name", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.9 },
    public_domain: { value: null, status: "UNKNOWN", source_ref: "fixture#domain", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0, reason: "parked" },
    monthly_lean_amount: { value: 299, status: "PROPOSED", source_ref: "fixture#pricing", captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.9, notes: "currency unknown" },
  };
  const runOrder = async (apiFirst) => {
    const root = mkdtempSync(join(tmpdir(), "helix-cross-writer-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "NostLink", "CARD.md");
    mkdirSync(join(library, "NostLink"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const apiArgs = { companiesRoot: join(root, "companies"), companyId: "nostlink", sourceMarkdown: sourceText, payload: nostPayload, fieldProvenance: nostProvenance };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft",
      JSON.stringify({ source_path: sourcePath, library_root: library, company_id: "nostlink", canonical_payload: nostPayload, field_provenance: nostProvenance })],
    { env: { ...process.env, HELIX_CARD_ROOT: apiArgs.companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft(apiArgs);
    if (apiFirst) assert.equal(second.status, 0, second.stderr);
    const repeat = apiFirst ? JSON.parse(second.stdout) : second;
    const stored = JSON.parse(readFileSync(join(apiArgs.companiesRoot, "nostlink", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.previous_hash, null);
    assert.equal(stored.record_hash, apiFirst ? (first.card?.record_hash) : second.card.record_hash);
    assert.equal(stored.canonical_payload.public_domain, null);
    assert.equal(stored.field_provenance.business_name.status, "PROPOSED");
    assert.equal(stored.field_provenance.public_domain.status, "UNKNOWN");
    assert.equal(repeat.unchanged, true);
  };
  await runOrder(true);
  await runOrder(false);
});

test("cross-writer version 2 chains to version 1 in both API/MCP orders", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  for (const firstWriter of ["api", "mcp"]) {
    const root = mkdtempSync(join(tmpdir(), "helix-cross-writer-chain-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "NostLink", "CARD.md");
    mkdirSync(join(library, "NostLink"), { recursive: true });
    const companiesRoot = join(root, "companies");
    const sourceV1 = "# CARD.md — NostLink (DRAFT)\nchain fixture v1\n";
    const sourceV2 = `${sourceV1}chain fixture v2\n`;
    const payloadV1 = { name: "NostLink", public_domain: null };
    const payloadV2 = { ...payloadV1, open_question: "domain status" };
    const provenance = (payload) => Object.fromEntries(Object.entries(payload).map(([field, value]) => [field, {
      value, status: value === null ? "UNKNOWN" : "PROPOSED", source_ref: `fixture#${field}`,
      captured_at_utc: "2026-12-22T00:00:00Z", confidence: value === null ? 0 : 0.8,
      ...(value === null ? { reason: "not supplied" } : {}),
    }]));
    const apiImport = (sourceMarkdown, payload) => importCanonicalDraft({
      companiesRoot, companyId: "nostlink", sourceMarkdown, payload, fieldProvenance: provenance(payload),
    });
    const mcpImport = (sourceMarkdown, payload) => {
      writeFileSync(sourcePath, sourceMarkdown);
      return spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify({
        source_path: sourcePath, library_root: library, company_id: "nostlink",
        canonical_payload: payload, field_provenance: provenance(payload),
      })], { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    };
    writeFileSync(sourcePath, sourceV1);
    const first = firstWriter === "api" ? await apiImport(sourceV1, payloadV1) : mcpImport(sourceV1, payloadV1);
    const firstCard = firstWriter === "api" ? first.card : JSON.parse(first.stdout);
    if (firstWriter === "mcp") assert.equal(first.status, 0, first.stderr);
    writeFileSync(sourcePath, sourceV2);
    const second = firstWriter === "api" ? mcpImport(sourceV2, payloadV2) : await apiImport(sourceV2, payloadV2);
    if (firstWriter === "api") assert.equal(second.status, 0, second.stderr);
    const stored = JSON.parse(readFileSync(join(companiesRoot, "nostlink", "card.json"), "utf8"));
    assert.equal(stored.version, 2);
    assert.equal(stored.previous_version, 1);
    assert.equal(stored.previous_hash, firstCard.record_hash);
    assert.equal(stored.canonical_payload.previous_hash, firstCard.record_hash);
    assert.equal(stored.canonical_payload.public_domain, null);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
    assert.deepEqual(JSON.parse(readFileSync(join(companiesRoot, "nostlink", "card.json"), "utf8")), stored);
  }
});

test("shared canonical vectors match API and MCP for numeric thresholds, null links, and embedded YAML", () => {
  const vectors = JSON.parse(readFileSync(new URL("./fixtures/card-canonical-numeric-vectors.json", import.meta.url), "utf8"));
  const python = "import importlib.util,json,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.canonical_json(json.loads(sys.argv[2])))";
  const hashes = [];
  for (const vector of vectors) {
    const apiBytes = canonicalJson(vector.payload);
    assert.equal(apiBytes, vector.canonical_utf8, vector.label);
    const mcp = spawnSync("python3", ["-c", python, new URL("../../mcp/handlers.py", import.meta.url).pathname, JSON.stringify(vector.payload)], { encoding: "utf8" });
    assert.equal(mcp.status, 0, mcp.stderr);
    assert.equal(mcp.stdout.trim(), vector.canonical_utf8, vector.label);
    const hash = createHash("sha256").update(apiBytes, "utf8").digest("hex");
    assert.equal(hash, vector.record_hash, vector.label);
    hashes.push(hash);
  }
  assert.notEqual(hashes[0], hashes[1], "explicit previous_version:null must differ from omitted previous_version");
  assert.equal(vectors[0].payload.previous_version, null);
  assert.equal(Object.hasOwn(vectors[1].payload, "previous_version"), false);
});

test("canonical bytes preserve nested array order and Unicode across API and MCP", () => {
  const payload = { z: [{ label: "Łódź 🥟", values: ["β", null, 2] }, false], a: "line\nquote\"" };
  const apiBytes = canonicalJson(payload);
  const python = "import importlib.util,json,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.canonical_json(json.loads(sys.argv[2])))";
  const mcp = spawnSync("python3", ["-c", python, new URL("../../mcp/handlers.py", import.meta.url).pathname, JSON.stringify(payload)], { encoding: "utf8" });
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.equal(mcp.stdout.trim(), apiBytes);
  assert.equal(apiBytes, "{\"a\":\"line\\nquote\\\"\",\"z\":[{\"label\":\"Łódź 🥟\",\"values\":[\"β\",null,2]},false]}");
});

test("canonical import rejects non-finite numeric values", () => {
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.throws(() => canonicalJson({ value }), /non-finite number/);
  }
  const python = "import importlib.util,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);m.canonical_json(float(sys.argv[2]))";
  for (const value of ["nan", "inf", "-inf"]) {
    const mcp = spawnSync("python3", ["-c", python, new URL("../../mcp/handlers.py", import.meta.url).pathname, value], { encoding: "utf8" });
    assert.notEqual(mcp.status, 0, value);
    assert.match(mcp.stderr, /non-finite number/);
  }
});

test("API and MCP actual imports hash identical numeric cards in both orders", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — Numeric fixture (DRAFT)\n```yaml\nzero: 0.0\nnegative_zero: -0.0\nwhole: 1.0\nfraction: 0.5\n```\n";
  const numericPayload = { zero: 0.0, negative_zero: -0.0, whole: 1.0, fraction: 0.5, unknown: null };
  const fieldProvenance = Object.fromEntries(Object.entries(numericPayload).map(([field, value]) => [field, {
    value, status: value === null ? "UNKNOWN" : "PROPOSED", source_ref: `fixture#${field}`,
    captured_at_utc: "2026-12-22T00:00:00Z", confidence: value === null ? 0 : 0.8,
    ...(value === null ? { reason: "not supplied" } : {}),
  }]));
  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-numeric-writers-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "numeric", "CARD.md");
    mkdirSync(join(library, "numeric"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "numeric", sourceMarkdown: sourceText, payload: numericPayload, fieldProvenance };
    const mcpCall = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify({
      source_path: sourcePath, library_root: library, company_id: "numeric", canonical_payload: numericPayload, field_provenance: fieldProvenance,
    })], { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : mcpCall();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? mcpCall() : await importCanonicalDraft(apiArgs);
    if (apiFirst) assert.equal(second.status, 0, second.stderr);
    const stored = JSON.parse(readFileSync(join(companiesRoot, "numeric", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.previous_version, null);
    assert.equal(stored.canonical_payload.zero, 0);
    assert.equal(stored.canonical_payload.negative_zero, 0);
    assert.equal(stored.canonical_payload.whole, 1);
    assert.equal(stored.canonical_payload.unknown, null);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
  }
});

test("import rejects top-level payload keys reserved for the card envelope", async () => {
  const root = mkdtempSync(join(tmpdir(), "helix-draft-reserved-"));
  const forged = {
    name: "Example",
    record_hash: "0".repeat(64), version: 99, id: "other", organization_id: "other",
    previous_version: 7, previous_hash: "f".repeat(64), status: "live",
    source_sha256: "e".repeat(64), field_provenance: {}, canonical_payload: {}, import_source_payload: {},
  };
  const rejected = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload: forged, fieldProvenance: {} });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /reserved envelope field\(s\)/);
  assert.match(rejected.error, /record_hash/);
  assert.equal(rejected.card, undefined);

  const prov = (value, path) => ({ [path]: { value, status: "PROPOSED", source_ref: `fixture#${path}`, captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 } });
  const nested = { name: "Example", details: { version: 2, status: "nested-ok" } };
  const nestedProvenance = { ...prov("Example", "name"), ...prov(2, "details.version"), ...prov("nested-ok", "details.status") };
  const accepted = await importCanonicalDraft({ companiesRoot: root, companyId: "example", sourceMarkdown: source, payload: nested, fieldProvenance: nestedProvenance });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.card.version, 1);
  assert.equal(accepted.card.canonical_payload.details.version, 2);
  assert.equal(accepted.card.canonical_payload.version, 1);
});

test("key order in payload and provenance does not change the record hash across writers", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — KeyOrder (DRAFT)\nkey-order fixture\n";
  const forward = { alpha: "one", nested: { x: 1, y: [2, 3] }, omega: null };
  const reversed = { omega: null, nested: { y: [2, 3], x: 1 }, alpha: "one" };
  const provFor = (payload) => {
    const entries = {
      alpha: "one", "nested.x": 1, "nested.y[0]": 2, "nested.y[1]": 3, omega: null,
    };
    const out = {};
    for (const [path, value] of Object.entries(entries)) {
      out[path] = { value, status: value === null ? "UNKNOWN" : "PROPOSED", source_ref: `fixture#${path}`,
        captured_at_utc: "2026-12-22T00:00:00Z", confidence: value === null ? 0 : 0.8,
        ...(value === null ? { reason: "not supplied" } : {}) };
    }
    return out;
  };
  const forwardProv = provFor(forward);
  const reversedProv = Object.fromEntries(Object.entries(forwardProv).reverse());
  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-key-order-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "keyorder", "CARD.md");
    mkdirSync(join(library, "keyorder"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "keyorder", sourceMarkdown: sourceText, payload: forward, fieldProvenance: forwardProv };
    const mcpArgs = { source_path: sourcePath, library_root: library, company_id: "keyorder",
      canonical_payload: reversed, field_provenance: reversedProv };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify(mcpArgs)],
      { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft({ ...apiArgs, payload: reversed, fieldProvenance: reversedProv });
    if (apiFirst) {
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout).unchanged, true, "reordered keys must be a no-op");
    } else {
      assert.equal(second.unchanged, true, "reordered keys must be a no-op");
    }
    const stored = JSON.parse(readFileSync(join(companiesRoot, "keyorder", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.previous_version, null);
    assert.equal(stored.canonical_payload.omega, null);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
    const repeat = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (apiFirst) assert.equal(repeat.unchanged, true);
    else assert.equal(JSON.parse(repeat.stdout).unchanged, true);
  }
});

test("integers beyond double precision canonicalize identically across API and MCP", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — BigNum (DRAFT)\nbig-number fixture\n";
  // JS can only express the double-rounded values; the MCP JSON below carries the
  // exact integer digits so Python normalization must reproduce the same doubles.
  const apiPayload = { big: 9007199254740992, huge: 1e21, neg: -9007199254740996, small: 42 };
  const apiProvenance = Object.fromEntries(Object.entries(apiPayload).map(([field, value]) => [field, {
    value, status: "PROPOSED", source_ref: `fixture#${field}`, captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 }]));
  const provEntry = (v) => `{"value":${v},"status":"PROPOSED","source_ref":"fixture#f","captured_at_utc":"2026-12-22T00:00:00Z","confidence":0.8}`;
  const mcpJson = (sourcePath, library, companiesRootIgnored) => `{"source_path":${JSON.stringify(sourcePath)},"library_root":${JSON.stringify(library)},"company_id":"bignum",` +
    `"canonical_payload":{"big":9007199254740993,"huge":1000000000000000000000,"neg":-9007199254740995,"small":42},` +
    `"field_provenance":{"big":${provEntry(9007199254740993)},"huge":${provEntry(1000000000000000000000)},"neg":${provEntry(-9007199254740995)},"small":${provEntry(42)}}}`;
  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-bignum-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "bignum", "CARD.md");
    mkdirSync(join(library, "bignum"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "bignum", sourceMarkdown: sourceText, payload: apiPayload, fieldProvenance: apiProvenance };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", mcpJson(sourcePath, library)],
      { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft(apiArgs);
    if (apiFirst) {
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout).unchanged, true, "precision-normalized keys must be a no-op");
    } else {
      assert.equal(second.unchanged, true, "precision-normalized keys must be a no-op");
    }
    const stored = JSON.parse(readFileSync(join(companiesRoot, "bignum", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.canonical_payload.big, 9007199254740992);
    assert.equal(stored.canonical_payload.neg, -9007199254740996);
    assert.equal(stored.canonical_payload.huge, 1e21);
    assert.equal(stored.canonical_payload.small, 42);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
  }
});

test("canonical key order follows code points, not UTF-16 units, across API and MCP", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const tricky = { "plain": "c", "": "b", "😀": "a", "nested": { "😀": 1, "": 2 } };
  const apiBytes = canonicalJson(tricky);
  const python = "import importlib.util,json,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.canonical_json(json.loads(sys.argv[2])))";
  const mcp = spawnSync("python3", ["-c", python, join(repo, "dna-foundry/mcp/handlers.py"), JSON.stringify(tricky)], { encoding: "utf8" });
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.equal(mcp.stdout.trim(), apiBytes, "astral and high-BMP keys must sort identically");
  const e000 = String.fromCodePoint(0xE000), f600 = String.fromCodePoint(0x1F600);
  assert.equal(apiBytes, `{"nested":{"${e000}":2,"${f600}":1},"plain":"c","${e000}":"b","${f600}":"a"}`);

  const sourceText = "# CARD.md — UnicodeKeys (DRAFT)\nunicode-key fixture\n";
  const payload = { "plain": "c", "": "b", "😀": "a" };
  const provenance = Object.fromEntries(Object.entries(payload).map(([field, value]) => [field, {
    value, status: "PROPOSED", source_ref: `fixture#${field}`, captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 }]));
  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-unicode-keys-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "uk", "CARD.md");
    mkdirSync(join(library, "uk"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "uk", sourceMarkdown: sourceText, payload, fieldProvenance: provenance };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify({
      source_path: sourcePath, library_root: library, company_id: "uk", canonical_payload: payload, field_provenance: provenance,
    })], { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft(apiArgs);
    if (apiFirst) assert.equal(JSON.parse(second.stdout).unchanged, true);
    else assert.equal(second.unchanged, true);
    const stored = JSON.parse(readFileSync(join(companiesRoot, "uk", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
  }
});

test("deeply nested payloads canonicalize and import identically across API and MCP", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — DeepNest (DRAFT)\ndeep-nesting fixture\n";
  // 250 levels stays well inside both encoders' recursion limits (Python
  // canonical_json fails near ~495, JS canonicalJson near ~2981) while still
  // exercising recursive descent on both sides.
  const DEPTH = 250;
  let inner = { leaf: "bottom", n: 7 };
  for (let i = 0; i < DEPTH; i++) inner = [inner];
  const payload = { deep: inner };
  const leafPrefix = "deep" + "[0]".repeat(DEPTH);
  const fieldProvenance = {
    [`${leafPrefix}.leaf`]: { value: "bottom", status: "PROPOSED", source_ref: "fixture#leaf",
      captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 },
    [`${leafPrefix}.n`]: { value: 7, status: "PROPOSED", source_ref: "fixture#n",
      captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8 },
  };

  const apiBytes = canonicalJson(payload);
  const python = "import importlib.util,json,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.canonical_json(json.loads(sys.argv[2])))";
  const bytesCheck = spawnSync("python3", ["-c", python, join(repo, "dna-foundry/mcp/handlers.py"), JSON.stringify(payload)], { encoding: "utf8" });
  assert.equal(bytesCheck.status, 0, bytesCheck.stderr);
  assert.equal(bytesCheck.stdout.trim(), apiBytes, "deep nesting must canonicalize byte-identically");

  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-deep-nest-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "deepnest", "CARD.md");
    mkdirSync(join(library, "deepnest"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "deepnest", sourceMarkdown: sourceText, payload, fieldProvenance };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify({
      source_path: sourcePath, library_root: library, company_id: "deepnest",
      canonical_payload: payload, field_provenance: fieldProvenance,
    })], { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft(apiArgs);
    if (apiFirst) {
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout).unchanged, true, "deep-nested import must be a no-op");
    } else {
      assert.equal(second.unchanged, true, "deep-nested import must be a no-op");
    }
    const stored = JSON.parse(readFileSync(join(companiesRoot, "deepnest", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.previous_version, null);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
    let cursor = stored.canonical_payload.deep;
    for (let i = 0; i < DEPTH; i++) cursor = cursor[0];
    assert.deepEqual(cursor, { leaf: "bottom", n: 7 });
  }
});

test("lone surrogates canonicalize and import identically across API and MCP", async () => {
  const repo = new URL("../../../", import.meta.url).pathname;
  const sourceText = "# CARD.md — Surrogates (DRAFT)\nsurrogate fixture\n";
  const payload = {
    note: `a${String.fromCharCode(0xD800)}b`,
    tail: String.fromCharCode(0xDC00),
    emoji: "😀",
  };
  const provenance = Object.fromEntries(Object.entries(payload).map(([field, value]) => [field, {
    value, status: "PROPOSED", source_ref: `fixture#${field}`,
    captured_at_utc: "2026-12-22T00:00:00Z", confidence: 0.8,
  }]));
  const apiBytes = canonicalJson(payload);
  const python = "import importlib.util,json,sys; s=importlib.util.spec_from_file_location('h',sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.canonical_json(json.loads(sys.argv[2])))";
  const bytesCheck = spawnSync("python3", ["-c", python, join(repo, "dna-foundry/mcp/handlers.py"), JSON.stringify(payload)], { encoding: "utf8" });
  assert.equal(bytesCheck.status, 0, bytesCheck.stderr);
  assert.equal(bytesCheck.stdout.trim(), apiBytes);
  assert.ok(apiBytes.includes("\\ud800"), "lone high surrogate must use the JS escape spelling");
  assert.ok(apiBytes.includes("\\udc00"), "lone low surrogate must use the JS escape spelling");
  assert.ok(apiBytes.includes("😀"), "valid astral characters stay literal UTF-8");

  for (const apiFirst of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), "helix-surrogates-"));
    const library = join(root, "Clients");
    const sourcePath = join(library, "surrogates", "CARD.md");
    mkdirSync(join(library, "surrogates"), { recursive: true });
    writeFileSync(sourcePath, sourceText);
    const companiesRoot = join(root, "companies");
    const apiArgs = { companiesRoot, companyId: "surrogates", sourceMarkdown: sourceText, payload, fieldProvenance: provenance };
    const callMcp = () => spawnSync("python3", [join(repo, "dna-foundry/mcp/handlers.py"), "dna_import_draft", JSON.stringify({
      source_path: sourcePath, library_root: library, company_id: "surrogates",
      canonical_payload: payload, field_provenance: provenance,
    })], { env: { ...process.env, HELIX_CARD_ROOT: companiesRoot }, encoding: "utf8" });
    const first = apiFirst ? await importCanonicalDraft(apiArgs) : callMcp();
    if (!apiFirst) assert.equal(first.status, 0, first.stderr);
    const second = apiFirst ? callMcp() : await importCanonicalDraft(apiArgs);
    if (apiFirst) {
      assert.equal(second.status, 0, second.stderr);
      assert.equal(JSON.parse(second.stdout).unchanged, true, "surrogate-normalized import must be a no-op");
    } else {
      assert.equal(second.unchanged, true, "surrogate-normalized import must be a no-op");
    }
    const stored = JSON.parse(readFileSync(join(companiesRoot, "surrogates", "card.json"), "utf8"));
    assert.equal(stored.version, 1);
    assert.equal(stored.canonical_payload.note, payload.note);
    assert.equal(stored.canonical_payload.tail, payload.tail);
    assert.equal(stored.canonical_payload.emoji, payload.emoji);
    assert.equal(stored.record_hash, createHash("sha256").update(canonicalJson(stored.canonical_payload), "utf8").digest("hex"));
  }
});
